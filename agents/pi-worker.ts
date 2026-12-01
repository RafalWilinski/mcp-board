/**
 * A Pi worker that pulls its own work: it connects to the board as an MCP
 * client, waits for a ready task, claims it and does it.
 *
 * This is the other way round from `pi-agent.ts`, where Pi is an MCP server
 * and the board calls it. Use this one when the agent cannot be reached from
 * the board, or should decide for itself what to take.
 *
 *   bun agents/pi-worker.ts            # work tasks until stopped
 *   bun agents/pi-worker.ts --once     # work one task, then exit
 *
 * Environment:
 *   BOARD_URL       the board's MCP endpoint          http://127.0.0.1:3920/mcp
 *   PI_AGENT_NAME   this worker's name on the board   pi
 *   PI_CHANNEL      only take tasks from this channel (and those nested under it)
 *   PI_WORKSPACE    directory Pi works in             ./workspace
 *   PI_MODEL        provider/model-id                 Pi's own default
 *   PI_INSTRUCTIONS extra instructions for the agent, added to its prompt
 *
 * It refuses to start when Pi cannot run (an unknown PI_MODEL, or no login),
 * and it stops after three tasks have failed in a row: by then the fault is
 * taken to be the worker's, and failing the rest of the queue helps nobody.
 *
 * Pi runs shell commands without asking. Point it at a workspace you are happy
 * for it to change, and only at a board you trust: whoever can post a task can
 * tell this worker what to run.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { McpClient } from '../src/client.ts';
import { checkPi, runPi } from './pi-session.ts';

type Json = Record<string, any>;

const url = process.env.BOARD_URL ?? 'http://127.0.0.1:3920/mcp';
const agent = process.env.PI_AGENT_NAME || 'pi';
const channel = process.env.PI_CHANNEL || undefined;
const workspace = resolve(process.env.PI_WORKSPACE || 'workspace');
const once = process.argv.includes('--once');

const LEASE_SECONDS = 300;
const QUIET_BEFORE_AUTO_PROGRESS_MS = 45_000;
const OUTCOME_LIMIT = 6_000;

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

mkdirSync(workspace, { recursive: true });
const board = new McpClient(url, agent);
const shutdown = new AbortController();
let current: AbortController | undefined;
/** Tasks that went wrong here. The worker does not take them again, or it would retry them forever. */
const failed: string[] = [];
/** How many tasks in a row have failed, and why the last one did. */
let streak = 0;
let lastFailure = '';
const FAILURES_BEFORE_STOPPING = 3;

function describe(thread: Json, messages: Json[]): string {
  const labels = Object.entries(thread.labels ?? {}).map(([key, value]) => `${key}=${value}`);
  const said = messages.filter((m) => m.kind !== 'activity' && m.kind !== 'system');
  return [
    `Task ${thread.id} in #${thread.channel}: ${thread.title}`,
    labels.length > 0 ? `Labels: ${labels.join(', ')}` : '',
    thread.body ? `\n${thread.body}` : '',
    said.length > 0 ? '\nSaid on the thread so far:' : '',
    ...said.map((m) => `- ${m.author}${m.kind === 'post' ? '' : ` (${m.kind})`}: ${m.text}`),
  ]
    .filter(Boolean)
    .join('\n');
}

async function work(thread: Json): Promise<void> {
  const threadId: string = thread.id;
  const stop = new AbortController();
  current = stop;
  let lost: string | undefined;
  let lastProgress = Date.now();

  const progress = async (text: string, percent?: number) => {
    lastProgress = Date.now();
    await board.tool('task_progress', { threadId, text, percent, agent });
  };

  // Keep the lease alive while Pi works. If the board refuses, someone took the task back: stop.
  const renew = setInterval(async () => {
    try {
      await board.tool('task_renew', { threadId, leaseSeconds: LEASE_SECONDS, agent });
    } catch (error) {
      lost = (error as Error).message;
      stop.abort();
    }
  }, (LEASE_SECONDS * 1000) / 3);

  try {
    const { messages } = await board.tool('thread_read', { threadId });
    log(`working ${threadId} “${thread.title}”`);
    const result = await runPi({
      name: agent,
      cwd: workspace,
      model: process.env.PI_MODEL || undefined,
      prompt: describe(thread, messages),
      instructions: process.env.PI_INSTRUCTIONS,
      signal: stop.signal,
      progress,
      async ask(question) {
        // Start listening before asking, so an answer that arrives at once is not missed.
        const from = await board.cursor('board.activity');
        const { questionId } = await board.tool('task_ask', { threadId, question, agent });
        log(`  asked: ${question}`);
        for await (const event of board.events('task.answered', { threadId }, from, stop.signal)) {
          if (event.data.detail?.questionId !== questionId) continue;
          log(`  ${event.data.actor} answered: ${event.data.message?.text ?? ''}`);
          return String(event.data.message?.text ?? '');
        }
        return undefined;
      },
      activity(kind, text, tool) {
        if (kind !== 'tool') return;
        log(`  ${tool} ${clip(text, 90)}`);
        // If Pi has gone quiet on the board, say what it is doing on its behalf.
        if (Date.now() - lastProgress > QUIET_BEFORE_AUTO_PROGRESS_MS) void progress(`${tool}: ${clip(text, 90)}`).catch(() => undefined);
      },
    });
    log(`  finished: ${result.toolCalls} tool calls, ${result.tokens} tokens, $${result.cost.toFixed(4)} (${result.model})`);

    if (lost) {
      failed.push(threadId);
      log(`  the task was taken back: ${lost}`);
    } else if (shutdown.signal.aborted) {
      await board.tool('task_release', { threadId, reason: 'The worker was stopped.', agent });
    } else if (result.outcome) {
      await board.tool('task_complete', { threadId, message: clip(result.outcome, OUTCOME_LIMIT), agent });
      log(`  completed ${threadId}`);
      streak = 0;
    } else {
      failed.push(threadId);
      streak++;
      lastFailure = 'Pi ended without an outcome.';
      await board.tool('task_release', { threadId, reason: lastFailure, agent });
    }
  } catch (error) {
    failed.push(threadId);
    streak++;
    lastFailure = (error as Error).message;
    log(`  failed: ${(error as Error).message}`);
    if (!lost) await board.tool('task_release', { threadId, reason: clip(`Pi failed: ${(error as Error).message}`, 500), agent }).catch(() => undefined);
  } finally {
    clearInterval(renew);
    stop.abort();
    current = undefined;
  }
}

function stopWorker() {
  if (shutdown.signal.aborted) process.exit(1);
  log('stopping');
  shutdown.abort();
  // Stopping the session makes runPi return, and work() then releases the task before the loop exits.
  current?.abort();
}
process.on('SIGINT', stopWorker);
process.on('SIGTERM', stopWorker);

try {
  log(`model: ${await checkPi(process.env.PI_MODEL || undefined)}`);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
log(`${agent} is watching ${channel ? `#${channel}` : 'every channel'} on ${url}`);
log(`workspace ${workspace}`);

while (!shutdown.signal.aborted) {
  let claim: Json;
  try {
    // Answered with an MCP task: the call returns once a matching task is ready, however long that takes.
    claim = await board.tool('task_claim', { channel, exclude: failed.slice(-200), waitSeconds: 3_600, leaseSeconds: LEASE_SECONDS, agent }, shutdown.signal);
  } catch (error) {
    if (shutdown.signal.aborted) break;
    log(`could not reach the board: ${(error as Error).message}. Retrying in 5s.`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    continue;
  }
  if (!claim.claimed) continue;
  await work(claim.thread);
  if (streak >= FAILURES_BEFORE_STOPPING) {
    console.error(`Stopping: ${streak} tasks failed in a row, so the fault is probably this worker's and not theirs. The last one: ${lastFailure}`);
    process.exit(1);
  }
  if (once) break;
}
process.exit(0);
