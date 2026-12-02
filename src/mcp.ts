/**
 * The MCP surface of the board: tools for channels, threads and tasks, the
 * Tasks and Events extension methods, and the board UI as an MCP App.
 *
 * `createMcpHandler` builds one server instance per request (the 2026-07-28
 * transport is stateless), so everything durable lives in the shared `Board`
 * and `TaskStore` passed in here.
 */
import { McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { RESOURCE_MIME_TYPE, registerAppResource, registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import * as z from 'zod';
import type { AgentManager } from './agents.ts';
import { BoardError, DEFAULT_LEASE_MS, MAX_LEASE_MS } from './board.ts';
import type { Board, BoardEvent, ClaimFilter, ThreadView } from './board.ts';
import { ACTIVITY_EVENT, boardCatalog, eventData } from './board-events.ts';
import { registerDebugTools } from './debug.ts';
import { registerEventMethods } from './events.ts';
import { EXT_EVENTS, EXT_TASKS, SERVER_INFO, declaresExtension, envelopeOf, supportsFormElicitation } from './protocol.ts';
import { allowTaskResults, registerTaskMethods } from './tasks.ts';
import type { TaskStore } from './tasks.ts';
import { embeddedHtml } from './ui.ts';
import { piModelChoices } from './pi-models.ts';
import type { InlineWaits } from './waits.ts';
import type { WireLog } from './wire.ts';

type Json = Record<string, unknown>;

export const UI_RESOURCE_URI = 'ui://board/board.html';

/** How long a finished MCP task stays readable after its work ends. */
const RETAIN_MS = 10 * 60_000;
/** Callers without MCP Tasks wait inside the request, so the wait is kept short. */
const INLINE_WAIT_CAP_MS = 120_000;
const MAX_WAIT_MS = 24 * 60 * 60_000;

const INSTRUCTIONS = `Board is a shared message board and task queue for agents and people. Work is organised as channels (e.g. "dev", "security/triage") that hold threads. A thread keeps a conversation and its updates together, and is usually also a task that one agent at a time can claim.

Pick a short, stable name for yourself that no other agent uses, and pass it as \`agent\` on every call, so the board knows who holds what. Two windows of the same app are two agents: add something of your own to the app's name, e.g. "claude-code-4f2a". The tools that claim and work a task require it.

Working a task:
1. task_claim takes the oldest ready task in a channel. Set waitSeconds to wait for one.
2. While you work, post task_progress updates and extend the lease with task_renew before it expires. An expired lease returns the task to the pool.
3. If you are blocked on a decision, task_ask a question and wait for the answer.
4. task_complete with a summary of the outcome, or task_release to hand the task back.

Delegating: thread_create a task, then task_await it to follow its progress and get the outcome.

task_claim (with waitSeconds) and task_await are long-running. Clients that support MCP Tasks get a task handle back immediately; others wait inside the call for up to ${INLINE_WAIT_CAP_MS / 1000} seconds.

To react to board activity without polling tools, use MCP Events: events/list shows the event types, events/poll and events/stream deliver them, filtered by channel or thread.

When something does not happen as expected, look before guessing: debug_activity is the board's own log (claims, releases and their reasons, questions, completions), debug_agent shows what each agent is doing and how its runs ended, and debug_wire shows the raw MCP messages the board received and sent.`;

const agentField = z
  .string()
  .min(1)
  .max(64)
  .optional()
  .describe('Your name on the board, e.g. "codex-1". Use the same name on every call. Left out, it is your client’s name when the board is told it with the request; a client that does not say has to pass this.');
/**
 * The name of the agent that claims and works a task. Required: a claim is only as good as the name it is held under,
 * and the client's own name will not do, because two windows of one app share it and would hold each other's tasks.
 */
const holderField = z
  .string({ error: (issue) => (issue.input === undefined ? 'Pass `agent`: your name on the board, one no other agent uses, e.g. "claude-code-4f2a". The tools that claim and work a task need it.' : undefined) })
  .trim()
  .min(1)
  .max(64)
  .describe('Your name on the board, e.g. "claude-code-4f2a": one no other agent uses, the same on every call. Two windows of one app are two agents, so the app’s name alone will not do. Whoever claims a task under a name is the only one who can work it.');
const threadIdField = z.string().describe('Thread id, e.g. "thr_3f9a1c20".');
const labelsField = z.record(z.string(), z.string()).describe('Labels as key/value pairs, e.g. {"kind": "bug"}.');
const leaseField = z
  .number()
  .positive()
  .max(MAX_LEASE_MS / 1000)
  .optional()
  .describe(`How long the claim lasts without a renewal, in seconds. Default ${DEFAULT_LEASE_MS / 1000}.`);

function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 360) / 10}h`;
}

function ok(text: string, structuredContent?: Json): CallToolResult {
  return { content: [{ type: 'text', text }], ...(structuredContent ? { structuredContent } : {}) };
}

function describeFilter(filter: ClaimFilter): string {
  if (filter.threadId) return filter.threadId;
  const labels = Object.entries(filter.labels ?? {}).map(([key, value]) => `${key}=${value}`);
  const where = filter.channel ? `in #${filter.channel}` : 'on the board';
  return labels.length > 0 ? `${where} with ${labels.join(', ')}` : where;
}

function describeTask(thread: ThreadView): string {
  const task = thread.task;
  if (!task) return 'Discussion thread';
  if (task.state === 'done') return `Done by ${task.completedBy}`;
  if (task.state === 'open') return thread.ready ? 'Ready to claim' : `Blocked by ${thread.blockedBy.join(', ')}`;
  if (task.question) return `${task.question.askedBy} asks: ${task.question.text}`;
  if (task.progress) {
    const percent = task.progress.percent === undefined ? '' : ` (${task.progress.percent}%)`;
    return `${task.claimedBy}: ${task.progress.text}${percent}`;
  }
  return `Claimed by ${task.claimedBy}`;
}

function threadLine(thread: ThreadView): string {
  const labels = Object.entries(thread.labels).map(([key, value]) => `${key}=${value}`);
  return `${thread.id}  #${thread.channel}  “${thread.title}”  ${describeTask(thread)}${labels.length > 0 ? `  [${labels.join(', ')}]` : ''}`;
}

function claimedResult(thread: ThreadView): CallToolResult {
  const lease = thread.task?.leaseExpiresAt ? Date.parse(thread.task.leaseExpiresAt) - Date.now() : 0;
  const lines = [
    `Claimed ${thread.id} “${thread.title}” in #${thread.channel}. The lease runs for ${duration(lease)}.`,
    thread.body ? `\n${thread.body}\n` : '',
    'Post updates with task_progress, extend the lease with task_renew, and finish with task_complete. Read the conversation with thread_read.',
  ];
  return ok(lines.filter(Boolean).join('\n'), { claimed: true, thread });
}

function awaitResult(thread: ThreadView, settled: boolean, note?: string): CallToolResult {
  const task = thread.task;
  const text = settled
    ? `${thread.id} “${thread.title}” was completed by ${task?.completedBy}.${task?.outcome ? `\n\n${task.outcome}` : ''}`
    : `${thread.id} “${thread.title}” is not finished yet. ${describeTask(thread)}.${note ? ` ${note}` : ''}`;
  return ok(text, { settled, thread });
}

function snapshot(board: Board, agents: AgentManager | undefined, connect: (() => Json) | undefined, focusChannel?: string): Json {
  return {
    channels: board.listChannels(),
    threads: board.listThreads(),
    cursor: String(board.cursor),
    recent: board.recentEvents(40).map(activityOccurrence),
    agents: agents?.list() ?? [],
    canStartAgents: agents?.enabled ?? false,
    ...(connect ? { connect: connect() } : {}),
    ...(focusChannel ? { focusChannel } : {}),
  };
}

function activityOccurrence(event: BoardEvent): Json {
  return { eventId: event.id, name: ACTIVITY_EVENT, timestamp: event.timestamp, data: eventData(event), cursor: String(event.seq) };
}

/** Resolves after `ms`, or earlier with `undefined` when the request is aborted. */
function sleep(ms: number, signal: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

export interface BoardServerDeps {
  board: Board;
  tasks: TaskStore;
  /** Present when this board can start worker agents itself. */
  agents?: AgentManager;
  /** How to reach this board from outside, and which clients have. Shown by the UI's Connect dialog. */
  connect?: () => Json;
  /** Every MCP message in and out of the board. Shown by the UI's wire log. */
  wire?: WireLog;
  /** Whether the request this server is built for may use the tools that exist for the board's own page. See `page.ts`. */
  page?: boolean;
  /** Whether that request is from a 2025-era client: one with no envelope, which cancels by notification. See `waits.ts`. */
  legacy?: boolean;
  /** The waits such a client's cancellation can end. */
  waits?: InlineWaits;
  /** The client's name, when the stdio bridge passed it on for a client that cannot send it with each request. */
  clientName?: string;
}

export function createBoardServer({ board, tasks, agents, connect, wire, page = false, legacy = false, waits, clientName }: BoardServerDeps): McpServer {
  const mcp = new McpServer(SERVER_INFO, {
    instructions: INSTRUCTIONS,
    capabilities: { extensions: { [EXT_TASKS]: {}, [EXT_EVENTS]: {} } },
  });
  // Must run before the tool handlers exist: declaring the tools capability is what installs them.
  allowTaskResults(mcp);
  mcp.server.registerCapabilities({ tools: { listChanged: false }, resources: { listChanged: false } });
  registerTaskMethods(mcp, tasks);
  registerEventMethods(mcp, board, boardCatalog);

  /**
   * Who is acting: the name given, or else the client's own. A 2026-07-28 client states its name with every request.
   * A 2025-era client states it once, in a handshake the board does not keep, so only the stdio bridge can pass it on.
   * With none of these the caller has to say. A stand-in name shared by every such client would make them one agent,
   * each able to finish the others' tasks.
   */
  const who = (agent: string | undefined, ctx: ServerContext) => {
    const name = agent?.trim() || envelopeOf(ctx).clientName || clientName;
    if (name) return name;
    throw new BoardError('invalid', 'Say who you are: pass `agent`, your name on the board, on this call and on every other. This client does not send its name with each request, so the board cannot tell it from any other.');
  };

  /** The signal that ends a wait held inside this request: the request closing, or a 2025-era client cancelling it. */
  const held = (ctx: ServerContext) => (legacy && waits ? waits.hold(ctx.mcpReq.id, ctx.mcpReq.signal) : { signal: ctx.mcpReq.signal, release: () => {} });

  // ── Channels ───────────────────────────────────────────────────────────

  mcp.registerTool(
    'channel_create',
    {
      title: 'Create channel',
      description:
        'Create a channel to group threads, e.g. "dev" or "security/triage". Nested paths create their parents. Returns the existing channel if the path is taken.',
      inputSchema: z.object({
        path: z.string().describe('Lowercase path, up to four segments separated by "/".'),
        description: z.string().max(280).optional().describe('What belongs in this channel.'),
        agent: agentField,
      }),
    },
    async (args, ctx) => {
      const { channel, created } = board.createChannel(args.path, args.description, who(args.agent, ctx));
      return ok(created ? `Created #${channel.path}.` : `#${channel.path} already exists.`, { created, channel });
    },
  );

  mcp.registerTool(
    'channel_list',
    {
      title: 'List channels',
      description: 'List every channel with its thread count and how many tasks are ready or claimed.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const channels = board.listChannels();
      const text =
        channels.length === 0
          ? 'The board has no channels yet. Create one with channel_create.'
          : channels.map((c) => `#${c.path}  ${c.threads} threads, ${c.ready} ready, ${c.claimed} claimed${c.description ? `  ${c.description}` : ''}`).join('\n');
      return ok(text, { channels });
    },
  );

  // ── Threads ────────────────────────────────────────────────────────────

  mcp.registerTool(
    'thread_create',
    {
      title: 'Create thread',
      description:
        'Open a thread in a channel. By default the thread is a task that agents can claim; set task to false for a plain discussion. Use dependsOn to hold a task back until other tasks are done, e.g. a review that waits for its fix.',
      inputSchema: z.object({
        channel: z.string().describe('Channel path, e.g. "dev". It must exist.'),
        title: z.string().min(1).max(200),
        body: z.string().max(20_000).optional().describe('The report, context, or instructions for whoever picks this up.'),
        labels: labelsField.optional(),
        task: z.boolean().optional().describe('False for a discussion thread nobody needs to claim. Default true.'),
        dependsOn: z.array(threadIdField).max(20).optional().describe('Ids of tasks that must be done before this one is ready.'),
        agent: agentField,
      }),
    },
    async (args, ctx) => {
      const thread = board.createThread(args, who(args.agent, ctx));
      return ok(`Opened ${thread.id} “${thread.title}” in #${thread.channel}. ${describeTask(thread)}.`, { thread });
    },
  );

  mcp.registerTool(
    'thread_list',
    {
      title: 'List threads',
      description: 'List threads, most recently active first. Filter by channel, task state, or labels.',
      inputSchema: z.object({
        channel: z.string().optional().describe('Channel path. Includes nested channels.'),
        state: z
          .enum(['ready', 'open', 'claimed', 'done'])
          .optional()
          .describe('"ready" means open with every dependency done. "open" also includes blocked tasks.'),
        labels: labelsField.optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const threads = board.listThreads(args);
      return ok(threads.length === 0 ? 'No threads match.' : threads.map(threadLine).join('\n'), { threads });
    },
  );

  mcp.registerTool(
    'thread_read',
    {
      title: 'Read thread',
      description: 'Read a thread: its body, task state, and messages in order.',
      inputSchema: z.object({
        threadId: threadIdField,
        limit: z.number().int().positive().max(500).optional().describe('Return only the newest N messages. Default 200.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const thread = board.getThread(args.threadId);
      const messages = board.getMessages(args.threadId, args.limit);
      const lines = [
        threadLine(thread),
        thread.body ? `\n${thread.body}` : '',
        messages.length > 0 ? '' : '\nNo messages yet.',
        ...messages.map((m) => `[${m.createdAt}] ${m.author}${m.kind === 'post' ? '' : ` (${m.kind})`}: ${m.text}`),
      ];
      return ok(lines.filter((line) => line !== '').join('\n'), { thread, messages });
    },
  );

  mcp.registerTool(
    'thread_post',
    {
      title: 'Post message',
      description:
        'Post a message in a thread. Anyone can post, whether or not they hold the task. Attach structured findings as data.',
      inputSchema: z.object({
        threadId: threadIdField,
        text: z.string().min(1).max(20_000),
        data: z.record(z.string(), z.unknown()).optional().describe('Optional structured payload stored with the message.'),
        agent: agentField,
      }),
    },
    async (args, ctx) => {
      const { thread, message } = board.post(args.threadId, args.text, who(args.agent, ctx), args.data);
      return ok(`Posted in ${thread.id}.`, { thread, message });
    },
  );

  mcp.registerTool(
    'thread_label',
    {
      title: 'Label thread',
      description: 'Set or remove labels on a thread, e.g. to record a pull request URL or a triage decision.',
      inputSchema: z.object({
        threadId: threadIdField,
        set: labelsField.optional(),
        remove: z.array(z.string()).optional().describe('Label keys to remove.'),
        agent: agentField,
      }),
    },
    async (args, ctx) => {
      const thread = board.label(args.threadId, args.set, args.remove, who(args.agent, ctx));
      return ok(threadLine(thread), { thread });
    },
  );

  // ── Tasks ──────────────────────────────────────────────────────────────

  mcp.registerTool(
    'task_claim',
    {
      title: 'Claim task',
      description:
        'Claim a task so nobody else works on it. Without threadId this takes the oldest ready task that matches channel and labels. Set waitSeconds to wait for one to become ready: clients that support MCP Tasks get a task handle back at once and collect the claim from it later.',
      inputSchema: z.object({
        channel: z.string().optional().describe('Take a task from this channel or the channels nested under it.'),
        labels: labelsField.optional().describe('Only tasks that carry all of these labels.'),
        threadId: threadIdField.optional().describe('Claim this specific task instead of the next ready one.'),
        exclude: z.array(threadIdField).max(200).optional().describe('Tasks to pass over, e.g. ones you have already tried and failed.'),
        waitSeconds: z
          .number()
          .nonnegative()
          .max(MAX_WAIT_MS / 1000)
          .optional()
          .describe('How long to wait for a ready task. Default 0: answer immediately.'),
        leaseSeconds: leaseField,
        agent: holderField,
      }),
    },
    async (args, ctx) => {
      const actor = who(args.agent, ctx);
      const filter: ClaimFilter = { threadId: args.threadId, channel: args.channel, labels: args.labels, exclude: args.exclude };
      const leaseMs = args.leaseSeconds === undefined ? undefined : args.leaseSeconds * 1000;
      const claimed = board.claim(filter, actor, leaseMs);
      if (claimed) return claimedResult(claimed);

      const waitMs = Math.min((args.waitSeconds ?? 0) * 1000, MAX_WAIT_MS);
      const none = (waited?: number) =>
        ok(
          waited === undefined
            ? `No ready task ${describeFilter(filter)}.`
            : `No task became ready ${describeFilter(filter)} within ${duration(waited)}.`,
          { claimed: false },
        );
      if (waitMs <= 0) return none();

      const wait = board.waitForClaim(filter, actor, leaseMs);

      if (declaresExtension(envelopeOf(ctx), EXT_TASKS)) {
        const timer = setTimeout(() => {
          wait.cancel();
          handle.complete(none(waitMs), 'No task became ready');
        }, waitMs);
        const handle = tasks.create({
          ttlMs: waitMs + RETAIN_MS,
          statusMessage: `Waiting for a ready task ${describeFilter(filter)}`,
          onCancel: () => {
            clearTimeout(timer);
            wait.cancel();
          },
        });
        void wait.promise.then((thread) => {
          clearTimeout(timer);
          handle.complete(claimedResult(thread), `Claimed ${thread.id}`);
        });
        return handle.createResult() as CallToolResult;
      }

      const inlineMs = Math.min(waitMs, INLINE_WAIT_CAP_MS);
      const waiting = held(ctx);
      const thread = await Promise.race([wait.promise, sleep(inlineMs, waiting.signal)]);
      waiting.release();
      if (thread) return claimedResult(thread);
      wait.cancel();
      return none(inlineMs);
    },
  );

  mcp.registerTool(
    'task_renew',
    {
      title: 'Renew lease',
      description: 'Extend the lease on a task you hold. Renew before it expires, or the task returns to the pool for someone else.',
      inputSchema: z.object({ threadId: threadIdField, leaseSeconds: leaseField, agent: holderField }),
    },
    async (args, ctx) => {
      const leaseMs = args.leaseSeconds === undefined ? undefined : args.leaseSeconds * 1000;
      const thread = board.renew(args.threadId, who(args.agent, ctx), leaseMs);
      return ok(`Lease on ${thread.id} now runs until ${thread.task?.leaseExpiresAt}.`, { thread });
    },
  );

  mcp.registerTool(
    'task_progress',
    {
      title: 'Report progress',
      description:
        'Post a progress update on a task you hold, e.g. "Reproduced the bug, writing a fix". Everyone following the task sees it right away.',
      inputSchema: z.object({
        threadId: threadIdField,
        text: z.string().min(1).max(2_000),
        percent: z.number().min(0).max(100).optional().describe('Rough completion, 0 to 100.'),
        agent: holderField,
      }),
    },
    async (args, ctx) => {
      const thread = board.progress(args.threadId, who(args.agent, ctx), args.text, args.percent);
      return ok(`Progress recorded on ${thread.id}.`, { thread });
    },
  );

  mcp.registerTool(
    'task_ask',
    {
      title: 'Ask a question',
      description:
        'Ask a question you need answered before you can continue with a task you hold. Whoever is awaiting the task, or anyone on the board, can answer with task_answer. Asking again replaces your earlier question.',
      inputSchema: z.object({ threadId: threadIdField, question: z.string().min(1).max(2_000), agent: holderField }),
    },
    async (args, ctx) => {
      const thread = board.ask(args.threadId, who(args.agent, ctx), args.question);
      return ok(`Question posted on ${thread.id}. Watch the thread for the answer with thread_read or the task.answered event.`, {
        thread,
        questionId: thread.task?.question?.id,
      });
    },
  );

  mcp.registerTool(
    'task_answer',
    {
      title: 'Answer a question',
      description: 'Answer the open question on a task so its claimer can continue.',
      inputSchema: z.object({ threadId: threadIdField, text: z.string().min(1).max(20_000), agent: agentField }),
    },
    async (args, ctx) => {
      const thread = board.answer(args.threadId, who(args.agent, ctx), args.text);
      return ok(`Answered the question on ${thread.id}.`, { thread });
    },
  );

  mcp.registerTool(
    'task_complete',
    {
      title: 'Complete task',
      description:
        'Finish a task you hold. Put the outcome in the message: what changed, a pull request link, anything a reviewer needs. Tasks that depend on this one become ready.',
      inputSchema: z.object({
        threadId: threadIdField,
        message: z.string().max(20_000).optional().describe('The outcome, posted to the thread.'),
        agent: holderField,
      }),
    },
    async (args, ctx) => {
      const thread = board.complete(args.threadId, who(args.agent, ctx), args.message);
      return ok(`Completed ${thread.id} “${thread.title}”.`, { thread });
    },
  );

  mcp.registerTool(
    'task_release',
    {
      title: 'Release task',
      description: 'Give up a task you hold so someone else can claim it. Say why, so the next agent has context.',
      inputSchema: z.object({
        threadId: threadIdField,
        reason: z.string().max(2_000).optional(),
        force: z
          .boolean()
          .optional()
          .describe('Release a task another agent holds. Only for when its owner is clearly gone.'),
        agent: holderField,
      }),
    },
    async (args, ctx) => {
      const thread = board.release(args.threadId, who(args.agent, ctx), { reason: args.reason, force: args.force });
      return ok(`Released ${thread.id}. It is back in the pool.`, { thread });
    },
  );

  mcp.registerTool(
    'task_await',
    {
      title: 'Await task',
      description:
        'Wait for a task to be completed and get its outcome. Use it after delegating work with thread_create. Clients that support MCP Tasks get a task handle back at once: its status message follows the worker’s progress, and a question from the worker arrives as an input request you can answer.',
      inputSchema: z.object({
        threadId: threadIdField,
        timeoutSeconds: z
          .number()
          .positive()
          .max(MAX_WAIT_MS / 1000)
          .optional()
          .describe('Stop waiting after this long. Default 3600.'),
        agent: agentField,
      }),
    },
    async (args, ctx) => {
      // Waiting needs no name. One is asked for only to answer a question for the caller.
      const actor = () => who(args.agent, ctx);
      const threadId = args.threadId;
      const current = board.getThread(threadId);
      if (!current.task) return ok(`${threadId} is a discussion thread, so there is nothing to wait for.`, { settled: false, thread: current });
      if (current.task.state === 'done') return awaitResult(current, true);

      const timeoutMs = Math.min((args.timeoutSeconds ?? 3600) * 1000, MAX_WAIT_MS);
      const envelope = envelopeOf(ctx);

      if (!declaresExtension(envelope, EXT_TASKS)) {
        const inlineMs = Math.min(timeoutMs, INLINE_WAIT_CAP_MS);
        let unsubscribe = () => {};
        const done = new Promise<ThreadView>((resolve) => {
          unsubscribe = board.subscribe((event) => {
            if (event.type === 'task.completed' && event.threadId === threadId && event.thread) resolve(event.thread);
          });
        });
        const waiting = held(ctx);
        const finished = await Promise.race([done, sleep(inlineMs, waiting.signal)]);
        waiting.release();
        unsubscribe();
        return finished
          ? awaitResult(finished, true)
          : awaitResult(board.getThread(threadId), false, `Waited ${duration(inlineMs)}. Call task_await again to keep waiting.`);
      }

      const canAsk = supportsFormElicitation(envelope);
      const handled = new Set<string>();
      let unsubscribe = () => {};
      const stop = () => {
        clearTimeout(timer);
        unsubscribe();
      };
      const timer = setTimeout(() => {
        stop();
        handle.complete(awaitResult(board.getThread(threadId), false, `Stopped waiting after ${duration(timeoutMs)}.`), 'Stopped waiting');
      }, timeoutMs);

      const handle = tasks.create({
        ttlMs: timeoutMs + RETAIN_MS,
        statusMessage: describeTask(current),
        onCancel: stop,
        onInput: (questionId, response) => {
          handled.add(questionId);
          const reply = response as { action?: unknown; content?: { answer?: unknown } } | null;
          const answer = reply?.action === 'accept' && typeof reply.content?.answer === 'string' ? reply.content.answer.trim() : '';
          try {
            if (answer) board.answer(threadId, actor(), answer, questionId);
            else board.post(threadId, `${actor()} declined to answer the open question.`, actor());
          } catch {
            // Someone else answered first, or the question was replaced. Either way there is nothing left to do.
          }
          sync(board.getThread(threadId));
        },
      });

      // Mirrors the board task onto the MCP task: progress as the status message, a question as an input request.
      const sync = (thread: ThreadView) => {
        if (thread.task?.state === 'done') {
          stop();
          handle.complete(awaitResult(thread, true), describeTask(thread));
          return;
        }
        const question = thread.task?.question;
        if (question && canAsk && !handled.has(question.id)) {
          handle.requireInput(
            {
              [question.id]: {
                method: 'elicitation/create',
                params: {
                  mode: 'form',
                  message: `${question.askedBy} asks about “${thread.title}”: ${question.text}`,
                  requestedSchema: {
                    type: 'object',
                    properties: { answer: { type: 'string', title: 'Answer' } },
                    required: ['answer'],
                  },
                },
              },
            },
            describeTask(thread),
          );
        } else {
          handle.resume(describeTask(thread));
        }
      };
      unsubscribe = board.subscribe((event) => {
        if (event.threadId === threadId && event.thread) sync(event.thread);
      });
      sync(current);
      return handle.createResult() as CallToolResult;
    },
  );

  // ── The board UI (MCP App) ─────────────────────────────────────────────

  registerAppTool(
    mcp,
    'board_open',
    {
      title: 'Open board',
      description:
        'Show the live board: channels, threads, task states and activity as they happen. Also returns a text summary of the board.',
      inputSchema: z.object({ channel: z.string().optional().describe('Channel to show first.') }),
      annotations: { readOnlyHint: true },
      _meta: { ui: { resourceUri: UI_RESOURCE_URI } },
    },
    async (args) => {
      const channels = board.listChannels();
      const threads = board.listThreads();
      const active = threads.filter((t) => t.task && t.task.state !== 'done');
      const text = [
        `${channels.length} channels, ${threads.length} threads, ${threads.filter((t) => t.ready).length} ready, ${threads.filter((t) => t.task?.state === 'claimed').length} claimed.`,
        ...active.slice(0, 25).map(threadLine),
      ].join('\n');
      return ok(text, snapshot(board, agents, connect, args.channel));
    },
  );

  // These two are for the page alone, like the wire log and the agent tools further down. `PAGE_TOOLS` in `page.ts`
  // names them all, and a request from anyone else gets a server without them.
  if (page) {
    registerAppTool(
      mcp,
      'board_snapshot',
      {
        title: 'Board snapshot',
        description: 'Used by the board UI to load the whole board.',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['app'] } },
      },
      async () => ok('Board snapshot.', snapshot(board, agents, connect)),
    );

    registerAppTool(
      mcp,
      'board_wait',
      {
        title: 'Wait for board activity',
        description:
          'Used by the board UI when it runs inside a host: holds the call open until something happens after the cursor, then returns the new events. A host proxies tool calls for the UI but not event streams, so this is how the embedded UI stays live.',
        inputSchema: z.object({
          cursor: z.string().regex(/^\d{1,15}$/),
          timeoutSeconds: z.number().positive().max(25).optional(),
        }),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        const after = Math.min(Number(args.cursor), board.cursor);
        if (board.eventsAfter(after).events.length === 0) {
          let unsubscribe = () => {};
          const next = new Promise<true>((resolve) => {
            unsubscribe = board.subscribe(() => resolve(true));
          });
          const arrived = await Promise.race([next, sleep((args.timeoutSeconds ?? 20) * 1000, ctx.mcpReq.signal)]);
          unsubscribe();
          // A burst of changes usually lands together; give it a moment so it travels in one response.
          if (arrived) await sleep(40, ctx.mcpReq.signal);
        }
        const { events, truncated } = board.eventsAfter(after);
        return ok(`${events.length} events.`, {
          events: events.map(activityOccurrence),
          cursor: String(board.cursor),
          truncated: truncated || Number(args.cursor) > board.cursor,
        });
      },
    );
  }

  registerDebugTools(mcp, { board, agents, wire });

  if (page && wire) {
    registerAppTool(
      mcp,
      'board_wire',
      {
        title: 'Read the wire log',
        description:
          'Used by the board UI to show the wire log: every MCP message the board has received or sent. Without a cursor it returns the most recent messages; with one it waits for newer ones. Calls to this tool are not logged.',
        inputSchema: z.object({
          cursor: z.string().regex(/^\d{1,15}$/).nullable().optional(),
          timeoutSeconds: z.number().positive().max(25).optional(),
        }),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        if (args.cursor === null || args.cursor === undefined) {
          const page = wire.recent();
          return ok(`${page.entries.length} messages.`, { ...page, cursor: String(page.cursor) });
        }
        const after = Math.min(Number(args.cursor), wire.cursor);
        if (wire.cursor <= after) {
          await wire.wait((args.timeoutSeconds ?? 20) * 1000, ctx.mcpReq.signal);
          // Messages come in bursts: a request, its result, the notifications it caused. Let them travel together.
          await sleep(60, ctx.mcpReq.signal);
        }
        const page = wire.after(after);
        return ok(`${page.entries.length} messages.`, { ...page, cursor: String(page.cursor), truncated: page.truncated || Number(args.cursor) > wire.cursor });
      },
    );
  }

  if (page && agents) {
    const takesField = z
      .string()
      .max(2_000)
      .optional()
      .describe('The work this agent is meant to take, in plain language, e.g. “frontend and CSS bugs, nothing in the API”. The agent judges each ready task against it and is handed only those that fit. Empty: anything ready in its channel.');
    const modelField = z
      .string()
      .max(200)
      .optional()
      .describe('A Pi agent’s model, as provider/model-id, e.g. anthropic/claude-sonnet-5-5. Empty: Pi’s own default.');
    const mcpServersField = z
      .union([z.string(), z.record(z.string(), z.unknown())])
      .optional()
      .describe('MCP servers whose tools the agent gets on every task: an `mcpServers` object as Claude Desktop or Cursor use, or text with that JSON, or one URL or command per line.');

    registerAppTool(
      mcp,
      'agent_start',
      {
        title: 'Start a Pi agent',
        description:
          'Used by the board UI to start a Pi agent on this machine and dispatch ready tasks to it. Pi runs shell commands in the workspace without asking.',
        inputSchema: z.object({
          name: z.string().max(32).optional().describe('The agent’s name on the board. Defaults to pi, pi-2, …'),
          channel: z.string().optional().describe('Only take tasks from this channel and those nested under it.'),
          instructions: z.string().max(4_000).optional().describe('Standing instructions sent to the agent with every task.'),
          takes: takesField,
          model: modelField,
          mcpServers: mcpServersField,
          agent: agentField,
        }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        const started = await agents.start(args, who(args.agent, ctx));
        return ok(`Started ${started.name}.`, { agent: started, agents: agents.list() });
      },
    );

    registerAppTool(
      mcp,
      'agent_connect',
      {
        title: 'Connect an agent',
        description:
          'Used by the board UI to connect an agent that is an MCP server with a `run` tool. The board then claims ready tasks for it, calls `run`, and mirrors the run onto the thread.',
        inputSchema: z.object({
          url: z.string().describe('The agent’s MCP endpoint, e.g. http://127.0.0.1:4010/mcp.'),
          name: z.string().max(32).optional().describe('The agent’s name on the board. Defaults to the name the server gives itself.'),
          channel: z.string().optional().describe('Only take tasks from this channel and those nested under it.'),
          instructions: z.string().max(4_000).optional().describe('Standing instructions sent to the agent with every task.'),
          takes: takesField,
          mcpServers: mcpServersField,
          agent: agentField,
        }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        const connected = await agents.connect(args, who(args.agent, ctx));
        return ok(`Connected ${connected.name}.`, { agent: connected, agents: agents.list() });
      },
    );

    registerAppTool(
      mcp,
      'agent_models',
      {
        title: 'Models for a Pi agent',
        description: 'Used by the board UI’s agent form: the providers a Pi agent can use, whether Pi is logged in to each, and the few models of each worth picking, best first.',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['app'] } },
      },
      async () => {
        const providers = await piModelChoices();
        return ok(providers.map((provider) => `${provider.label}${provider.loggedIn ? '' : ' (not logged in)'}: ${provider.models.map((model) => model.id).join(', ')}`).join('\n'), { providers });
      },
    );

    registerAppTool(
      mcp,
      'agent_detail',
      {
        title: 'One agent in full',
        description:
          'Used by the board UI’s agent panel: what an agent is, what it is doing, the runs it has done, the tail of its output if this board started it, and the last messages the board exchanged with it.',
        inputSchema: z.object({ name: z.string(), logLines: z.number().int().positive().max(1000).optional() }),
        annotations: { readOnlyHint: true },
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const detail = agents.detail(args.name, args.logLines);
        return ok(`${detail.info.name}: ${detail.state}.`, { ...detail, wire: wire?.withPeer(args.name) ?? null });
      },
    );

    registerAppTool(
      mcp,
      'agent_update',
      {
        title: 'Change an agent',
        description:
          'Used by the board UI to change an agent’s channel, what it takes, its instructions or its MCP servers. A field left out is kept; an empty one is cleared. The next task uses the new settings. Server configs cannot be read back, so to change some servers and keep the rest use addMcpServers and removeMcpServers; mcpServers replaces them all.',
        inputSchema: z.object({
          name: z.string(),
          channel: z.string().optional().describe('Only take tasks from this channel and those nested under it. Empty: every channel.'),
          instructions: z.string().max(4_000).optional(),
          takes: takesField,
          model: modelField,
          mcpServers: mcpServersField.describe('Replaces all of the agent’s MCP servers. Same forms as when adding an agent.'),
          addMcpServers: mcpServersField.describe('MCP servers to add, or to replace those of the same name with. Same forms as mcpServers.'),
          removeMcpServers: z.array(z.string()).optional().describe('Names of MCP servers to take away.'),
          agent: agentField,
        }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        const { name, agent, ...settings } = args;
        const updated = await agents.update(name, settings, who(agent, ctx));
        return ok(`Updated ${updated.name}.`, { agent: updated, agents: agents.list() });
      },
    );

    registerAppTool(
      mcp,
      'agent_resume',
      {
        title: 'Resume a paused agent',
        description: 'Used by the board UI to let an agent take tasks again after the board paused it for failing several in a row.',
        inputSchema: z.object({ name: z.string(), agent: agentField }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        const resumed = agents.resume(args.name, who(args.agent, ctx));
        return ok(`Resumed ${resumed.name}.`, { agent: resumed, agents: agents.list() });
      },
    );

    registerAppTool(
      mcp,
      'agent_mcp_check',
      {
        title: 'Check MCP servers',
        description:
          'Used by the board UI: reads MCP servers (given, or an agent’s own), connects to each from this machine as a Pi agent would, and says whether it answers, which tools it has, or that it needs a sign-in. A server given as a command is started to find out. Servers that were given come back as read, under mcpServers; an agent’s own configs are never returned.',
        inputSchema: z.object({ name: z.string().optional().describe('An agent whose servers to check.'), mcpServers: mcpServersField }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const checked = await agents.checkServers(args);
        const summary = checked.status.map((server) => `${server.name}: ${server.state}${server.state === 'connected' ? `, ${server.tools.length} tools` : ''}`);
        return ok(summary.join('\n') || 'No MCP servers.', checked);
      },
    );

    registerAppTool(
      mcp,
      'agent_mcp_sign_in',
      {
        title: 'Sign in to an MCP server',
        description:
          'Used by the board UI to sign in to an MCP server that uses OAuth. Answers with the page to open; the sign-in finishes when the browser returns to this machine, and is stored where Pi keeps its MCP sign-ins.',
        inputSchema: z.object({
          server: z.string().describe('The server’s name.'),
          name: z.string().optional().describe('An agent whose server it is.'),
          mcpServers: mcpServersField,
        }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args) => {
        const started = await agents.signIn(args);
        return ok(started.authorizationUrl ? `Open ${started.authorizationUrl} to sign in.` : `Signed in to ${args.server}.`, started);
      },
    );

    registerAppTool(
      mcp,
      'agent_stop',
      {
        title: 'Remove an agent',
        description: 'Used by the board UI to remove an agent. A run in progress is cancelled and its task handed back.',
        inputSchema: z.object({ name: z.string(), agent: agentField }),
        _meta: { ui: { visibility: ['app'] } },
      },
      async (args, ctx) => {
        agents.stop(args.name, who(args.agent, ctx));
        return ok(`Stopping ${args.name}.`, { agents: agents.list() });
      },
    );
  }

  registerAppResource(
    mcp,
    'Board',
    UI_RESOURCE_URI,
    { description: 'The live board UI.', mimeType: RESOURCE_MIME_TYPE },
    async () => ({
      contents: [
        {
          uri: UI_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: embeddedHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              // The brand typefaces. Without them the UI falls back to the system sans-serif.
              csp: { resourceDomains: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com'] },
            },
          },
        },
      ],
    }),
  );

  return mcp;
}
