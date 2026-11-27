/**
 * Starts and stops Pi workers on behalf of the board UI.
 *
 * Each agent is a separate `agents/pi-worker.ts` process pointed back at this
 * board. They are announced on the board's event log, so everyone watching
 * sees who is working and when an agent comes or goes.
 *
 * A worker runs shell commands for whatever task is posted, so starting one
 * is only offered while the board listens on loopback.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BoardError } from './board.ts';
import type { Board } from './board.ts';

export interface AgentInfo {
  name: string;
  kind: 'pi';
  /** The channel it takes tasks from. Absent means every channel. */
  channel?: string;
  /** Extra instructions given when it was started. */
  instructions?: string;
  startedBy: string;
  startedAt: string;
}

export interface AgentManagerOptions {
  board: Board;
  /** The MCP endpoint the workers connect to. */
  boardUrl: string;
  /** Project root: where `agents/pi-worker.ts` lives and where workers run. */
  root: string;
  /** Where each agent's output is written, as `<name>.log`. */
  logDir: string;
  /** False when starting agents is not allowed on this board. */
  enabled: boolean;
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const MAX_AGENTS = 6;
const MAX_INSTRUCTIONS = 4_000;

export class AgentManager {
  private running = new Map<string, { info: AgentInfo; child: ChildProcess; stoppedBy?: string }>();
  private options: AgentManagerOptions;

  constructor(options: AgentManagerOptions) {
    this.options = options;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  list(): AgentInfo[] {
    return [...this.running.values()].map((entry) => entry.info).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** A name nobody is using yet: pi, pi-2, pi-3, … */
  suggestName(): string {
    for (let n = 1; ; n++) {
      const name = n === 1 ? 'pi' : `pi-${n}`;
      if (!this.running.has(name)) return name;
    }
  }

  async start(input: { name?: string; channel?: string; instructions?: string }, actor: string): Promise<AgentInfo> {
    if (!this.enabled) {
      throw new BoardError('invalid', 'Starting agents is turned off because this board is reachable from other machines.');
    }
    const name = input.name?.trim() || this.suggestName();
    if (!NAME.test(name)) throw new BoardError('invalid', 'An agent name is 1 to 32 letters, digits, dots, dashes or underscores.');
    if (this.running.has(name)) throw new BoardError('conflict', `An agent named ${name} is already running.`);
    if (this.running.size >= MAX_AGENTS) throw new BoardError('conflict', `${MAX_AGENTS} agents are already running. Stop one first.`);
    const channel = input.channel?.trim() || undefined;
    if (channel && !this.options.board.listChannels().some((c) => c.path === channel)) {
      throw new BoardError('not_found', `No channel "${channel}".`);
    }
    const instructions = input.instructions?.trim().slice(0, MAX_INSTRUCTIONS) || undefined;

    mkdirSync(this.options.logDir, { recursive: true });
    const logFile = join(this.options.logDir, `${name}.log`);
    const out = openSync(logFile, 'a');
    const child = spawn(process.execPath, [join(this.options.root, 'agents', 'pi-worker.ts')], {
      cwd: this.options.root,
      stdio: ['ignore', out, out],
      env: {
        ...process.env,
        BOARD_URL: this.options.boardUrl,
        PI_AGENT_NAME: name,
        PI_CHANNEL: channel ?? '',
        PI_INSTRUCTIONS: instructions ?? '',
        PI_MANAGED: '1',
      },
    });
    closeSync(out);

    const info: AgentInfo = { name, kind: 'pi', channel, instructions, startedBy: actor, startedAt: new Date().toISOString() };
    const entry: { info: AgentInfo; child: ChildProcess; stoppedBy?: string } = { info, child };
    let announced = false;
    const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
    void exited.then((code) => {
      if (this.running.get(name) !== entry) return;
      this.running.delete(name);
      if (!announced) return;
      const why = entry.stoppedBy ? `stopped by ${entry.stoppedBy}` : `exited${code ? ` with code ${code}` : ''}`;
      this.options.board.announce('agent.stopped', entry.stoppedBy ?? 'board', channel ?? '', `Agent ${name} ${why}`, {
        agent: info,
        agents: this.list(),
      });
    });
    this.running.set(name, entry);

    // A worker that cannot start (no Pi login, say) dies at once. Report that instead of a phantom agent.
    const early = await Promise.race([exited.then(() => 'exited' as const), new Promise<'up'>((resolve) => setTimeout(() => resolve('up'), 1_200))]);
    if (early === 'exited') {
      throw new BoardError('invalid', `The agent stopped as soon as it started. ${lastLines(logFile)}`);
    }
    announced = true;
    this.options.board.announce(
      'agent.started',
      actor,
      channel ?? '',
      `${actor} started agent ${name} on ${channel ? `#${channel}` : 'every channel'}`,
      { agent: info, agents: this.list() },
    );
    return info;
  }

  /** Asks the agent to stop. It hands back any task it holds before it exits. */
  stop(name: string, actor: string): void {
    const entry = this.running.get(name);
    if (!entry) throw new BoardError('not_found', `No running agent named ${name}.`);
    entry.stoppedBy = actor;
    entry.child.kill('SIGINT');
    setTimeout(() => {
      if (this.running.get(name) === entry) entry.child.kill('SIGKILL');
    }, 10_000).unref();
  }

  stopAll(): void {
    for (const entry of this.running.values()) entry.child.kill('SIGINT');
  }
}

function lastLines(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-3).join(' ').slice(0, 400);
  } catch {
    return '';
  }
}
