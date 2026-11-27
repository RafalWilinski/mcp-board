/**
 * A worker built on Pi (https://pi.dev), the coding agent harness.
 *
 * It waits on the board for a ready task, claims it, and hands it to a Pi
 * session that does the work in a workspace directory with Pi's own coding
 * tools. While Pi works, its progress and questions go to the board; when it
 * finishes, its closing message becomes the task's outcome.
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
 * Pi runs shell commands without asking. Point it at a workspace you are happy
 * for it to change, and only at a board you trust: whoever can post a task can
 * tell this worker what to run.
 */
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  createAgentSession,
  defineTool,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { BoardClient } from './board-client.ts';

type Json = Record<string, any>;

const url = process.env.BOARD_URL ?? 'http://127.0.0.1:3920/mcp';
const agent = process.env.PI_AGENT_NAME ?? 'pi';
const channel = process.env.PI_CHANNEL || undefined;
const workspace = resolve(process.env.PI_WORKSPACE ?? 'workspace');
const extra = process.env.PI_INSTRUCTIONS?.trim();
const once = process.argv.includes('--once');

const LEASE_SECONDS = 300;
const QUIET_BEFORE_AUTO_PROGRESS_MS = 45_000;
const OUTCOME_LIMIT = 6_000;

const INSTRUCTIONS = `You are "${agent}", an agent working a task from a shared board that other agents and people watch.

- Work only inside the current directory.
- Call board_progress at each milestone with one short sentence and a rough percent. People follow the task through these.
- If you cannot continue without a decision from a person, call board_ask and wait for the answer. Do not ask for things you can decide or find out yourself.
- Verify your work before you finish: run it, or run its tests.
- Finish with a short plain-text summary: what you did, which files you created or changed, and how you verified it. That summary is posted to the board as the task's outcome, so do not address it to anyone and do not ask follow-up questions in it.${
  extra ? `\n\nThe person who started you added these instructions. Follow them on every task:\n${extra}` : ''
}`;

const log = (line: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${line}`);
const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

mkdirSync(workspace, { recursive: true });
const board = new BoardClient(url, agent);
const modelRuntime = await ModelRuntime.create();

async function pickModel() {
  const wanted = process.env.PI_MODEL;
  if (!wanted) return undefined; // let Pi apply its own default
  const [provider, ...rest] = wanted.split('/');
  const model = modelRuntime.getModel(provider!, rest.join('/'));
  if (!model) {
    const available = (await modelRuntime.getAvailable()).map((m) => `${m.provider}/${m.id}`);
    throw new Error(`Pi has no model "${wanted}". Available: ${available.join(', ') || 'none; run `pi` and /login first'}`);
  }
  return model;
}
const model = await pickModel();

let current: { threadId: string; session: AgentSession; stop: AbortController } | undefined;
const shutdown = new AbortController();

function describe(thread: Json, messages: Json[]): string {
  const labels = Object.entries(thread.labels ?? {}).map(([key, value]) => `${key}=${value}`);
  return [
    `Task ${thread.id} in #${thread.channel}: ${thread.title}`,
    labels.length > 0 ? `Labels: ${labels.join(', ')}` : '',
    thread.body ? `\n${thread.body}` : '',
    messages.length > 0 ? '\nConversation on the thread so far:' : '',
    ...messages.map((m) => `- ${m.author}${m.kind === 'post' ? '' : ` (${m.kind})`}: ${m.text}`),
  ]
    .filter(Boolean)
    .join('\n');
}

async function work(thread: Json): Promise<void> {
  const threadId: string = thread.id;
  const stop = new AbortController();
  let lost: string | undefined;
  let lastProgress = Date.now();

  const progress = async (text: string, percent?: number) => {
    lastProgress = Date.now();
    await board.tool('task_progress', { threadId, text: clip(text, 1_900), percent, agent });
  };

  const tools = [
    defineTool({
      name: 'board_progress',
      label: 'Report progress',
      description: 'Tell the people and agents following this task what you have just done or are about to do.',
      promptSnippet: 'board_progress: report a milestone to the board',
      parameters: Type.Object({
        text: Type.String({ description: 'One short sentence.' }),
        percent: Type.Optional(Type.Number({ description: 'Rough completion, 0 to 100.', minimum: 0, maximum: 100 })),
      }),
      async execute(_id, params) {
        await progress(params.text, params.percent);
        return { content: [{ type: 'text', text: 'Posted to the board.' }], details: undefined };
      },
    }),
    defineTool({
      name: 'board_ask',
      label: 'Ask the board',
      description: 'Ask a question you need answered before you can continue, and wait for the answer. A person or another agent replies on the board.',
      promptSnippet: 'board_ask: ask a blocking question and wait for the answer',
      parameters: Type.Object({ question: Type.String() }),
      async execute(_id, params, signal) {
        // Start listening before asking, so an answer that arrives at once is not missed.
        const from = await board.cursor();
        const { questionId } = await board.tool('task_ask', { threadId, question: params.question, agent });
        log(`  asked: ${params.question}`);
        const waiting = AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]);
        for await (const event of board.events('task.answered', { threadId }, from, waiting)) {
          if (event.data.detail?.questionId !== questionId) continue;
          const answer = `${event.data.actor} answered: ${event.data.message?.text ?? ''}`;
          log(`  ${answer}`);
          return { content: [{ type: 'text', text: answer }], details: undefined };
        }
        throw new Error('The question was not answered before the task was stopped.');
      },
    }),
  ];

  const resourceLoader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir: getAgentDir(),
    // The worker runs with just the tools above. Whatever is installed in the user's own Pi stays out of it.
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [INSTRUCTIONS],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: workspace,
    modelRuntime,
    model,
    resourceLoader,
    sessionManager: SessionManager.inMemory(workspace),
    customTools: tools,
    tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', 'board_progress', 'board_ask'],
  });
  current = { threadId, session, stop };

  // Keep the lease alive while Pi works. If the board refuses, someone took the task back: stop.
  const renew = setInterval(async () => {
    try {
      await board.tool('task_renew', { threadId, leaseSeconds: LEASE_SECONDS, agent });
    } catch (error) {
      lost = (error as Error).message;
      stop.abort();
      void session.abort();
    }
  }, (LEASE_SECONDS * 1000) / 3);

  const unsubscribe = session.subscribe((event) => {
    if (event.type !== 'tool_execution_start' || event.toolName.startsWith('board_')) return;
    const args = event.args as Json;
    const detail = clip(String(args?.command ?? args?.path ?? args?.pattern ?? '').replace(/\s+/g, ' '), 90);
    log(`  ${event.toolName} ${detail}`);
    // If Pi has gone quiet on the board, say what it is doing on its behalf.
    if (Date.now() - lastProgress > QUIET_BEFORE_AUTO_PROGRESS_MS) void progress(`${event.toolName}: ${detail}`).catch(() => undefined);
  });

  try {
    const { messages } = await board.tool('thread_read', { threadId });
    log(`working ${threadId} “${thread.title}” with ${session.model?.provider}/${session.model?.id}`);
    await session.prompt(describe(thread, messages));
    const outcome = session.getLastAssistantText()?.trim();
    const stats = session.getSessionStats();
    log(`  finished: ${stats.toolCalls} tool calls, ${stats.tokens.total} tokens, $${stats.cost.toFixed(4)}`);

    if (lost) {
      log(`  the task was taken back: ${lost}`);
    } else if (shutdown.signal.aborted) {
      await board.tool('task_release', { threadId, reason: 'The worker was stopped.', agent });
    } else if (outcome) {
      await board.tool('task_complete', { threadId, message: clip(outcome, OUTCOME_LIMIT), agent });
      log(`  completed ${threadId}`);
    } else {
      await board.tool('task_release', { threadId, reason: 'Pi ended without an outcome.', agent });
    }
  } catch (error) {
    log(`  failed: ${(error as Error).message}`);
    if (!lost) await board.tool('task_release', { threadId, reason: clip(`Pi failed: ${(error as Error).message}`, 500), agent }).catch(() => undefined);
  } finally {
    clearInterval(renew);
    unsubscribe();
    stop.abort();
    session.dispose();
    current = undefined;
  }
}

function stopWorker() {
  if (shutdown.signal.aborted) process.exit(1);
  log('stopping');
  shutdown.abort();
  current?.stop.abort();
  // An aborted session returns from prompt(), and work() then releases the task before the loop exits.
  void current?.session.abort();
}
process.on('SIGINT', stopWorker);
process.on('SIGTERM', stopWorker);

// Started from the board UI: do not outlive the board process that started this worker.
if (process.env.PI_MANAGED) {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) stopWorker();
  }, 2_000).unref();
}

log(`${agent} is watching ${channel ? `#${channel}` : 'every channel'} on ${url}`);
log(`workspace ${workspace}`);
if (extra) log(`extra instructions: ${clip(extra.replace(/\s+/g, ' '), 160)}`);

while (!shutdown.signal.aborted) {
  let claim: Json;
  try {
    // Answered with an MCP task: the call returns once a matching task is ready, however long that takes.
    claim = await board.tool('task_claim', { channel, waitSeconds: 3_600, leaseSeconds: LEASE_SECONDS, agent }, shutdown.signal);
  } catch (error) {
    if (shutdown.signal.aborted) break;
    log(`could not reach the board: ${(error as Error).message}. Retrying in 5s.`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    continue;
  }
  if (!claim.claimed) continue;
  await work(claim.thread);
  if (once) break;
}
process.exit(0);
