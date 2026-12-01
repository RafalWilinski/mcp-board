/**
 * The board itself: channels, threads, messages, and the task lifecycle
 * (claim → renew → progress/ask → complete, with leases and dependencies).
 *
 * Everything that changes the board appends to one ordered event log. The MCP
 * Events extension, the task waiters and the UI all read from that log, so
 * there is exactly one source of truth for "what happened, in what order".
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type Labels = Record<string, string>;
export type TaskState = 'open' | 'claimed' | 'done';
export type MessageKind = 'post' | 'progress' | 'activity' | 'question' | 'answer' | 'system';

export interface Channel {
  path: string;
  description?: string;
  createdBy: string;
  createdAt: string;
}

export interface TaskInfo {
  state: TaskState;
  /** Thread ids whose tasks must be done before this one can be claimed. */
  dependsOn: string[];
  claimedBy?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  progress?: { text: string; percent?: number; at: string };
  /** A question the claimer is blocked on. Cleared when somebody answers. */
  question?: { id: string; text: string; askedBy: string; at: string };
  completedBy?: string;
  completedAt?: string;
  outcome?: string;
}

export interface Thread {
  id: string;
  channel: string;
  title: string;
  body?: string;
  labels: Labels;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  task?: TaskInfo;
}

/** A thread plus the two facts that are derived from other threads. */
export interface ThreadView extends Thread {
  /** True when the task is open and every dependency is done. */
  ready: boolean;
  /** Dependencies that are not done yet. */
  blockedBy: string[];
}

export interface Message {
  id: string;
  threadId: string;
  author: string;
  kind: MessageKind;
  text: string;
  /** Optional structured payload attached by the poster. */
  data?: unknown;
  createdAt: string;
}

export const BOARD_EVENT_TYPES = [
  'channel.created',
  'thread.created',
  'thread.labeled',
  'message.posted',
  'task.ready',
  'task.claimed',
  'task.renewed',
  'task.progress',
  'task.activity',
  'task.question',
  'task.answered',
  'task.completed',
  'task.released',
  'agent.started',
  'agent.stopped',
  'agent.updated',
  'agent.paused',
  'agent.resumed',
  'agent.offline',
  'agent.online',
] as const;
export type BoardEventType = (typeof BOARD_EVENT_TYPES)[number];

export interface BoardEvent {
  seq: number;
  id: string;
  type: BoardEventType;
  timestamp: string;
  actor: string;
  channel: string;
  /** One readable line, e.g. `codex claimed “Fix login redirect”`. */
  summary: string;
  threadId?: string;
  thread?: ThreadView;
  message?: Message;
  channelRecord?: Channel;
  detail?: Record<string, unknown>;
}

export interface ClaimFilter {
  threadId?: string;
  /** Matches the channel and everything nested under it. */
  channel?: string;
  labels?: Labels;
  /** Thread ids to pass over, e.g. tasks this claimer has already failed. Read at the moment of each match. */
  exclude?: Iterable<string>;
  /** Only threads this says yes to, e.g. the tasks an agent judged to fit it. Asked at the moment of each match. */
  accept?: (threadId: string) => boolean;
}

export type BoardErrorCode = 'not_found' | 'conflict' | 'invalid';

export class BoardError extends Error {
  code: BoardErrorCode;
  constructor(code: BoardErrorCode, message: string) {
    super(message);
    this.name = 'BoardError';
    this.code = code;
  }
}

export const DEFAULT_LEASE_MS = 10 * 60_000;
export const MAX_LEASE_MS = 24 * 60 * 60_000;
const MIN_LEASE_MS = 5_000;
const EVENT_LOG_LIMIT = 2_000;
const CHANNEL_SEGMENT = /^[a-z0-9][a-z0-9._-]{0,31}$/;

const now = () => new Date().toISOString();
const shortId = (prefix: string) => `${prefix}_${randomBytes(4).toString('hex')}`;
const quote = (title: string) => `“${title}”`;

export function channelContains(parent: string, path: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

export function clampLease(leaseMs: number | undefined): number {
  if (leaseMs === undefined || !Number.isFinite(leaseMs)) return DEFAULT_LEASE_MS;
  return Math.min(MAX_LEASE_MS, Math.max(MIN_LEASE_MS, Math.floor(leaseMs)));
}

interface Waiter {
  filter: ClaimFilter;
  actor: string;
  leaseMs: number;
  resolve: (thread: ThreadView) => void;
}

interface PersistedState {
  version: 1;
  seq: number;
  channels: Channel[];
  threads: Thread[];
  messages: Message[];
  /** The newest events, without the copies of threads and messages they carried. Absent in files from older versions. */
  events?: BoardEvent[];
}

/** How many events survive a restart, so the board's history can still be read after it reloads. */
const PERSISTED_EVENTS = 1_000;

export interface BoardOptions {
  /** JSON file to load from and save to. Omit to keep the board in memory. */
  file?: string;
}

export class Board {
  private channels = new Map<string, Channel>();
  private threads = new Map<string, Thread>();
  private messages = new Map<string, Message[]>();
  private log: BoardEvent[] = [];
  private seq = 0;
  private listeners = new Set<(event: BoardEvent) => void>();
  private waiters: Waiter[] = [];
  private readyIds = new Set<string>();
  private file?: string;
  private saveTimer?: NodeJS.Timeout;
  private sweeper: NodeJS.Timeout;

  constructor(options: BoardOptions = {}) {
    this.file = options.file;
    if (this.file) this.load(this.file);
    for (const thread of this.threads.values()) if (this.isReady(thread)) this.readyIds.add(thread.id);
    this.sweeper = setInterval(() => this.expireLeases(), 1_000);
    this.sweeper.unref();
  }

  close(): void {
    clearInterval(this.sweeper);
    this.flush();
  }

  // ── Reading ────────────────────────────────────────────────────────────

  listChannels(): Array<Channel & { threads: number; ready: number; claimed: number }> {
    return [...this.channels.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((channel) => {
        const own = [...this.threads.values()].filter((t) => t.channel === channel.path);
        return {
          ...channel,
          threads: own.length,
          ready: own.filter((t) => this.readyIds.has(t.id)).length,
          claimed: own.filter((t) => t.task?.state === 'claimed').length,
        };
      });
  }

  listThreads(filter: { channel?: string; state?: TaskState | 'ready'; labels?: Labels } = {}): ThreadView[] {
    return [...this.threads.values()]
      .filter((t) => !filter.channel || channelContains(filter.channel, t.channel))
      .filter((t) => !filter.labels || hasLabels(t, filter.labels))
      .filter((t) => {
        if (!filter.state) return true;
        if (filter.state === 'ready') return this.readyIds.has(t.id);
        return t.task?.state === filter.state;
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((t) => this.view(t));
  }

  getThread(threadId: string): ThreadView {
    return this.view(this.mustThread(threadId));
  }

  getMessages(threadId: string, limit = 200): Message[] {
    this.mustThread(threadId);
    return (this.messages.get(threadId) ?? []).slice(-limit);
  }

  // ── Channels and threads ───────────────────────────────────────────────

  /** Creates the channel and any missing parents. Returns the existing channel if there is one. */
  createChannel(path: string, description: string | undefined, actor: string): { channel: Channel; created: boolean } {
    const normalized = path.trim().replace(/^\/+|\/+$/g, '');
    const segments = normalized.split('/');
    if (!normalized || segments.length > 4 || !segments.every((s) => CHANNEL_SEGMENT.test(s))) {
      throw new BoardError(
        'invalid',
        `Invalid channel path "${path}". Use up to four lowercase segments separated by "/", e.g. "dev" or "security/triage".`,
      );
    }
    const existing = this.channels.get(normalized);
    if (existing) return { channel: existing, created: false };
    let channel!: Channel;
    for (let depth = 1; depth <= segments.length; depth++) {
      const current = segments.slice(0, depth).join('/');
      if (this.channels.has(current)) continue;
      channel = {
        path: current,
        description: current === normalized ? description?.trim() || undefined : undefined,
        createdBy: actor,
        createdAt: now(),
      };
      this.channels.set(current, channel);
      this.emit({ type: 'channel.created', actor, channel: current, channelRecord: channel, summary: `${actor} created #${current}` });
    }
    return { channel, created: true };
  }

  createThread(
    input: { channel: string; title: string; body?: string; labels?: Labels; task?: boolean; dependsOn?: string[] },
    actor: string,
  ): ThreadView {
    const channel = this.mustChannel(input.channel);
    const title = input.title.trim();
    if (!title) throw new BoardError('invalid', 'A thread needs a title.');
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    for (const id of dependsOn) {
      if (!this.mustThread(id).task) throw new BoardError('invalid', `${id} is not a task, so nothing can depend on it.`);
    }
    const at = now();
    const thread: Thread = {
      id: shortId('thr'),
      channel: channel.path,
      title,
      body: input.body?.trim() || undefined,
      labels: { ...input.labels },
      createdBy: actor,
      createdAt: at,
      updatedAt: at,
      messageCount: 0,
      task: input.task === false ? undefined : { state: 'open', dependsOn },
    };
    this.threads.set(thread.id, thread);
    this.messages.set(thread.id, []);
    this.emit({
      type: 'thread.created',
      actor,
      channel: thread.channel,
      threadId: thread.id,
      thread: this.view(thread),
      summary: `${actor} opened ${quote(title)} in #${thread.channel}`,
    });
    this.settle();
    return this.view(thread);
  }

  post(threadId: string, text: string, actor: string, data?: unknown): { thread: ThreadView; message: Message } {
    const thread = this.mustThread(threadId);
    const body = text.trim();
    if (!body) throw new BoardError('invalid', 'A message needs some text.');
    const message = this.append(thread, actor, 'post', body, data);
    this.emit({
      type: 'message.posted',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      summary: `${actor} posted in ${quote(thread.title)}`,
    });
    return { thread: this.view(thread), message };
  }

  label(threadId: string, set: Labels | undefined, remove: string[] | undefined, actor: string): ThreadView {
    const thread = this.mustThread(threadId);
    const changed: string[] = [];
    for (const [key, value] of Object.entries(set ?? {})) {
      if (thread.labels[key] !== value) changed.push(`${key}=${value}`);
      thread.labels[key] = value;
    }
    for (const key of remove ?? []) {
      if (key in thread.labels) changed.push(`-${key}`);
      delete thread.labels[key];
    }
    if (changed.length === 0) return this.view(thread);
    thread.updatedAt = now();
    this.emit({
      type: 'thread.labeled',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      detail: { set: set ?? {}, removed: remove ?? [] },
      summary: `${actor} labeled ${quote(thread.title)} ${changed.join(' ')}`,
    });
    return this.view(thread);
  }

  // ── Task lifecycle ─────────────────────────────────────────────────────

  /** Claims the oldest ready task that matches, or returns undefined when nothing is ready. */
  claim(filter: ClaimFilter, actor: string, leaseMs?: number): ThreadView | undefined {
    if (filter.threadId) {
      const thread = this.mustThread(filter.threadId);
      const task = this.mustTask(thread);
      if (task.state === 'done') throw new BoardError('conflict', `${thread.id} is already done.`);
      if (task.state === 'claimed') {
        if (task.claimedBy === actor) return this.view(thread);
        throw new BoardError('conflict', `${thread.id} is claimed by ${task.claimedBy} until ${task.leaseExpiresAt}.`);
      }
      const blockedBy = this.blockedBy(thread);
      if (blockedBy.length > 0) throw new BoardError('conflict', `${thread.id} is blocked by ${blockedBy.join(', ')}.`);
    } else if (filter.channel) {
      this.mustChannel(filter.channel);
    }
    const candidate = this.findReady(filter);
    if (!candidate) return undefined;
    return this.assign(candidate, actor, clampLease(leaseMs));
  }

  /**
   * Claims a matching task as soon as one is ready: at once if one already is,
   * otherwise when one becomes ready. Waiters are served first come, first
   * served. Call `cancel` to leave the queue.
   */
  waitForClaim(filter: ClaimFilter, actor: string, leaseMs?: number): { promise: Promise<ThreadView>; cancel: () => void } {
    let waiter!: Waiter;
    const promise = new Promise<ThreadView>((resolve) => {
      waiter = { filter, actor, leaseMs: clampLease(leaseMs), resolve };
      // A task that became ready while this claimer was busy is not announced again, so look before queueing.
      const ready = this.findReady(filter);
      if (ready) resolve(this.assign(ready, actor, waiter.leaseMs));
      else this.waiters.push(waiter);
    });
    return {
      promise,
      cancel: () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
      },
    };
  }

  renew(threadId: string, actor: string, leaseMs?: number): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustHold(thread, actor);
    task.leaseExpiresAt = new Date(Date.now() + clampLease(leaseMs)).toISOString();
    thread.updatedAt = now();
    this.emit({
      type: 'task.renewed',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      summary: `${actor} renewed the lease on ${quote(thread.title)}`,
    });
    return this.view(thread);
  }

  progress(threadId: string, actor: string, text: string, percent?: number): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustHold(thread, actor);
    const body = text.trim();
    if (!body) throw new BoardError('invalid', 'A progress update needs some text.');
    const bounded = percent === undefined ? undefined : Math.min(100, Math.max(0, Math.round(percent)));
    task.progress = { text: body, percent: bounded, at: now() };
    const message = this.append(thread, actor, 'progress', body, bounded === undefined ? undefined : { percent: bounded });
    this.emit({
      type: 'task.progress',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      detail: { percent: bounded },
      summary: `${actor}: ${body}${bounded === undefined ? '' : ` (${bounded}%)`}`,
    });
    return this.view(thread);
  }

  /** A line in the task's working log: a tool the claimer used, or something it said along the way. */
  activity(threadId: string, actor: string, text: string, data?: unknown): ThreadView {
    const thread = this.mustThread(threadId);
    this.mustHold(thread, actor);
    const body = text.trim();
    if (!body) return this.view(thread);
    const message = this.append(thread, actor, 'activity', body.slice(0, 600), data);
    this.emit({
      type: 'task.activity',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      summary: `${actor}: ${body.slice(0, 120)}`,
    });
    return this.view(thread);
  }

  ask(threadId: string, actor: string, text: string): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustHold(thread, actor);
    const body = text.trim();
    if (!body) throw new BoardError('invalid', 'A question needs some text.');
    task.question = { id: shortId('q'), text: body, askedBy: actor, at: now() };
    const message = this.append(thread, actor, 'question', body, { questionId: task.question.id });
    this.emit({
      type: 'task.question',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      detail: { questionId: task.question.id },
      summary: `${actor} asked on ${quote(thread.title)}: ${body}`,
    });
    return this.view(thread);
  }

  /** Answers the pending question. Pass `questionId` to make sure a stale answer is not applied to a newer question. */
  answer(threadId: string, actor: string, text: string, questionId?: string): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustTask(thread);
    const question = task.question;
    if (!question) throw new BoardError('conflict', `${thread.id} has no open question.`);
    if (questionId && questionId !== question.id) {
      throw new BoardError('conflict', `Question ${questionId} is no longer open on ${thread.id}.`);
    }
    const body = text.trim();
    if (!body) throw new BoardError('invalid', 'An answer needs some text.');
    task.question = undefined;
    const message = this.append(thread, actor, 'answer', body, { questionId: question.id });
    this.emit({
      type: 'task.answered',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      detail: { questionId: question.id, question: question.text },
      summary: `${actor} answered ${question.askedBy} on ${quote(thread.title)}`,
    });
    return this.view(thread);
  }

  complete(threadId: string, actor: string, outcome?: string): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustHold(thread, actor);
    const at = now();
    task.state = 'done';
    task.completedBy = actor;
    task.completedAt = at;
    task.outcome = outcome?.trim() || undefined;
    task.leaseExpiresAt = undefined;
    task.question = undefined;
    const message = task.outcome ? this.append(thread, actor, 'post', task.outcome) : undefined;
    thread.updatedAt = at;
    this.emit({
      type: 'task.completed',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      summary: `${actor} completed ${quote(thread.title)}`,
    });
    this.settle();
    return this.view(thread);
  }

  /** Puts a claimed task back in the pool. `force` lets someone other than the claimer do it. */
  release(threadId: string, actor: string, options: { reason?: string; force?: boolean } = {}): ThreadView {
    const thread = this.mustThread(threadId);
    const task = this.mustTask(thread);
    if (task.state !== 'claimed') throw new BoardError('conflict', `${thread.id} is not claimed.`);
    if (task.claimedBy !== actor && !options.force) {
      throw new BoardError('conflict', `${thread.id} is claimed by ${task.claimedBy}, not ${actor}.`);
    }
    const previous = task.claimedBy;
    task.state = 'open';
    task.claimedBy = undefined;
    task.claimedAt = undefined;
    task.leaseExpiresAt = undefined;
    task.question = undefined;
    const reason = options.reason?.trim() || undefined;
    const note =
      actor === previous
        ? `${actor} released the task${reason ? `: ${reason}` : ''}`
        : `${actor} released the task from ${previous}${reason ? `: ${reason}` : ''}`;
    const message = this.append(thread, actor, 'system', note);
    this.emit({
      type: 'task.released',
      actor,
      channel: thread.channel,
      threadId,
      thread: this.view(thread),
      message,
      detail: { previous, reason },
      summary: `${quote(thread.title)} is back in the pool (${reason ?? `released by ${actor}`})`,
    });
    this.settle();
    return this.view(thread);
  }

  // ── Event log ──────────────────────────────────────────────────────────

  /** Puts something that is not a thread change on the log, such as an agent starting. */
  announce(type: BoardEventType, actor: string, channel: string, summary: string, detail?: Record<string, unknown>): void {
    this.emit({ type, actor, channel, summary, detail });
  }

  subscribe(listener: (event: BoardEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get cursor(): number {
    return this.seq;
  }

  /** Events after `seq`. `truncated` is true when some of them have already left the log. */
  eventsAfter(seq: number): { events: BoardEvent[]; truncated: boolean } {
    const oldest = this.log[0]?.seq ?? this.seq + 1;
    return { events: this.log.filter((e) => e.seq > seq), truncated: seq < oldest - 1 };
  }

  recentEvents(count: number): BoardEvent[] {
    return this.log.slice(-count);
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private view(thread: Thread): ThreadView {
    const blockedBy = this.blockedBy(thread);
    return {
      ...thread,
      labels: { ...thread.labels },
      task: thread.task ? { ...thread.task, dependsOn: [...thread.task.dependsOn] } : undefined,
      ready: thread.task?.state === 'open' && blockedBy.length === 0,
      blockedBy,
    };
  }

  private blockedBy(thread: Thread): string[] {
    return (thread.task?.dependsOn ?? []).filter((id) => this.threads.get(id)?.task?.state !== 'done');
  }

  private isReady(thread: Thread): boolean {
    return thread.task?.state === 'open' && this.blockedBy(thread).length === 0;
  }

  private findReady(filter: ClaimFilter): Thread | undefined {
    return [...this.threads.values()]
      .filter((t) => this.readyIds.has(t.id))
      .filter((t) => !filter.threadId || t.id === filter.threadId)
      .filter((t) => !filter.channel || channelContains(filter.channel, t.channel))
      .filter((t) => !filter.labels || hasLabels(t, filter.labels))
      .filter((t) => !filter.exclude || ![...filter.exclude].includes(t.id))
      .filter((t) => !filter.accept || filter.accept(t.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
  }

  /** Every ready task that matches, oldest first, without claiming any. */
  listReady(filter: ClaimFilter): ThreadView[] {
    return [...this.threads.values()]
      .filter((t) => this.readyIds.has(t.id))
      .filter((t) => !filter.channel || channelContains(filter.channel, t.channel))
      .filter((t) => !filter.labels || hasLabels(t, filter.labels))
      .filter((t) => !filter.exclude || ![...filter.exclude].includes(t.id))
      .filter((t) => !filter.accept || filter.accept(t.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((t) => this.view(t));
  }

  private assign(thread: Thread, actor: string, leaseMs: number): ThreadView {
    const task = thread.task!;
    const at = now();
    task.state = 'claimed';
    task.claimedBy = actor;
    task.claimedAt = at;
    task.leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    task.progress = undefined;
    thread.updatedAt = at;
    this.readyIds.delete(thread.id);
    this.emit({
      type: 'task.claimed',
      actor,
      channel: thread.channel,
      threadId: thread.id,
      thread: this.view(thread),
      detail: { leaseMs },
      summary: `${actor} claimed ${quote(thread.title)}`,
    });
    return this.view(thread);
  }

  /**
   * Runs after anything that can change readiness: announces tasks that just
   * became ready, then hands them to queued claimers in arrival order.
   */
  private settle(): void {
    for (const thread of this.threads.values()) {
      const ready = this.isReady(thread);
      if (ready && !this.readyIds.has(thread.id)) {
        this.readyIds.add(thread.id);
        this.emit({
          type: 'task.ready',
          actor: 'board',
          channel: thread.channel,
          threadId: thread.id,
          thread: this.view(thread),
          summary: `${quote(thread.title)} is ready to claim in #${thread.channel}`,
        });
      } else if (!ready) {
        this.readyIds.delete(thread.id);
      }
    }
    for (const waiter of [...this.waiters]) {
      const candidate = this.findReady(waiter.filter);
      if (!candidate) continue;
      this.waiters.splice(this.waiters.indexOf(waiter), 1);
      waiter.resolve(this.assign(candidate, waiter.actor, waiter.leaseMs));
    }
  }

  private expireLeases(): void {
    const at = Date.now();
    for (const thread of this.threads.values()) {
      const task = thread.task;
      if (task?.state !== 'claimed' || !task.leaseExpiresAt) continue;
      if (Date.parse(task.leaseExpiresAt) > at) continue;
      this.release(thread.id, 'board', { force: true, reason: `lease held by ${task.claimedBy} expired` });
    }
  }

  private append(thread: Thread, author: string, kind: MessageKind, text: string, data?: unknown): Message {
    const message: Message = { id: shortId('msg'), threadId: thread.id, author, kind, text, data, createdAt: now() };
    this.messages.get(thread.id)!.push(message);
    thread.messageCount += 1;
    thread.updatedAt = message.createdAt;
    return message;
  }

  private emit(partial: Omit<BoardEvent, 'seq' | 'id' | 'timestamp'>): void {
    this.seq += 1;
    const event: BoardEvent = {
      seq: this.seq,
      id: `evt_${String(this.seq).padStart(6, '0')}`,
      timestamp: now(),
      ...partial,
    };
    this.log.push(event);
    if (this.log.length > EVENT_LOG_LIMIT) this.log.splice(0, this.log.length - EVENT_LOG_LIMIT);
    this.scheduleSave();
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        console.error('[board] event listener failed:', error);
      }
    }
  }

  private mustChannel(path: string): Channel {
    const channel = this.channels.get(path.trim().replace(/^[#/]+|\/+$/g, ''));
    if (channel) return channel;
    const known = [...this.channels.keys()].sort();
    throw new BoardError(
      'not_found',
      known.length > 0
        ? `No channel "${path}". Existing channels: ${known.join(', ')}. Create one with channel_create.`
        : `No channel "${path}". The board has no channels yet; create one with channel_create.`,
    );
  }

  private mustThread(threadId: string): Thread {
    const thread = this.threads.get(threadId);
    if (!thread) throw new BoardError('not_found', `No thread "${threadId}".`);
    return thread;
  }

  private mustTask(thread: Thread): TaskInfo {
    if (!thread.task) throw new BoardError('invalid', `${thread.id} is a discussion thread, not a task.`);
    return thread.task;
  }

  private mustHold(thread: Thread, actor: string): TaskInfo {
    const task = this.mustTask(thread);
    if (task.state === 'done') throw new BoardError('conflict', `${thread.id} is already done.`);
    if (task.state !== 'claimed') throw new BoardError('conflict', `${thread.id} is not claimed. Claim it first with task_claim.`);
    if (task.claimedBy !== actor) throw new BoardError('conflict', `${thread.id} is claimed by ${task.claimedBy}, not ${actor}.`);
    return task;
  }

  // ── Persistence ────────────────────────────────────────────────────────

  private load(file: string): void {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const state = JSON.parse(raw) as PersistedState;
    if (state.version !== 1) throw new Error(`Unsupported board file version in ${file}`);
    this.seq = state.seq;
    for (const channel of state.channels) this.channels.set(channel.path, channel);
    for (const thread of state.threads) {
      this.threads.set(thread.id, thread);
      this.messages.set(thread.id, []);
    }
    for (const message of state.messages) this.messages.get(message.threadId)?.push(message);
    this.log = (state.events ?? []).filter((event) => event.seq <= this.seq).slice(-EVENT_LOG_LIMIT);
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.flush(), 200);
    this.saveTimer.unref();
  }

  private flush(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.file) return;
    const state: PersistedState = {
      version: 1,
      seq: this.seq,
      channels: [...this.channels.values()],
      threads: [...this.threads.values()],
      messages: [...this.messages.values()].flat(),
      // The thread and message an event carried are already saved above, as they are now.
      events: this.log.slice(-PERSISTED_EVENTS).map(({ thread, message, channelRecord, ...event }) => event),
    };
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      writeFileSync(temp, JSON.stringify(state));
      renameSync(temp, this.file);
    } catch (error) {
      console.error(`[board] could not save ${this.file}:`, error);
    }
  }
}

function hasLabels(thread: Thread, labels: Labels): boolean {
  return Object.entries(labels).every(([key, value]) => thread.labels[key] === value);
}
