/**
 * Pi as an MCP server: an agent you call, whose run is an MCP task.
 *
 *   bun agents/pi-agent.ts
 *
 * It prints its URL and waits. Any MCP client can then call its `run` tool
 * with a task; the board does exactly that for the tasks it dispatches. See
 * `agent-server.ts` for the contract.
 *
 * Environment:
 *   PORT            port to listen on                 a free one
 *   PI_AGENT_NAME   the agent's name                  pi
 *   PI_WORKSPACE    directory Pi works in             ./workspace
 *   PI_MODEL        provider/model-id                 Pi's own default
 *                   (a `model` sent with a run or match overrides it; an
 *                   empty one means Pi's own default)
 *   PI_INSTRUCTIONS standing instructions, on top of any sent with a run
 *   PI_SKIP_CHECK   set to start without checking that Pi has a model it can
 *                   use (the test suite does, so it runs without a Pi login)
 *
 * It refuses to start when Pi cannot run: an unknown PI_MODEL, or no login. An
 * agent that starts anyway fails every task it is given.
 *
 * Besides `run` it answers `match`: which of a list of tasks fit a description
 * of the work it is meant to take, so the board hands it only those.
 *
 * Pi runs shell commands without asking. Give it a workspace you are happy for
 * it to change, and only let callers you trust reach it.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { serveAgent } from './agent-server.ts';
import { checkPi, matchTasks, runPi } from './pi-session.ts';

const name = process.env.PI_AGENT_NAME || 'pi';
const workspace = resolve(process.env.PI_WORKSPACE || 'workspace');
const standing = process.env.PI_INSTRUCTIONS?.trim();
/** The model a caller sent wins, an empty one included; with none sent, PI_MODEL. Undefined is Pi's own default. */
const modelFor = (sent: string | undefined) => (sent !== undefined ? sent.trim() : process.env.PI_MODEL) || undefined;
const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);

mkdirSync(workspace, { recursive: true });

if (!process.env.PI_SKIP_CHECK) {
  try {
    log(`model: ${await checkPi(process.env.PI_MODEL || undefined)}`);
  } catch (error) {
    // The last line a parent process reads to learn why this agent did not start.
    console.error((error as Error).message);
    process.exit(1);
  }
}

const agent = serveAgent({
  name,
  description:
    'A coding agent built on Pi. It works in a workspace folder with file and shell tools: it writes and edits code, runs commands and tests, and reports what it did.',
  port: Number(process.env.PORT ?? 0),
  async match(takes, tasks, signal, model) {
    const verdicts = await matchTasks({ name, cwd: workspace, model: modelFor(model), takes, tasks, signal });
    const fits = verdicts.filter((verdict) => verdict.fits).length;
    log(`match: ${fits} of ${tasks.length} tasks fit`);
    return verdicts;
  },
  async run(job, run) {
    log(`run: ${job.task.split('\n')[0]}`);
    const servers = Object.keys(job.mcpServers ?? {});
    if (servers.length) log(`  MCP servers: ${servers.join(', ')}`);
    const model = modelFor(job.model);
    const result = await runPi({
      name,
      cwd: workspace,
      model,
      prompt: job.task,
      instructions: [standing, job.instructions].filter(Boolean).join('\n') || undefined,
      mcpServers: job.mcpServers,
      signal: run.signal,
      progress: run.progress,
      ask: run.ask,
      activity(kind, text, tool) {
        if (kind === 'tool') log(`  ${tool} ${text}`);
        run.activity(kind, text, tool);
      },
    });
    log(`  finished: ${result.toolCalls} tool calls, ${result.tokens} tokens, $${result.cost.toFixed(4)} (${result.model})`);
    if (run.signal.aborted) throw new Error('The run was cancelled.');
    if (!result.outcome) throw new Error('Pi ended without an outcome.');
    return result.outcome;
  },
});

// The line a parent process reads to learn where this agent is listening.
console.log(`AGENT_URL ${agent.url}`);
log(`${name} is listening on ${agent.url}, working in ${workspace}`);

const stop = () => {
  agent.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// Started by the board: do not outlive it.
if (process.env.AGENT_MANAGED) {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) stop();
  }, 2_000).unref();
}
