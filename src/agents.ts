/**
 * Agents the board dispatches work to.
 *
 * An agent here is an MCP server with a `run` tool (see
 * `agents/agent-server.ts`). The board is its client: for each agent it claims
 * ready tasks in the agent's name, calls `run`, and mirrors the run onto the
 * thread.
 *
 *   the run's MCP task          the board thread
 *   ─────────────────────────   ──────────────────────────────────────────
 *   working + statusMessage     progress (when the agent streams no events)
 *   input_required              a question; the answer goes to tasks/update
 *   completed                   task completed, the result text as outcome
 *   failed, or an error result  task released back to the pool
 *
 *   run.activity over MCP Events  progress, and a line for each tool it uses
 *
 * Releasing the task on the board, or removing the agent, cancels the run
 * with tasks/cancel.
 *
 * An agent is either connected by URL, or a Pi agent this board starts as a
 * process on this machine. Both then go through the same dispatch loop.
 *
 * Which tasks an agent gets: those in its channel, and, when it has `takes`
 * (a description of the work it is meant to take), only those it judged to
 * fit. The board asks the agent's `match` tool about each ready task once,
 * remembers the verdict, and claims the oldest ready task that fits. Several
 * agents with different `takes` thereby split one backlog between them, and a
 * task that fits nobody waits for a person.
 *
 * An agent's MCP servers are sent with every `run`, so changing them takes
 * effect on its next task. Their configs can hold credentials, so they are kept
 * apart from everything the board shows or announces about an agent: `AgentInfo`
 * carries only each server's name and where it is.
 *
 * Two things that are not a task's fault are not held against it. An agent that
 * says it is busy is asked again shortly, and the task goes back to the pool if
 * it stays busy. An agent that fails several tasks in a row is paused until a
 * person resumes it, and those tasks are free to be taken again.
 */
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { BoardError } from './board.ts';
import type { Board, BoardEvent, ThreadView } from './board.ts';
import { McpClient, McpError, textOf } from './client.ts';
import { checkPiModel } from './pi-models.ts';
import { checkMcpServers, limitMcpServers, parseMcpServers, startMcpSignIn, summarise } from './mcp-servers.ts';
import type { McpServerStatus, McpServerSummary, McpServers } from './mcp-servers.ts';
import type { WireTap } from './client.ts';
import { EXT_EVENTS, META_SERVER_INFO } from './protocol.ts';
import type { WireLog } from './wire.ts';

type Json = Record<string, any>;

export interface AgentInfo {
  name: string;
  /** `pi`: a Pi agent this board started. `mcp`: an agent connected by URL. */
  kind: 'pi' | 'mcp';
  url: string;
  /** The channel it takes tasks from. Absent means every channel. */
  channel?: string;
  /** Standing instructions sent with every task. */
  instructions?: string;
  /** The work it is meant to take, in plain language. Absent means anything that is ready. */
  takes?: string;
  /** A Pi agent's model, as `provider/model-id`. Absent means Pi's own default. */
  model?: string;
  /**
   * Its MCP servers, as far as anyone may see them: each one's name and where it is. Their configs can hold
   * credentials, so those stay on the board and go only to the agent, with each task.
   */
  mcpServers?: McpServerSummary[];
  /** Why the board has stopped sending it tasks, when it has: it failed several in a row. A person resumes it. */
  paused?: string;
  /** Whether it answers `match`, and so can be given only the tasks that fit what it takes. */
  matches: boolean;
  startedBy: string;
  startedAt: string;
  /** False while the agent is not answering. */
  online: boolean;
  /** Whether it streams its activity over MCP Events. */
  streams: boolean;
}

export interface AgentManagerOptions {
  board: Board;
  /** Project root: where `agents/pi-agent.ts` lives and where started agents run. */
  root: string;
  /** Where each started agent's output is written, as `<name>.log`. */
  logDir: string;
  /** Remembers agents connected by URL across restarts. Omit to keep them in memory only. */
  file?: string;
  /** False when adding agents is not allowed on this board. */
  enabled: boolean;
  /** Records what the board says to its agents and hears back. */
  wire?: WireLog;
}

/** The run an agent is on: which task, and what its MCP task last said. */
export interface AgentRun {
  threadId: string;
  title: string;
  startedAt: string;
  /** The MCP task behind the `run` call, once the agent has answered with one. */
  taskId?: string;
  status?: string;
  statusMessage?: string;
}

/** A run that has ended, and how. */
export interface AgentRunRecord extends AgentRun {
  endedAt: string;
  outcome: 'completed' | 'released' | 'failed' | 'taken away';
  reason?: string;
}

/** Everything the board knows about one agent, for the UI's agent panel. */
export interface AgentDetail {
  info: AgentInfo;
  /** What the dispatcher is doing for it right now. */
  state: 'working' | 'waiting for a task' | 'paused' | 'offline' | 'stopping';
  current?: AgentRun;
  history: AgentRunRecord[];
  counts: { runs: number; completed: number; released: number; failed: number };
  /** Tasks it failed or had taken away, which it will not be sent again. */
  avoids: string[];
  /** Tasks it failed before it was paused, which it will be sent once more, after everything else. */
  retries: string[];
  /** Its verdicts on the tasks still open, newest first: which fit what it takes and which do not. */
  verdicts: Array<{ threadId: string; title: string; fits: boolean; reason?: string; at: string }>;
  /** Why it could not judge tasks the last time it tried, if it could not. */
  matchError?: string;
  /** A started agent's process and the tail of its output since it started. */
  process?: { pid?: number; logFile: string; lines: string[]; truncated: boolean };
  lastHeardAt?: string;
}

const HISTORY_KEPT = 30;
const LOG_TAIL_BYTES = 48_000;

/** What is remembered of an agent across restarts. A started agent also keeps its process id, so a reloaded board can find it again. */
type SavedAgent = Omit<AgentInfo, 'mcpServers'> & {
  /** Its MCP servers in full. This file is the only place they are written. */
  servers?: McpServers;
  /** Where an earlier version kept them. */
  mcpServers?: unknown;
  pid?: number;
  log?: { file: string; from: number };
  /** What the agent has done, so a reload does not forget it. */
  history?: AgentRunRecord[];
  counts?: AgentDetail['counts'];
  lastHeardAt?: string;
  /** Tasks it failed or had taken away. Forgetting them would send the same failing task again after every reload. */
  avoid?: string[];
  /** Tasks it failed before it was paused: see `Entry.retry`. */
  retry?: string[];
  /** Its verdicts on tasks, so a reload does not ask about them all again. */
  verdicts?: Array<[string, Verdict]>;
};

/** Whether a task fits what an agent takes. */
interface Verdict {
  fits: boolean;
  reason?: string;
  at: string;
}

/** How long a re-attached agent has to answer before the board forgets it. */
const ADOPT_TRIES = 6;

interface Entry {
  info: AgentInfo;
  /** Its MCP servers in full, credentials and all. Sent to the agent with each task and saved; never shown. */
  servers: McpServers;
  child?: ChildProcess;
  /** A started agent's process id. Without `child`, the process was started by an earlier run of this board and re-attached. */
  pid?: number;
  /** For a re-attached agent: whether it has answered since, which proves the process id is still ours. */
  confirmed?: boolean;
  /** How many times in a row it has been asked whether it is there, without an answer. */
  tries?: number;
  /** Brought back from the saved list after a restart: its first answer is not news, so it is not announced. */
  restored?: boolean;
  /** A started agent's output file, and where in it this start began. */
  log?: { file: string; from: number };
  current?: AgentRun;
  history: AgentRunRecord[];
  counts: AgentDetail['counts'];
  lastHeardAt?: string;
  /** Aborts when the agent is being removed. */
  stop: AbortController;
  /** The run in progress. */
  run?: AbortController;
  /** Tasks this agent failed or had taken away. It does not take them again, or it would retry them forever. */
  avoid: Set<string>;
  /** The tasks it has failed in a row. Enough of them and the fault is taken to be the agent's: it is paused. */
  failing: string[];
  /**
   * Tasks from a streak that paused it. Their failure was put down to the agent, so it gets each of them once more,
   * but after everything else that is ready: the work behind them must not wait on tasks that may fail again.
   */
  retry: Set<string>;
  /** Tasks on that second go. One that fails again has failed for the task's own reasons, and is not sent a third time. */
  retried: Set<string>;
  /** How many times the agent could not be reached while it held each task. */
  lost: Map<string, number>;
  /** Its verdicts on tasks, for what it takes now. Cleared when that changes. */
  verdicts: Map<string, Verdict>;
  matchError?: string;
  /** Aborted to make the dispatch loop look again, after the agent's settings change. */
  wake: AbortController;
  stoppedBy?: string;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const MAX_AGENTS = 8;
const MAX_INSTRUCTIONS = 4_000;
const MAX_TAKES = 2_000;
/** Tasks judged in one `match` call. */
const MATCH_BATCH = 20;
const MATCH_TIMEOUT_MS = 3 * 60_000;
/** After a failed `match`, how long before it is asked again. */
const MATCH_RETRY_MS = 30_000;
const VERDICTS_KEPT = 500;
/** How long to wait before asking an agent again that said it was busy, each time it does. Ten seconds in all. */
const BUSY_WAITS_MS = [300, 700, 1_500, 3_000, 4_500];
/** After handing a task back from an agent that stayed busy, how long before it is offered another. */
const BUSY_PAUSE_MS = 15_000;
/** This many failed tasks in a row and the agent is paused. */
const FAILURES_BEFORE_PAUSE = 3;
/**
 * How many times a task goes back to the pool unblamed because its agent could not be reached. An agent that is
 * away says nothing about the task. A task its agent vanishes on every time is another matter: past this it counts
 * as a failure like any other, or a task that crashes the agent would be sent to it for ever.
 */
const UNREACHABLE_RETRIES = 2;
/** How often an agent with nothing to do is checked on, so that one that has gone is shown as gone and is not sent a task. */
const IDLE_CHECK_MS = 15_000;
/** How long each answer may take when the board asks whether an agent that went away is back. */
const PROBE_BACK_MS = 20_000;
const LEASE_MS = 5 * 60_000;
const OUTCOME_LIMIT = 6_000;
const RUN_TOOL = 'run';
const MATCH_TOOL = 'match';
const ACTIVITY_EVENT = 'run.activity';

const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

export class AgentManager {
  private agents = new Map<string, Entry>();
  /** Names of agents that are being started. They are taken, though not in `agents` yet. */
  private reserved = new Set<string>();
  private options: AgentManagerOptions;

  constructor(options: AgentManagerOptions) {
    this.options = options;
    this.restore();
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** Sends everything said to and heard from one agent to the wire log, under that agent's name. */
  private tap(peer: string): ((message: WireTap) => void) | undefined {
    const wire = this.options.wire;
    return wire && ((message) => wire.record({ ...message, role: 'client', peer }));
  }

  list(): AgentInfo[] {
    return [...this.agents.values()].map((entry) => ({ ...entry.info })).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  // ── Adding and removing ────────────────────────────────────────────────

  /** Connects an agent that is already running somewhere, by the URL of its MCP endpoint. */
  async connect(input: { url: string } & AgentSettings, actor: string): Promise<AgentInfo> {
    this.mustBeEnabled();
    let url: URL;
    try {
      url = new URL(input.url.trim());
    } catch {
      throw new BoardError('invalid', 'That is not a URL. An agent’s address looks like http://127.0.0.1:4010/mcp.');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BoardError('invalid', 'An agent’s URL starts with http:// or https://.');
    const servers = parseMcpServers(input.mcpServers);
    const probe = await this.probe(url.href).catch((error: Error) => {
      throw new BoardError('invalid', `Could not connect to an agent at ${url.href}: ${error.message}`);
    });
    // Nothing is awaited between picking the name and registering it, so no other call can pick the same one.
    const name = this.pickName(input.name, probe.name);
    const described = this.describe(input, name, actor);
    if (described.takes && !probe.matches) throw cannotMatch(name);
    if (input.model?.trim()) throw new BoardError('invalid', 'Only a Pi agent started here takes a model. A connected agent picks its own.');
    return this.register({ ...described, kind: 'mcp', url: url.href, online: true, streams: probe.streams, matches: probe.matches }, servers, undefined, actor);
  }

  /** Starts a Pi agent on this machine and connects to it. */
  async start(input: AgentSettings, actor: string): Promise<AgentInfo> {
    this.mustBeEnabled();
    const name = this.pickName(input.name, 'pi');
    // Starting takes a while. The name is held meanwhile, or a second call would pick it too and start a second
    // process under it, writing to the same log.
    this.reserved.add(name);
    try {
      return await this.startReserved(name, input, actor);
    } finally {
      this.reserved.delete(name);
    }
  }

  private async startReserved(name: string, input: AgentSettings, actor: string): Promise<AgentInfo> {
    const described = this.describe(input, name, actor);
    const servers = parseMcpServers(input.mcpServers);
    const model = await checkPiModel(input.model);

    mkdirSync(this.options.logDir, { recursive: true });
    const logFile = join(this.options.logDir, `${name}.log`);
    const out = openSync(logFile, 'a');
    const from = statSync(logFile).size;
    const child = spawn(process.execPath, [join(this.options.root, 'agents', 'pi-agent.ts')], {
      cwd: this.options.root,
      stdio: ['ignore', out, out],
      env: { ...process.env, PORT: '0', PI_AGENT_NAME: name, AGENT_MANAGED: '1', ...(model ? { PI_MODEL: model } : {}) },
    });
    closeSync(out);
    let exited = false;
    child.once('exit', () => (exited = true));

    // The agent prints where it is listening as soon as it is up.
    let url: string | undefined;
    for (let attempt = 0; attempt < 100 && !url && !exited; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      // `from` is a byte offset, so cut the bytes, not the decoded text.
      url = readFileSync(logFile).subarray(from).toString('utf8').match(/^AGENT_URL (\S+)$/m)?.[1];
    }
    if (!url) {
      child.kill('SIGKILL');
      throw new BoardError('invalid', `The agent did not start. ${lastLines(logFile, from)}`);
    }
    const probe = await this.probe(url).catch((error: Error) => {
      child.kill('SIGKILL');
      throw new BoardError('invalid', `The agent started but does not answer: ${error.message}`);
    });
    return this.register({ ...described, model, kind: 'pi', url, online: true, streams: probe.streams, matches: probe.matches }, servers, child, actor, { file: logFile, from });
  }

  /**
   * Changes an agent's settings while it stays on the board. A field left out is kept; an empty one is
   * cleared. A run in progress finishes with the settings it started with; the next task gets the new ones.
   *
   * `mcpServers` replaces its servers. Their configs cannot be read back, so to change some and keep the
   * rest there are `addMcpServers`, which adds servers or replaces those of the same name, and
   * `removeMcpServers`, which takes names.
   */
  async update(name: string, input: AgentChanges, actor: string): Promise<AgentInfo> {
    this.mustBeEnabled();
    const entry = this.agents.get(name);
    if (!entry) throw new BoardError('not_found', `No agent named ${name}.`);
    const { info } = entry;
    if (input.model?.trim() && info.kind !== 'pi') throw new BoardError('invalid', 'Only a Pi agent started here takes a model. A connected agent picks its own.');
    const model = input.model !== undefined && info.kind === 'pi' ? await checkPiModel(input.model) : info.model;
    const next = this.describe(
      {
        channel: input.channel !== undefined ? input.channel : info.channel,
        instructions: input.instructions !== undefined ? input.instructions : info.instructions,
        takes: input.takes !== undefined ? input.takes : info.takes,
      },
      name,
      actor,
    );
    if (next.takes && !info.matches) throw cannotMatch(name);
    const servers = input.mcpServers !== undefined ? parseMcpServers(input.mcpServers) : { ...entry.servers };
    for (const gone of input.removeMcpServers ?? []) delete servers[gone];
    Object.assign(servers, parseMcpServers(input.addMcpServers));
    limitMcpServers(servers);

    const settings = ['channel', 'instructions', 'takes'] as const;
    const changed: Array<(typeof settings)[number] | 'mcpServers' | 'model'> = settings.filter((key) => (next[key] ?? null) !== (info[key] ?? null));
    if ((model ?? null) !== (info.model ?? null)) changed.push('model');
    if (JSON.stringify(servers) !== JSON.stringify(entry.servers)) changed.push('mcpServers');
    if (changed.length === 0) return { ...info };
    if (changed.includes('takes')) {
      entry.verdicts.clear();
      entry.matchError = undefined;
    }
    entry.servers = servers;
    Object.assign(info, { channel: next.channel, instructions: next.instructions, takes: next.takes, model, mcpServers: publicServers(servers) });
    this.save();
    const words = { channel: 'channel', instructions: 'instructions', takes: 'what it takes', model: 'model', mcpServers: 'MCP servers' };
    this.announce('agent.updated', actor, entry, `${actor} changed ${changed.map((key) => words[key]).join(', ')} of agent ${name}`);
    entry.wake.abort();
    return { ...info };
  }

  /** Lets a paused agent take tasks again. */
  resume(name: string, actor: string): AgentInfo {
    this.mustBeEnabled();
    const entry = this.agents.get(name);
    if (!entry) throw new BoardError('not_found', `No agent named ${name}.`);
    if (!entry.info.paused) return { ...entry.info };
    entry.info.paused = undefined;
    entry.failing = [];
    this.save();
    this.announce('agent.resumed', actor, entry, `${actor} resumed agent ${name}`);
    entry.wake.abort();
    return { ...entry.info };
  }

  /** Removes an agent. A run in progress is cancelled and its task handed back. */
  stop(name: string, actor: string): void {
    const entry = this.agents.get(name);
    if (!entry) throw new BoardError('not_found', `No agent named ${name}.`);
    entry.stoppedBy = actor;
    entry.stop.abort();
    entry.run?.abort();
    if (entry.child) {
      // Removal is finished when the process exits.
      entry.child.kill('SIGINT');
      setTimeout(() => entry.child?.kill('SIGKILL'), 5_000).unref();
    } else {
      this.signalAdopted(entry, 'SIGINT');
      this.remove(entry);
      setTimeout(() => this.signalAdopted(entry, 'SIGKILL'), 5_000).unref();
    }
  }

  stopAll(): void {
    for (const entry of this.agents.values()) {
      entry.stop.abort();
      entry.run?.abort();
      entry.child?.kill('SIGINT');
      this.signalAdopted(entry, 'SIGINT');
    }
  }

  /** Signals a re-attached agent's process, but only one that has answered as our agent: a process id alone could belong to anything by now. */
  private signalAdopted(entry: Entry, signal: NodeJS.Signals): void {
    if (entry.child || !entry.pid || !entry.confirmed || !alive(entry.pid)) return;
    try {
      process.kill(entry.pid, signal);
    } catch {
      // Already gone.
    }
  }

  /** One agent in full: what it is, what it is doing, what it did, and what it printed. */
  detail(name: string, logLines = 200): AgentDetail {
    const entry = this.agents.get(name);
    if (!entry) throw new BoardError('not_found', `No agent named ${name}.`);
    const { info } = entry;
    let process: AgentDetail['process'];
    if (entry.log) {
      const { lines, truncated } = tail(entry.log.file, entry.log.from, Math.max(1, Math.min(logLines, 1000)));
      process = { pid: entry.pid, logFile: entry.log.file, lines, truncated };
    }
    return {
      info: { ...info },
      state: entry.stop.signal.aborted ? 'stopping' : info.paused ? 'paused' : !info.online ? 'offline' : entry.current ? 'working' : 'waiting for a task',
      current: entry.current && { ...entry.current },
      history: entry.history.map((run) => ({ ...run })),
      counts: { ...entry.counts },
      avoids: [...entry.avoid],
      retries: [...entry.retry],
      verdicts: [...entry.verdicts]
        .flatMap(([threadId, verdict]) => {
          let thread: ThreadView;
          try {
            thread = this.options.board.getThread(threadId);
          } catch {
            return [];
          }
          return thread.task && thread.task.state !== 'done' ? [{ threadId, title: thread.title, ...verdict }] : [];
        })
        .sort((a, b) => b.at.localeCompare(a.at)),
      matchError: entry.matchError,
      process,
      lastHeardAt: entry.lastHeardAt,
    };
  }

  private register(
    described: Omit<AgentInfo, 'mcpServers'>,
    servers: McpServers,
    child: ChildProcess | undefined,
    actor: string | undefined,
    log?: Entry['log'],
    pid?: number,
  ): AgentInfo {
    const info: AgentInfo = { ...described, mcpServers: publicServers(servers) };
    const entry: Entry = {
      info, servers, child, log, pid: child?.pid ?? pid, stop: new AbortController(), avoid: new Set(), failing: [], retry: new Set(), retried: new Set(), lost: new Map(), verdicts: new Map(),
      wake: new AbortController(), history: [], counts: { runs: 0, completed: 0, released: 0, failed: 0 },
    };
    this.agents.set(info.name, entry);
    child?.once('exit', () => this.remove(entry));
    void this.loop(entry);
    this.save();
    if (actor) {
      const where = `${info.channel ? `#${info.channel}` : 'every channel'}${info.takes ? `, taking ${clip(info.takes, 80)}` : ''}`;
      const summary = info.kind === 'pi' ? `${actor} started agent ${info.name} on ${where}` : `${actor} connected agent ${info.name} on ${where}`;
      this.announce('agent.started', actor, entry, summary);
    }
    return { ...info };
  }

  private remove(entry: Entry): void {
    if (this.agents.get(entry.info.name) !== entry) return;
    entry.stop.abort();
    entry.run?.abort();
    this.agents.delete(entry.info.name);
    this.save();
    const how = entry.stoppedBy ? `${entry.info.kind === 'pi' ? 'stopped' : 'removed'} by ${entry.stoppedBy}` : 'exited';
    this.announce('agent.stopped', entry.stoppedBy ?? 'board', entry, `Agent ${entry.info.name} ${how}`);
  }

  // ── MCP servers ────────────────────────────────────────────────────────

  /** Where a Pi agent started by this board works, which is where its stdio MCP servers start. */
  private get workspace(): string {
    // Resolved the way the agent resolves it, from the project root, so an absolute PI_WORKSPACE is the same folder for both.
    return resolve(this.options.root, process.env.PI_WORKSPACE || 'workspace');
  }

  /**
   * Reads and checks MCP servers: those given (text or an `mcpServers` object), or, without them, the named
   * agent's own. Each is connected to as a Pi agent here would, from this machine. Servers that were given
   * are handed back as read, for whoever gave them to save; an agent's own are not.
   */
  async checkServers(input: { name?: string; mcpServers?: unknown }): Promise<{ mcpServers?: McpServers; status: McpServerStatus[] }> {
    this.mustBeEnabled();
    const given = input.mcpServers !== undefined ? parseMcpServers(input.mcpServers) : undefined;
    const servers = given ?? this.mustAgent(input.name).servers;
    mkdirSync(this.workspace, { recursive: true });
    const status = await checkMcpServers(servers, this.workspace);
    return given ? { mcpServers: given, status } : { status };
  }

  /** Starts signing in to one OAuth MCP server, from the given servers or the named agent's. */
  async signIn(input: { server: string; name?: string; mcpServers?: unknown }): Promise<{ authorizationUrl?: string; signedIn?: boolean }> {
    this.mustBeEnabled();
    const servers = input.mcpServers !== undefined ? parseMcpServers(input.mcpServers) : this.mustAgent(input.name).servers;
    const config = servers[input.server];
    if (!config) throw new BoardError('not_found', `No MCP server named ${input.server}.`);
    return startMcpSignIn(input.server, config, this.workspace);
  }

  private mustAgent(name: string | undefined): Entry {
    const entry = this.agents.get(name ?? '');
    if (!entry) throw new BoardError('not_found', `No agent named ${name}.`);
    return entry;
  }

  // ── Dispatch ───────────────────────────────────────────────────────────

  /** One agent's life on the board: wait for a task it may take, run it, repeat. */
  private async loop(entry: Entry): Promise<void> {
    const { info, stop } = entry;
    const tap = this.tap(info.name);
    const client = new McpClient(info.url, 'mcp-board', { elicitation: {} }, (message) => {
      if (message.dir === 'in') entry.lastHeardAt = new Date().toISOString();
      tap?.(message);
    });
    const stopped = aborted(stop.signal);
    while (!stop.signal.aborted) {
      if (!info.online) {
        const adopted = info.kind === 'pi' && !entry.child;
        // Asked at once the first time (it was probably working a moment ago, before the board reloaded), then every five seconds.
        if (entry.tries) await pause(5_000, stop.signal);
        // A slow agent is still an agent: it gets longer to answer than when it is first added.
        const probe = await this.probe(info.url, PROBE_BACK_MS).catch(() => undefined);
        if (stop.signal.aborted) continue;
        if (probe) {
          info.streams = probe.streams;
          info.matches = probe.matches;
          entry.confirmed = true;
          entry.tries = 0;
          entry.lastHeardAt = new Date().toISOString();
          if (entry.restored) info.online = true;
          else this.setOnline(entry, true);
          entry.restored = false;
          continue;
        }
        entry.tries = (entry.tries ?? 0) + 1;
        if (adopted && (!alive(entry.pid) || (!entry.confirmed && entry.tries >= ADOPT_TRIES))) {
          // Its process is gone, or whatever has that process id now is not our agent.
          this.remove(entry);
          return;
        }
        continue;
      }
      const { board } = this.options;
      // A wake-up is spent once the loop comes round again; a fresh one is armed for the next change.
      if (entry.wake.signal.aborted) entry.wake = new AbortController();
      if (info.paused) {
        await Promise.race([stopped, aborted(entry.wake.signal)]);
        continue;
      }
      const choosy = Boolean(info.takes && info.matches);
      if (choosy) {
        // Judge the ready tasks it has no verdict on yet, a batch at a time, before taking any.
        const unjudged = board.listReady({ channel: info.channel, exclude: entry.avoid }).filter((t) => !entry.verdicts.has(t.id));
        if (unjudged.length > 0) {
          const judged = await this.judge(entry, client, unjudged.slice(0, MATCH_BATCH));
          if (!judged) await Promise.race([pause(MATCH_RETRY_MS, stop.signal), aborted(entry.wake.signal)]);
          continue;
        }
      }
      let thread: ThreadView | undefined;
      const accept = choosy ? (id: string) => entry.verdicts.get(id)?.fits === true : undefined;
      // The tasks it is to try once more wait until nothing else is ready for it.
      const later = [...entry.avoid, ...entry.retry];
      const other = entry.retry.size > 0 && board.listReady({ channel: info.channel, exclude: later, accept }).length > 0;
      const wait = board.waitForClaim({ channel: info.channel, exclude: other ? later : entry.avoid, accept }, info.name, LEASE_MS);
      // A choosy agent also wakes for a task it has not judged yet; any agent wakes when its settings change.
      const fresh = choosy ? this.untilUnjudged(entry) : undefined;
      // And every so often with nothing to do, to see that the agent is still there.
      const beat = new AbortController();
      let quiet = false;
      const idle = pause(IDLE_CHECK_MS, AbortSignal.any([stop.signal, beat.signal])).then(() => void (quiet = !beat.signal.aborted));
      await Promise.race([wait.promise.then((claimed) => (thread = claimed)), stopped, aborted(entry.wake.signal), idle, ...(fresh ? [fresh.promise] : [])]);
      beat.abort();
      wait.cancel();
      fresh?.cancel();
      // A claim that landed at the same moment as another wake-up is still ours to work.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!thread) {
        if (quiet && !stop.signal.aborted && !(await this.reachable(info.url))) this.setOnline(entry, false);
        continue;
      }
      if (stop.signal.aborted) this.release(thread.id, info.name, 'The agent was removed.');
      else if ((await this.work(entry, client, thread)) === 'busy') {
        // It could not take the task it was offered. Offering it the next one at once would end the same way.
        await Promise.race([pause(BUSY_PAUSE_MS, stop.signal), aborted(entry.wake.signal)]);
      }
    }
  }

  /** Runs one claimed task on the agent. Resolves to `busy` when the agent would not take it because it had another run going. */
  private async work(entry: Entry, client: McpClient, thread: ThreadView): Promise<'busy' | void> {
    const { board } = this.options;
    const { info } = entry;
    const threadId = thread.id;
    if (entry.retry.delete(threadId)) entry.retried.add(threadId);
    const run = new AbortController();
    entry.run = run;
    entry.current = { threadId, title: thread.title, startedAt: new Date().toISOString() };
    entry.counts.runs++;
    /** How the run ended, for the agent's history. The first word on it wins. */
    let ending: Pick<AgentRunRecord, 'outcome' | 'reason'> | undefined;
    const end = (outcome: AgentRunRecord['outcome'], reason?: string) => {
      ending ??= { outcome, reason: reason?.slice(0, 300) };
    };
    let taskId: string | undefined;
    let gone = false; // the board task is no longer ours
    let handedBack = false; // released by us through no fault of the task's, so it may be taken again
    let busy = false;
    let streaming: Promise<void> | undefined;
    let lastStatus: string | undefined;
    const asked = new Map<string, { key: string; field: string }>(); // board question id -> the agent's input request
    const seen = new Set<string>();

    const quietly = (action: () => unknown) => {
      try {
        action();
      } catch {
        // The task was released or finished under us; the run is being wound down.
      }
    };

    const renew = setInterval(() => {
      try {
        board.renew(threadId, info.name, LEASE_MS);
      } catch {
        gone = true;
        run.abort();
      }
    }, LEASE_MS / 3);

    const unsubscribe = board.subscribe((event: BoardEvent) => {
      if (event.threadId !== threadId) return;
      if (event.type === 'task.released') {
        // Released by us after a failure, or taken away by someone: either way, not ours to retry.
        end('taken away', event.actor === info.name ? undefined : `released by ${event.actor}`);
        if (!handedBack) entry.avoid.add(threadId);
        gone = true;
        run.abort();
      }
      if (event.type === 'task.answered' && taskId) {
        const request = asked.get(String(event.detail?.questionId));
        if (!request) return;
        asked.delete(String(event.detail?.questionId));
        void client
          .updateTask(taskId, { [request.key]: { action: 'accept', content: { [request.field]: event.message?.text ?? '' } } })
          .catch(() => undefined);
      }
    });

    /** Mirrors each state of the run's MCP task onto the thread. */
    const onTask = (task: Json) => {
      if (entry.current) {
        entry.current.taskId = task.taskId;
        entry.current.status = task.status;
        entry.current.statusMessage = task.statusMessage;
      }
      if (!taskId) {
        taskId = task.taskId as string;
        if (info.streams) streaming = this.follow(client, taskId, threadId, info.name, run.signal);
      }
      if (task.status === 'working' && !info.streams && task.statusMessage && task.statusMessage !== lastStatus) {
        lastStatus = task.statusMessage;
        quietly(() => board.progress(threadId, info.name, task.statusMessage));
      }
      if (task.status !== 'input_required') return;
      for (const [key, request] of Object.entries((task.inputRequests ?? {}) as Record<string, Json>)) {
        if (seen.has(key)) continue;
        seen.add(key);
        const field = Object.keys(request.params?.requestedSchema?.properties ?? {})[0];
        if (request.method !== 'elicitation/create' || request.params?.mode === 'url' || !field) {
          // Only a question with one field to fill in can be put to the people on the board.
          void client.updateTask(taskId!, { [key]: { action: 'decline' } }).catch(() => undefined);
          continue;
        }
        quietly(() => {
          const question = board.ask(threadId, info.name, String(request.params.message)).task?.question;
          if (question) asked.set(question.id, { key, field });
        });
      }
    };

    try {
      const args = {
        task: describeTask(thread, board.getMessages(threadId)),
        ...(info.instructions ? { instructions: info.instructions } : {}),
        // Always, to a Pi agent: an empty one means Pi's default, not the model the process was started with.
        ...(info.kind === 'pi' ? { model: info.model ?? '' } : {}),
        ...(Object.keys(entry.servers).length ? { mcpServers: entry.servers } : {}),
        context: { source: 'mcp-board', threadId, channel: thread.channel, title: thread.title, labels: thread.labels },
      };
      let result = await client.callTool(RUN_TOOL, args, { signal: run.signal, onTask });
      // An agent whose last run was just cancelled can still be winding it down, and says it is busy. That is
      // no failure of this task: the claim is kept and the agent is asked again, a little later each time.
      for (const wait of BUSY_WAITS_MS) {
        if (!isBusy(result)) break;
        if (entry.current) entry.current.statusMessage = `${info.name} is still busy with another run. Asking it again.`;
        await pause(wait, run.signal);
        result = await client.callTool(RUN_TOOL, args, { signal: run.signal, onTask });
      }
      // Let the last of the activity stream land before the outcome does.
      if (streaming) await Promise.race([streaming, new Promise((resolve) => setTimeout(resolve, 250))]);
      const text = textOf(result).slice(0, OUTCOME_LIMIT);
      if (gone) return;
      if (isBusy(result)) {
        // Still busy. The task goes back to the pool, and is not held against the agent.
        busy = true;
        handedBack = true;
        end('released', 'the agent was busy with another run');
        this.release(threadId, info.name, `${info.name} is busy with another run, so this is back in the pool.`);
      } else if (result.isError) {
        end('failed', text || 'The agent reported an error.');
        this.release(threadId, info.name, text || 'The agent reported an error.');
      } else {
        end('completed', firstLine(text));
        quietly(() => board.complete(threadId, info.name, text || 'Done.'));
      }
    } catch (error) {
      if (gone) return;
      if (entry.stop.signal.aborted) {
        end('released', 'The agent was removed.');
        this.release(threadId, info.name, 'The agent was removed.');
      } else if (error instanceof McpError) {
        end('failed', error.message);
        this.release(threadId, info.name, `${info.name} could not finish: ${error.message}`);
      } else {
        // No answer at all: the agent cannot be reached. That is not the task's doing, so it goes back to the pool
        // unblamed and the agent may take it when it is back. See UNREACHABLE_RETRIES for where that stops.
        const times = (entry.lost.get(threadId) ?? 0) + 1;
        entry.lost.set(threadId, times);
        if (times <= UNREACHABLE_RETRIES) {
          handedBack = true;
          end('released', `the agent could not be reached: ${(error as Error).message}`);
          this.release(threadId, info.name, `${info.name} could not be reached, so this is back in the pool.`);
        } else {
          end('failed', `stopped answering ${times} times on this task: ${(error as Error).message}`);
          this.release(threadId, info.name, `${info.name} stopped answering on this task ${times} times, so it will not be sent it again.`);
        }
        this.setOnline(entry, false);
      }
    } finally {
      clearInterval(renew);
      unsubscribe();
      run.abort();
      entry.run = undefined;
      const { outcome, reason } = ending ?? { outcome: 'released' as const, reason: undefined };
      const key = outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'failed' : 'released';
      entry.counts[key]++;
      if (entry.current) entry.history.unshift({ ...entry.current, endedAt: new Date().toISOString(), outcome, reason });
      entry.history.length = Math.min(entry.history.length, HISTORY_KEPT);
      entry.current = undefined;
      if (outcome !== 'failed') entry.retried.delete(threadId);
      if (outcome === 'completed') {
        entry.failing = [];
        entry.retried.clear();
        entry.lost.delete(threadId);
      }
      if (outcome === 'failed') {
        entry.failing.push(threadId);
        if (entry.failing.length >= FAILURES_BEFORE_PAUSE) this.suspend(entry, reason);
      }
      this.save();
    }
    return busy ? 'busy' : undefined;
  }

  /**
   * Stops sending tasks to an agent that keeps failing them. One failed task may be the task's fault; several
   * in a row are the agent's (no model, no login, a provider that is down), and sending it the rest of the
   * queue would only fail those too. So the tasks of the streak are not held against it either: once it is
   * put right and resumed, it is sent each of them once more.
   *
   * Once more, and last. Resumed, it takes whatever else is ready first, so the work behind a task that fails
   * for its own reasons is not kept waiting, and a task that fails on that second go is not sent a third time.
   */
  private suspend(entry: Entry, reason?: string): void {
    if (this.agents.get(entry.info.name) !== entry || entry.stop.signal.aborted) return;
    const count = entry.failing.length;
    const again = entry.failing.filter((id) => entry.retried.has(id));
    for (const id of entry.failing) {
      if (entry.retried.delete(id)) continue; // its second failure: it stays among the tasks to avoid
      entry.avoid.delete(id);
      entry.retry.add(id);
    }
    entry.failing = [];
    const before = again.length === 0 ? '' : again.length === count ? ' They had all failed before, so it will not be sent them again.' : ` ${again.length} of them had failed before, and it will not be sent ${again.length === 1 ? 'that one' : 'those'} again.`;
    entry.info.paused = `It failed ${count} tasks in a row.${before}${reason ? ` The last one: ${reason}` : ''}`;
    this.announce('agent.paused', 'board', entry, `Agent ${entry.info.name} was paused after failing ${count} tasks in a row`);
  }

  /** Asks the agent which of these tasks fit what it takes, and remembers its verdicts. False when it could not say. */
  private async judge(entry: Entry, client: McpClient, threads: ThreadView[]): Promise<boolean> {
    const { info } = entry;
    const takes = info.takes!;
    const signal = AbortSignal.any([entry.stop.signal, entry.wake.signal, AbortSignal.timeout(MATCH_TIMEOUT_MS)]);
    try {
      const result = await client.callTool(
        MATCH_TOOL,
        {
          takes,
          ...(info.kind === 'pi' ? { model: info.model ?? '' } : {}),
          tasks: threads.map((thread) => ({
            id: thread.id,
            title: thread.title,
            channel: thread.channel,
            ...(Object.keys(thread.labels).length ? { labels: thread.labels } : {}),
            ...(thread.body ? { body: clip(thread.body, 1_200) } : {}),
          })),
        },
        { signal },
      );
      if (result.isError) throw new Error(textOf(result) || 'it reported an error');
      // What it takes may have changed while it was judging; those verdicts are for the old description.
      if (info.takes !== takes || entry.stop.signal.aborted) return true;
      const matches = Array.isArray(result.structuredContent?.matches) ? (result.structuredContent.matches as Json[]) : [];
      const at = new Date().toISOString();
      for (const thread of threads) {
        const verdict = matches.find((match) => match?.id === thread.id);
        entry.verdicts.set(
          thread.id,
          typeof verdict?.fits === 'boolean'
            ? { fits: verdict.fits, reason: typeof verdict.reason === 'string' ? clip(verdict.reason, 200) : undefined, at }
            : { fits: false, reason: 'the agent gave no verdict', at },
        );
      }
      entry.matchError = undefined;
      this.save();
      return true;
    } catch (error) {
      if (entry.stop.signal.aborted || entry.wake.signal.aborted) return true;
      entry.matchError = `${(error as Error).message}`.slice(0, 300);
      return false;
    }
  }

  /** Resolves when a ready task in the agent's channel has no verdict from it yet. */
  private untilUnjudged(entry: Entry): { promise: Promise<void>; cancel: () => void } {
    const { board } = this.options;
    let unsubscribe = () => {};
    const promise = new Promise<void>((resolve) => {
      unsubscribe = board.subscribe((event) => {
        if (event.type !== 'task.ready') return;
        if (board.listReady({ channel: entry.info.channel, exclude: entry.avoid }).some((t) => !entry.verdicts.has(t.id))) resolve();
      });
    });
    return { promise: promise.finally(unsubscribe), cancel: unsubscribe };
  }

  /** Streams the run's activity from the agent and writes it into the thread as it happens. */
  private async follow(client: McpClient, taskId: string, threadId: string, name: string, signal: AbortSignal): Promise<void> {
    const { board } = this.options;
    try {
      // From the start of the agent's log, so nothing between the call and this subscription is lost.
      for await (const event of client.events(ACTIVITY_EVENT, { taskId }, '0', signal)) {
        const { kind, text, percent, tool } = event.data;
        if (typeof text !== 'string' || !text) continue;
        try {
          if (kind === 'progress') board.progress(threadId, name, text, typeof percent === 'number' ? percent : undefined);
          else board.activity(threadId, name, kind === 'tool' && tool ? `${tool} ${text}` : text, { kind, tool });
        } catch {
          return; // the task is no longer ours
        }
      }
    } catch {
      // Without the stream the run still completes; the thread just shows less of it.
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  /**
   * Whether anything is at an agent's address: whether its port takes a connection. That is all it asks. An agent
   * that is slow to answer, because it is busy or its machine is loaded, is still there, and waiting for its answer
   * here would call it gone. It is not an MCP message either, so it stays out of the wire log.
   */
  private async reachable(url: string): Promise<boolean> {
    const at = new URL(url);
    const port = Number(at.port) || (at.protocol === 'https:' ? 443 : 80);
    const host = at.hostname.replace(/^\[|\]$/g, '');
    for (let attempt = 0; attempt < 2; attempt++) {
      const connected = await new Promise<boolean>((resolve) => {
        const socket = connectTcp({ host, port });
        const done = (ok: boolean) => (socket.destroy(), resolve(ok));
        socket.setTimeout(5_000, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
      });
      // Tried once more before it is called gone: one refused connection is not an outage.
      if (connected) return true;
    }
    return false;
  }

  /**
   * Asks a server who it is, and checks that it is an agent. `answerMs` is how long each of its two answers may take:
   * short when someone is waiting to add the agent, longer when the board is checking whether an agent is back.
   */
  private async probe(url: string, answerMs = 5_000): Promise<{ name: string; streams: boolean; matches: boolean }> {
    const client = new McpClient(url, 'mcp-board', {}, this.tap(new URL(url).host));
    const discovery = await client.discover(AbortSignal.timeout(answerMs));
    const tools = await client.listTools(AbortSignal.timeout(answerMs));
    if (!tools.some((tool) => tool.name === RUN_TOOL)) {
      throw new Error(`it is an MCP server, but it has no \`${RUN_TOOL}\` tool`);
    }
    return {
      name: String(discovery._meta?.[META_SERVER_INFO]?.name ?? 'agent'),
      streams: Boolean(discovery.capabilities?.extensions?.[EXT_EVENTS]),
      matches: tools.some((tool) => tool.name === MATCH_TOOL),
    };
  }

  private describe(input: Pick<AgentSettings, 'channel' | 'instructions' | 'takes'>, name: string, actor: string) {
    const channel = input.channel?.trim() || undefined;
    if (channel && !this.options.board.listChannels().some((c) => c.path === channel)) {
      throw new BoardError('not_found', `No channel "${channel}".`);
    }
    return {
      name,
      channel,
      instructions: input.instructions?.trim().slice(0, MAX_INSTRUCTIONS) || undefined,
      takes: input.takes?.trim().slice(0, MAX_TAKES) || undefined,
      startedBy: actor,
      startedAt: new Date().toISOString(),
    };
  }

  /** The name asked for, which must be free; or, when none was given, the suggestion with a number added until it is. */
  private pickName(asked: string | undefined, suggestion: string): string {
    if (this.agents.size + this.reserved.size >= MAX_AGENTS) throw new BoardError('conflict', `${MAX_AGENTS} agents are already on the board. Remove one first.`);
    const taken = (name: string) => this.agents.has(name) || this.reserved.has(name);
    const given = asked?.trim();
    if (given) {
      if (!NAME.test(given)) throw new BoardError('invalid', 'An agent name is 1 to 32 letters, digits, dots, dashes or underscores.');
      if (taken(given)) throw new BoardError('conflict', `An agent named ${given} is ${this.reserved.has(given) ? 'being started right now' : 'already on the board'}.`);
      return given;
    }
    const base = suggestion.replace(/[^a-z0-9._-]+/gi, '-').replace(/^[^a-z0-9]+|-+$/gi, '').slice(0, 28) || 'agent';
    for (let n = 1; ; n++) {
      const name = n === 1 ? base : `${base}-${n}`;
      if (!taken(name)) return name;
    }
  }

  private mustBeEnabled(): void {
    if (!this.enabled) {
      throw new BoardError('invalid', 'Adding agents is turned off because this board is reachable from other machines.');
    }
  }

  private release(threadId: string, name: string, reason: string): void {
    try {
      this.options.board.release(threadId, name, { reason: reason.slice(0, 500) });
    } catch {
      // Already released or finished.
    }
  }

  private setOnline(entry: Entry, online: boolean): void {
    if (entry.info.online === online || this.agents.get(entry.info.name) !== entry) return;
    entry.info.online = online;
    this.announce(online ? 'agent.online' : 'agent.offline', 'board', entry, `Agent ${entry.info.name} ${online ? 'is answering again' : 'is not answering'}`);
  }

  private announce(type: `agent.${'started' | 'stopped' | 'updated' | 'paused' | 'resumed' | 'offline' | 'online'}`, actor: string, entry: Entry, summary: string): void {
    this.options.board.announce(type, actor, entry.info.channel ?? '', summary, { agent: { ...entry.info }, agents: this.list() });
  }

  // ── Remembering connected agents ───────────────────────────────────────

  private save(): void {
    if (!this.options.file) return;
    const saved: SavedAgent[] = [...this.agents.values()]
      .filter((entry) => entry.info.kind === 'mcp' || entry.pid)
      .map(({ info: { mcpServers: _shown, ...info }, ...entry }) => ({
        ...info,
        ...(Object.keys(entry.servers).length ? { servers: entry.servers } : {}),
        ...(info.kind === 'pi' ? { pid: entry.pid, log: entry.log } : {}),
        history: entry.history,
        counts: entry.counts,
        lastHeardAt: entry.lastHeardAt,
        avoid: [...entry.avoid],
        retry: [...entry.retry],
        verdicts: [...entry.verdicts].slice(-VERDICTS_KEPT),
      }));
    try {
      mkdirSync(dirname(this.options.file), { recursive: true });
      // MCP server configs are in here, credentials and all: the file is for its owner only.
      writeFileSync(this.options.file, JSON.stringify(saved, null, 2), { mode: 0o600 });
      chmodSync(this.options.file, 0o600);
    } catch (error) {
      console.error(`[agents] could not save ${this.options.file}:`, error);
    }
  }

  /**
   * Agents connected by URL come back after a restart, offline until they answer.
   * A started agent comes back only if its process is still running, which is
   * what happens when the board reloads in place (`bun run dev`): the process
   * survives, and the board re-attaches to it once it answers at its address.
   * After a real stop the board stopped its agents, so there is nothing to find.
   */
  private restore(): void {
    if (!this.options.file || !this.enabled) return;
    let saved: SavedAgent[];
    try {
      saved = JSON.parse(readFileSync(this.options.file, 'utf8')) as SavedAgent[];
    } catch {
      return;
    }
    for (const { pid, log, history, counts, lastHeardAt, avoid, retry, verdicts, servers, mcpServers: legacy, ...info } of saved) {
      if (typeof info.url !== 'string' || this.agents.has(info.name)) continue;
      const adopted = info.kind === 'pi' && typeof pid === 'number' && alive(pid);
      if (info.kind !== 'mcp' && !adopted) continue;
      let kept: McpServers = {};
      try {
        // An earlier version kept the configs under `mcpServers`, where the public summary is now.
        kept = parseMcpServers(servers ?? (Array.isArray(legacy) ? undefined : legacy));
      } catch (error) {
        console.error(`[agents] ${info.name}: its saved MCP servers could not be read and were dropped: ${(error as Error).message}`);
      }
      this.register({ ...info, matches: info.matches ?? false, online: false }, kept, undefined, undefined, adopted ? log : undefined, adopted ? pid : undefined);
      const entry = this.agents.get(info.name)!;
      entry.restored = true;
      if (Array.isArray(history)) entry.history = history.slice(0, HISTORY_KEPT);
      if (counts) entry.counts = { ...entry.counts, ...counts };
      entry.lastHeardAt = lastHeardAt;
      if (Array.isArray(avoid)) for (const id of avoid) entry.avoid.add(id);
      if (Array.isArray(retry)) for (const id of retry) entry.retry.add(id);
      if (Array.isArray(verdicts)) for (const [id, verdict] of verdicts) entry.verdicts.set(id, verdict);
    }
    this.save();
  }
}

/** The task as the agent receives it: the thread, and what has been said on it so far. */
function describeTask(thread: ThreadView, messages: Array<{ author: string; kind: string; text: string }>): string {
  const labels = Object.entries(thread.labels).map(([key, value]) => `${key}=${value}`);
  const said = messages.filter((message) => message.kind !== 'activity' && message.kind !== 'system');
  return [
    thread.title,
    labels.length > 0 ? `Labels: ${labels.join(', ')}` : '',
    thread.body ? `\n${thread.body}` : '',
    said.length > 0 ? '\nSaid on the thread so far:' : '',
    ...said.map((message) => `- ${message.author}${message.kind === 'post' ? '' : ` (${message.kind})`}: ${message.text}`),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Whether a process with this id is running. */
function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM: it exists, it just is not ours to signal.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
  }
  // An agent that exited after the board reloaded is left as a zombie: nothing waits for it any more. It still has its id, but it is not running.
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return state.status !== 0 ? state.error !== undefined : !state.stdout.trim().startsWith('Z');
}

/** What a person sets on an agent, when adding it or later. */
export interface AgentSettings {
  name?: string;
  channel?: string;
  instructions?: string;
  takes?: string;
  /** A Pi agent's model, as `provider/model-id`. Empty means Pi's own default. */
  model?: string;
  /** An `mcpServers` object, or text to read one from: JSON, or one URL or command per line. */
  mcpServers?: unknown;
}

/** What can be changed on an agent that is on the board. */
export interface AgentChanges extends Omit<AgentSettings, 'name'> {
  /** Servers to add, or to replace those of the same name with, in any form `mcpServers` takes. */
  addMcpServers?: unknown;
  /** Names of servers to take away. */
  removeMcpServers?: string[];
}

/** What anyone may see of an agent's servers. Absent when it has none. */
const publicServers = (servers: McpServers): McpServerSummary[] | undefined => (Object.keys(servers).length ? summarise(servers) : undefined);

/** An agent's way of saying it cannot take a run right now: an error result with `structuredContent.busy` set. */
const isBusy = (result: Json): boolean => result.isError === true && result.structuredContent?.busy === true;

const cannotMatch = (name: string) =>
  new BoardError(
    'invalid',
    `${name} cannot judge which tasks fit it (it has no \`${MATCH_TOOL}\` tool), so it takes whatever is ready in its channel. Leave “takes” empty, or give it a channel of its own.`,
  );

const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

const firstLine = (text: string) => text.split('\n').find((line) => line.trim())?.trim().slice(0, 300);

/** The last lines written to a file since byte `from`, reading no more than the end of it. */
function tail(file: string, from: number, count: number): { lines: string[]; truncated: boolean } {
  let fd: number | undefined;
  try {
    const size = statSync(file).size;
    const start = Math.max(from, size - LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    fd = openSync(file, 'r');
    readSync(fd, buffer, 0, buffer.length, start);
    let lines = buffer.toString('utf8').split('\n');
    if (start > from) lines = lines.slice(1); // the first line was cut in half
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return { lines: lines.slice(-count), truncated: start > from || lines.length > count };
  } catch {
    return { lines: [], truncated: false };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function lastLines(file: string, from: number): string {
  try {
    return readFileSync(file).subarray(from).toString('utf8').trim().split('\n').slice(-3).join(' ').slice(0, 400);
  } catch {
    return '';
  }
}
