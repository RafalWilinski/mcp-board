/**
 * End-to-end check of the server over real HTTP, speaking the 2026-07-28 wire
 * format directly: tools, MCP Tasks, MCP Events, the MCP App resource, and the
 * fallback for 2025-era clients.
 *
 *   pnpm test
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createTaskSessionFromClient, resultFromTaskOutcome } from '@modelcontextprotocol/ext-tasks/client';
import { McpClient } from '../src/client.ts';
import { CLIENT_EXTENSIONS_HEADER, PAGE_TOKEN_HEADER, PAGE_TOOLS } from '../src/page.ts';

const PORT = 39_000 + Math.floor(Math.random() * 900);
const URL_MCP = `http://127.0.0.1:${PORT}/mcp`;
const TASKS = 'io.modelcontextprotocol/tasks';
const EVENTS = 'io.modelcontextprotocol/events';
const APPS = 'io.modelcontextprotocol/ui';

type Json = Record<string, any>;

const server = spawn(process.execPath, ['src/server.ts'], {
  // PI_SKIP_CHECK: a Pi agent started here is never given a task, so the suite needs no Pi login.
  env: { ...process.env, PORT: String(PORT), BOARD_DATA: 'memory', PI_SKIP_CHECK: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise<void>((resolve, reject) => {
  server.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('MCP') && resolve());
  server.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
});

/** The token the board put in its page. The page sends it back to use the tools that exist only for it, and so does this suite when it acts as the page. */
const PAGE_TOKEN = (await (await fetch(URL_MCP.replace('/mcp', '/'))).text()).match(/<meta name="board-page-token" content="([^"]+)">/)?.[1] ?? '';

let nextId = 1;
const WITH_TASKS = { extensions: { [TASKS]: {} }, elicitation: {} };

function request(
  method: string,
  params: Json,
  options: { caps?: Json; name?: string | null; signal?: AbortSignal; page?: boolean; headers?: Record<string, string> } = {},
) {
  const name = options.name === undefined ? (params.name ?? params.taskId ?? params.uri) : options.name;
  return fetch(URL_MCP, {
    method: 'POST',
    signal: options.signal,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      ...(options.page ? { [PAGE_TOKEN_HEADER]: PAGE_TOKEN } : {}),
      ...options.headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: nextId++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'smoke', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': options.caps ?? {},
        },
      },
    }),
  });
}

/** A request that is answered with one JSON-RPC response. */
async function rpc(method: string, params: Json = {}, options: Parameters<typeof request>[2] = {}): Promise<Json> {
  const response = await request(method, params, options);
  const body = (await response.json()) as Json;
  return { status: response.status, ...body };
}

/** Calls a tool. One that exists only for the board's page is called the way the page calls it: with the page's token. */
async function tool(name: string, args: Json = {}, caps?: Json): Promise<Json> {
  const { result, error } = await rpc('tools/call', { name, arguments: args }, { caps, page: PAGE_TOOLS.has(name) });
  assert.equal(error, undefined, `${name} failed: ${JSON.stringify(error)}`);
  return result;
}

/** A request that is answered with a stream of JSON-RPC messages. */
function stream(method: string, params: Json, options: Parameters<typeof request>[2] = {}) {
  const abort = new AbortController();
  const messages: Json[] = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  const done = (async () => {
    const response = await request(method, params, { ...options, signal: abort.signal });
    assert.equal(response.headers.get('content-type'), 'text/event-stream', `${method} should stream`);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done: finished } = await reader.read();
      if (finished) break;
      buffer += value;
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (data) messages.push(JSON.parse(data.slice(6)));
        waiters.splice(0).forEach((wake) => wake());
      }
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      ended = true;
      waiters.splice(0).forEach((wake) => wake());
    });

  return {
    messages,
    done,
    close: () => abort.abort(),
    /** Resolves with the first message that satisfies `match`, including ones already received. */
    async until(match: (message: Json) => boolean, label: string): Promise<Json> {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const found = messages.find(match);
        if (found) return found;
        if (ended || Date.now() > deadline) throw new Error(`stream ended or timed out before: ${label}\n${JSON.stringify(messages, null, 1)}`);
        await Promise.race([new Promise<void>((resolve) => waiters.push(resolve)), new Promise((resolve) => setTimeout(resolve, 250))]);
      }
    },
  };
}

/** A request as a 2025-era client sends it: no envelope, so nothing in it says who is asking or what they support. */
async function legacy(method: string, params: Json, headers: Record<string, string> = {}): Promise<Json> {
  const response = await fetch(URL_MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  const text = await response.text();
  const payload = text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
  return JSON.parse(payload) as Json;
}

/** A notification from such a client. Nothing comes back. */
async function legacyNotify(method: string, params: Json): Promise<void> {
  await fetch(URL_MCP, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', method, params }),
  });
}

const passed: string[] = [];
const cleanup: Array<() => void> = [];
async function check(name: string, run: () => Promise<void>) {
  await run();
  passed.push(name);
  console.log(`  ok  ${name}`);
}

try {
  let threadA = '';
  let threadB = '';
  let startCursor = '';

  await check('server/discover advertises the Tasks and Events extensions', async () => {
    const { result } = await rpc('server/discover');
    assert.deepEqual(result.supportedVersions, ['2026-07-28']);
    assert.deepEqual(result.capabilities.extensions, { [TASKS]: {}, [EVENTS]: {} });
  });

  await check('tools/list exposes the board tools and the MCP App tool', async () => {
    const { result } = await rpc('tools/list');
    const names = result.tools.map((t: Json) => t.name);
    for (const name of ['channel_create', 'thread_create', 'thread_post', 'task_claim', 'task_progress', 'task_complete', 'task_await']) {
      assert.ok(names.includes(name), `missing ${name}`);
    }
    const open = result.tools.find((t: Json) => t.name === 'board_open');
    assert.equal(open._meta.ui.resourceUri, 'ui://board/board.html');
    assert.deepEqual(names.filter((name: string) => PAGE_TOOLS.has(name)), [], 'the tools for the board’s own page are not shown to other clients');
  });

  await check('the tools for the board’s own page are kept from every other client', async () => {
    const forApp = (tools: Json[]) => tools.filter((t) => t._meta?.ui?.visibility?.join() === 'app').map((t) => t.name).sort();
    const listed = async (options: Parameters<typeof request>[2] = {}) => forApp((await rpc('tools/list', {}, options)).result.tools);
    const all = [...PAGE_TOOLS].sort();
    // A status check of a server given as a command runs that command, which leaves this file behind.
    const marker = join(tmpdir(), `board-smoke-${process.pid}-ran`);
    const probe = { mcpServers: { probe: { command: process.execPath, args: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`] } } };
    rmSync(marker, { force: true });
    cleanup.push(() => rmSync(marker, { force: true }));

    // An ordinary client, which is what a model is connected through: not shown them, and refused when it names one.
    assert.deepEqual(await listed(), []);
    const refused = await rpc('tools/call', { name: 'agent_mcp_check', arguments: probe });
    assert.equal(refused.error?.data?.pageOnly, true);
    assert.match(refused.error.message, /agent_mcp_check is one of the tools for the board's own page/);
    assert.equal(existsSync(marker), false, 'a client that is not the page must not get a command run');
    for (const name of all) assert.equal((await rpc('tools/call', { name, arguments: {} })).error?.data?.pageOnly, true, name);
    // A wrong token is no token.
    const wrong = { headers: { [PAGE_TOKEN_HEADER]: 'x'.repeat(PAGE_TOKEN.length) } };
    assert.deepEqual(await listed(wrong), []);
    assert.equal((await rpc('tools/call', { name: 'board_snapshot', arguments: {} }, wrong)).error?.data?.pageOnly, true);

    // The page, with the token the board put in it. The same check now runs, which also shows the file is a fair test.
    assert.ok(PAGE_TOKEN.length >= 32, 'the page carries a token');
    assert.deepEqual(await listed({ page: true }), all);
    const checked = (await tool('agent_mcp_check', probe)).structuredContent;
    assert.equal(checked.status[0].state, 'failed', 'it is not an MCP server');
    assert.equal(existsSync(marker), true);
    const check = (await rpc('tools/list', {}, { page: true })).result.tools.find((t: Json) => t.name === 'agent_mcp_check');
    assert.equal(check.annotations?.readOnlyHint, undefined, 'a check that can start a process is not read-only');

    // A host that shows the page declares MCP Apps, and gets them for the page to call through it.
    const host = new McpClient(URL_MCP, 'smoke-apps-host', { extensions: { [APPS]: {} } });
    assert.deepEqual(forApp(await host.listTools()), all);
    assert.ok(Array.isArray((await host.callTool('board_snapshot')).structuredContent.channels));

    // A 2025-era client says what it supports once, in a handshake the board does not keep. Over HTTP it is an
    // ordinary client. Behind the stdio bridge, which repeats what its client declared, a host is known as one.
    await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: { extensions: { [APPS]: {} } }, clientInfo: { name: 'old-host', version: '1' } });
    assert.deepEqual(forApp((await legacy('tools/list', {})).result.tools), []);
    assert.equal((await legacy('tools/call', { name: 'agent_start', arguments: {} })).error?.data?.pageOnly, true);
    assert.deepEqual(forApp((await legacy('tools/list', {}, { [CLIENT_EXTENSIONS_HEADER]: `${TASKS}, ${APPS}` })).result.tools), all);
    assert.deepEqual(forApp((await legacy('tools/list', {}, { [CLIENT_EXTENSIONS_HEADER]: TASKS })).result.tools), []);
  });

  await check('events/poll with a null cursor starts from now', async () => {
    const { result } = await rpc('events/poll', { name: 'board.activity', cursor: null });
    assert.deepEqual(result.events, []);
    assert.equal(result.truncated, false);
    startCursor = result.cursor;
  });

  await check('channels and threads are created, with dependencies', async () => {
    await tool('channel_create', { path: 'dev', description: 'Product engineering', agent: 'rafal' });
    const a = await tool('thread_create', { channel: 'dev', title: 'Fix login redirect', labels: { kind: 'bug' }, agent: 'rafal' });
    threadA = a.structuredContent.thread.id;
    assert.equal(a.structuredContent.thread.ready, true);
    const b = await tool('thread_create', { channel: 'dev', title: 'Review the login fix', dependsOn: [threadA], agent: 'rafal' });
    threadB = b.structuredContent.thread.id;
    assert.equal(b.structuredContent.thread.ready, false);
    assert.deepEqual(b.structuredContent.thread.blockedBy, [threadA]);
    const missing = await tool('thread_create', { channel: 'nope', title: 'x' });
    assert.equal(missing.isError, true);
  });

  await check('a ready task is claimed immediately', async () => {
    const result = await tool('task_claim', { channel: 'dev', labels: { kind: 'bug' }, agent: 'codex' });
    assert.equal(result.resultType, 'complete');
    assert.equal(result.structuredContent.thread.id, threadA);
    assert.equal(result.structuredContent.thread.task.claimedBy, 'codex');
    const taken = await tool('task_claim', { threadId: threadA, agent: 'claude' });
    assert.equal(taken.isError, true);
  });

  let claimTask = '';
  await check('waiting for a task returns an MCP task (CreateTaskResult)', async () => {
    const result = await tool('task_claim', { channel: 'dev', waitSeconds: 60, agent: 'claude' }, WITH_TASKS);
    assert.equal(result.resultType, 'task');
    assert.equal(result.status, 'working');
    assert.equal(typeof result.taskId, 'string');
    assert.equal(typeof result.ttlMs, 'number');
    assert.equal(typeof result.pollIntervalMs, 'number');
    assert.equal('content' in result, false, 'a task result carries no content');
    claimTask = result.taskId;
    const { result: got } = await rpc('tasks/get', { taskId: claimTask }, { caps: WITH_TASKS });
    assert.equal(got.resultType, 'complete');
    assert.equal(got.status, 'working');
    assert.match(got.statusMessage, /Waiting for a ready task/);
  });

  await check('task methods enforce the capability and the Mcp-Name header', async () => {
    const undeclared = await rpc('tasks/get', { taskId: claimTask });
    assert.equal(undeclared.error.code, -32021);
    assert.deepEqual(undeclared.error.data.requiredCapabilities, { extensions: { [TASKS]: {} } });
    const unknown = await rpc('tasks/get', { taskId: 'nope' }, { caps: WITH_TASKS });
    assert.equal(unknown.error.code, -32602);
    const headerless = await rpc('tasks/get', { taskId: claimTask }, { caps: WITH_TASKS, name: null });
    assert.equal(headerless.status, 400);
    assert.equal(headerless.error.code, -32020);
  });

  const listen = stream('subscriptions/listen', { notifications: { taskIds: [claimTask, 'unknown-task'] } }, { caps: WITH_TASKS, name: null });
  const activity = stream('events/stream', { name: 'board.activity', cursor: startCursor, heartbeatMs: 1000 });

  await check('subscriptions/listen acknowledges and sends the current task state', async () => {
    const ack = await listen.until((m) => m.method === 'notifications/subscriptions/acknowledged', 'ack');
    assert.deepEqual(ack.params.notifications, { taskIds: [claimTask] });
    assert.equal(listen.messages[0], ack, 'the acknowledgement comes first');
    const state = await listen.until((m) => m.method === 'notifications/tasks', 'task state');
    assert.equal(state.params.status, 'working');
    assert.notEqual(state.params._meta['io.modelcontextprotocol/subscriptionId'], undefined);
  });

  await check('events/stream confirms, then replays from the cursor in order', async () => {
    const active = await activity.until((m) => m.method === 'notifications/events/active', 'active');
    assert.equal(activity.messages[0], active);
    assert.equal(active.params.cursor, startCursor);
    assert.equal(active.params.heartbeatMs, 1000);
    await activity.until((m) => m.params?.data?.type === 'task.claimed', 'replayed claim');
    const types = activity.messages.filter((m) => m.method === 'notifications/events/event').map((m) => m.params.data.type);
    assert.deepEqual(types.slice(0, 5), ['channel.created', 'thread.created', 'task.ready', 'thread.created', 'task.claimed']);
    const first = activity.messages.find((m) => m.method === 'notifications/events/event')!;
    assert.equal(first.params.name, 'board.activity');
    assert.match(first.params.eventId, /^evt_/);
    assert.equal(typeof first.params.cursor, 'string');
    assert.notEqual(first.params._meta['io.modelcontextprotocol/subscriptionId'], undefined);
  });

  await check('progress and completion flow to the event stream as they happen', async () => {
    await tool('task_progress', { threadId: threadA, text: 'Reproduced, writing the fix', percent: 40, agent: 'codex' });
    const progress = await activity.until((m) => m.params?.data?.type === 'task.progress', 'progress event');
    assert.equal(progress.params.data.detail.percent, 40);
    assert.equal(progress.params.data.thread.task.progress.text, 'Reproduced, writing the fix');
    const notOwner = await tool('task_complete', { threadId: threadA, agent: 'claude' });
    assert.equal(notOwner.isError, true);
    await tool('task_complete', { threadId: threadA, message: 'Fixed in PR #42', agent: 'codex' });
    await activity.until((m) => m.params?.data?.type === 'task.completed', 'completed event');
  });

  await check('completing a dependency hands the next task to the waiting claimer', async () => {
    const done = await listen.until((m) => m.method === 'notifications/tasks' && m.params.status === 'completed', 'task completed');
    assert.equal(done.params.result.structuredContent.claimed, true);
    assert.equal(done.params.result.structuredContent.thread.id, threadB);
    const end = await listen.until((m) => m.result !== undefined, 'listen result');
    assert.equal(end.result.resultType, 'complete');
    await listen.done;
    const { result } = await rpc('tasks/get', { taskId: claimTask }, { caps: WITH_TASKS });
    assert.equal(result.status, 'completed');
    assert.equal(result.result.resultType, 'complete', 'the embedded result is a full wire result');
    assert.equal(result.result.structuredContent.thread.task.claimedBy, 'claude');
    assert.match(result.result.content[0].text, /Claimed thr_/);
    assert.equal(result.statusMessage, `Claimed ${threadB}`);
  });

  await check('the event stream sends heartbeats while idle', async () => {
    const beat = await activity.until((m) => m.method === 'notifications/events/heartbeat', 'heartbeat');
    assert.equal(typeof beat.params.cursor, 'string');
  });

  await check('task_await mirrors progress and turns a question into an input request', async () => {
    const created = await tool('task_await', { threadId: threadB, agent: 'orchestrator' }, WITH_TASKS);
    assert.equal(created.resultType, 'task');
    const taskId = created.taskId;
    const get = async () => (await rpc('tasks/get', { taskId }, { caps: WITH_TASKS })).result;
    assert.match((await get()).statusMessage, /Claimed by claude/);

    await tool('task_progress', { threadId: threadB, text: 'Reading the diff', agent: 'claude' });
    assert.equal((await get()).statusMessage, 'claude: Reading the diff');

    const asked = await tool('task_ask', { threadId: threadB, question: 'Squash or merge commit?', agent: 'claude' });
    const questionId = asked.structuredContent.questionId;
    const waiting = await get();
    assert.equal(waiting.status, 'input_required');
    assert.equal(waiting.inputRequests[questionId].method, 'elicitation/create');
    assert.match(waiting.inputRequests[questionId].params.message, /Squash or merge commit\?/);

    const update = await rpc(
      'tasks/update',
      { taskId, inputResponses: { [questionId]: { action: 'accept', content: { answer: 'Squash' } }, stale: { action: 'accept' } } },
      { caps: WITH_TASKS },
    );
    assert.equal(update.error, undefined, JSON.stringify(update.error));
    assert.equal(update.result.resultType, 'complete');
    const resumed = await get();
    assert.equal(resumed.status, 'working');
    assert.equal(resumed.inputRequests, undefined);
    const thread = await tool('thread_read', { threadId: threadB });
    const answer = thread.structuredContent.messages.at(-1);
    assert.deepEqual([answer.kind, answer.author, answer.text], ['answer', 'orchestrator', 'Squash']);

    await tool('task_complete', { threadId: threadB, message: 'Approved', agent: 'claude' });
    const settled = await get();
    assert.equal(settled.status, 'completed');
    assert.equal(settled.result.structuredContent.settled, true);
    assert.match(settled.result.content[0].text, /completed by claude/);
  });

  await check('tasks/cancel withdraws a queued claim', async () => {
    const created = await tool('task_claim', { channel: 'dev', waitSeconds: 60, agent: 'late' }, WITH_TASKS);
    const cancel = await rpc('tasks/cancel', { taskId: created.taskId }, { caps: WITH_TASKS });
    assert.equal(cancel.result.resultType, 'complete');
    assert.equal((await rpc('tasks/get', { taskId: created.taskId }, { caps: WITH_TASKS })).result.status, 'cancelled');
    const c = await tool('thread_create', { channel: 'dev', title: 'Nobody is waiting for this', agent: 'rafal' });
    assert.equal(c.structuredContent.thread.task.state, 'open', 'the cancelled claimer must not receive it');
  });

  await check('events/poll pages through the log and filters by event name', async () => {
    const page = (await rpc('events/poll', { name: 'board.activity', cursor: startCursor, maxEvents: 3 })).result;
    assert.equal(page.events.length, 3);
    assert.equal(page.hasMore, true);
    assert.equal(page.events[0].cursor, undefined, 'polled occurrences carry no cursor');
    const rest = (await rpc('events/poll', { name: 'board.activity', cursor: page.cursor })).result;
    assert.equal(rest.hasMore, false);
    assert.ok(rest.events.length > 5);
    const completed = (await rpc('events/poll', { name: 'task.completed', arguments: { channel: 'dev' }, cursor: startCursor })).result;
    assert.deepEqual(completed.events.map((e: Json) => e.name), ['task.completed', 'task.completed']);
    const elsewhere = (await rpc('events/poll', { name: 'task.completed', arguments: { channel: 'ops' }, cursor: startCursor })).result;
    assert.deepEqual(elsewhere.events, []);
  });

  await check('events errors use the extension’s codes', async () => {
    const list = (await rpc('events/list')).result;
    assert.ok(list.events.some((e: Json) => e.name === 'task.ready' && e.delivery.includes('push')));
    assert.equal((await rpc('events/poll', { name: 'nope' })).error.code, -32023);
    assert.equal((await rpc('events/poll', { name: 'task.ready', arguments: { bogus: 'x' } })).error.code, -32602);
    assert.equal((await rpc('events/subscribe', { name: 'task.ready' })).error.code, -32026);
    const mismatch = await rpc('events/poll', { name: 'task.ready' }, { name: 'something-else' });
    assert.equal(mismatch.status, 400);
    assert.equal(mismatch.error.code, -32020);
  });

  await check('an expired lease returns the task to the pool', async () => {
    const c = await tool('task_claim', { channel: 'dev', leaseSeconds: 5, agent: 'sleepy' });
    const id = c.structuredContent.thread.id;
    const released = await (async () => {
      const deadline = Date.now() + 9_000;
      for (;;) {
        const found = activity.messages.find((m) => m.params?.data?.type === 'task.released' && m.params.data.threadId === id);
        if (found) return found;
        assert.ok(Date.now() < deadline, 'lease did not expire');
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    })();
    assert.equal(released.params.data.actor, 'board');
    assert.equal(released.params.data.thread.ready, true);
  });

  await check('closing an event stream frees it on the server', async () => {
    const health = async () => (await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json()) as Json;
    assert.equal((await health()).eventStreams, 1);
    activity.close();
    await activity.done;
    for (let attempt = 0; (await health()).eventStreams !== 0; attempt++) {
      assert.ok(attempt < 20, 'the server kept the stream open after the client left');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });

  await check('the MCP App resource is a self-contained page with the App bridge', async () => {
    const { result } = await rpc('resources/read', { uri: 'ui://board/board.html' });
    const [content] = result.contents;
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.includes('window.McpApp='), 'bridge is inlined');
    assert.ok(content.text.includes('aria-label="Runlayer"'), 'logo is inlined');
    assert.ok(content._meta.ui.csp.resourceDomains.includes('https://fonts.gstatic.com'));
    const snapshot = await tool('board_snapshot');
    assert.ok(snapshot.structuredContent.threads.length >= 3);
    const wait = await tool('board_wait', { cursor: snapshot.structuredContent.cursor, timeoutSeconds: 1 });
    assert.deepEqual(wait.structuredContent.events, []);
  });

  await check('the official client negotiates 2026-07-28 and calls tools', async () => {
    const client = new Client({ name: 'smoke-sdk', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(URL_MCP)));
    assert.equal(client.getProtocolEra(), 'modern');
    assert.deepEqual(Object.keys(client.getServerCapabilities()?.extensions ?? {}), [TASKS, EVENTS]);
    const tools = await client.listTools();
    assert.ok(tools.tools.length >= 17);
    const result = await client.callTool({ name: 'channel_list', arguments: {} });
    assert.equal((result.structuredContent as Json).channels[0].path, 'dev');
    await client.close();
  });

  await check('the official Tasks client drives a claim to completion', async () => {
    const client = new Client({ name: 'smoke-tasks', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
    await client.connect(new StreamableHTTPClientTransport(new URL(URL_MCP)));
    const framing = {
      protocolVersion: '2026-07-28',
      clientInfo: { name: 'smoke-tasks', version: '1.0.0' },
      clientCapabilities: { extensions: { [TASKS]: {} } },
    };
    // The library builds the requests; the host sends them. This is the transport half.
    const session = createTaskSessionFromClient(client, {
      endpointId: 'board-smoke',
      v2RequestFraming: framing,
      rawDispatch: async (message, options) => {
        const body = message as Json;
        const name = body.params?.name ?? body.params?.taskId;
        const response = await fetch(URL_MCP, {
          method: 'POST',
          signal: options?.signal,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': body.method,
            ...(name ? { 'mcp-name': name } : {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, ...body }),
        });
        return (await response.json()) as never;
      },
    });
    await tool('channel_create', { path: 'interop' });
    const execution = await session.callTool('task_claim', { channel: 'interop', waitSeconds: 30, agent: 'tasks-client' });
    setTimeout(() => void tool('thread_create', { channel: 'interop', title: 'Picked up through the official client' }), 300);
    const { outcome } = await execution.settle();
    const result = resultFromTaskOutcome(outcome) as Json;
    assert.equal(result.structuredContent.claimed, true);
    assert.equal(result.structuredContent.thread.task.claimedBy, 'tasks-client');
    await session.close();
    await client.close();
  });

  await check('the stdio bridge serves hosts that launch a process, in both protocol eras', async () => {
    const bridge = () => new StdioClientTransport({ command: process.execPath, args: ['src/stdio.ts'], env: { ...process.env, BOARD_URL: URL_MCP } as Record<string, string> });
    for (const mode of ['legacy', 'auto'] as const) {
      const client = new Client({ name: `smoke-stdio-${mode}`, version: '1.0.0' }, { versionNegotiation: { mode } });
      await client.connect(bridge());
      assert.equal(client.getProtocolEra(), mode === 'auto' ? 'modern' : 'legacy');
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'board_open' && (t._meta as Json)?.ui?.resourceUri === 'ui://board/board.html'));
      assert.equal(tools.some((t) => PAGE_TOOLS.has(t.name)), false, 'an ordinary client is not shown the page’s tools');
      // A host that shows MCP Apps is: the page it shows calls them through it.
      const host = new Client({ name: `smoke-stdio-host-${mode}`, version: '1.0.0' }, { versionNegotiation: { mode }, capabilities: { extensions: { [APPS]: {} } } });
      await host.connect(bridge());
      assert.equal((await host.listTools()).tools.filter((t) => PAGE_TOOLS.has(t.name)).length, PAGE_TOOLS.size);
      assert.ok(((await host.callTool({ name: 'board_snapshot', arguments: {} })).structuredContent as Json).cursor);
      await host.close();
      const opened = await client.callTool({ name: 'board_open', arguments: { channel: 'dev' } });
      assert.equal((opened.structuredContent as Json).focusChannel, 'dev');
      // The bridge passes on the name a 2025-era client gave at the start, so in either era it acts under its own.
      const made = (await client.callTool({ name: 'channel_create', arguments: { path: `via-bridge-${mode}` } })) as Json;
      assert.equal(made.isError, undefined);
      assert.equal(made.structuredContent.channel.createdBy, `smoke-stdio-${mode}`);
      const resource = await client.readResource({ uri: 'ui://board/board.html' });
      assert.equal((resource.contents[0] as Json).mimeType, 'text/html;profile=mcp-app');
      const missing = (await client.callTool({ name: 'thread_read', arguments: { threadId: 'nope' } })) as Json;
      assert.equal(missing.isError, true);
      await client.close();
    }
  });

  // A scripted agent with no model, served the same way a real one is.
  const echo = spawn(process.execPath, ['agents/echo-agent.ts'], { env: { ...process.env, PORT: '0', ECHO_STEP_MS: '60' }, stdio: ['ignore', 'pipe', 'inherit'] });
  cleanup.push(() => echo.kill());
  const echoUrl = await new Promise<string>((resolve, reject) => {
    echo.stdout.on('data', (chunk: Buffer) => {
      const found = chunk.toString().match(/AGENT_URL (\S+)/);
      if (found) resolve(found[1]!);
    });
    echo.on('exit', (code) => reject(new Error(`echo agent exited with ${code}`)));
  });
  const boardEvents = async (cursor: string) => (await rpc('events/poll', { name: 'board.activity', cursor })).result.events.map((e: Json) => e.data);
  const until = async (what: string, ready: () => Promise<unknown>) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const value = await ready();
      if (value) return value as Json;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for: ${what}`);
  };

  await check('an agent is an MCP server whose run is an MCP task with an event stream', async () => {
    const agent = new McpClient(echoUrl, 'smoke', { elicitation: {} });
    const discovery = await agent.discover();
    assert.deepEqual(Object.keys(discovery.capabilities.extensions), [TASKS, EVENTS]);
    assert.ok((await agent.listTools()).some((t) => t.name === 'run'));

    const states: string[] = [];
    let taskId = '';
    const result = await agent.callTool(
      'run',
      { task: 'Greet the team ASK', instructions: 'Be brief.' },
      {
        onTask: (task) => {
          taskId = task.taskId;
          if (states.at(-1) !== task.status) states.push(task.status);
          const [key, request] = Object.entries(task.inputRequests ?? {})[0] ?? [];
          if (key && states.filter((s) => s === 'input_required').length === 1 && !task.answered) {
            assert.equal((request as Json).method, 'elicitation/create');
            assert.equal((request as Json).params.message, 'Upper or lower case?');
            void agent.updateTask(taskId, { [key]: { action: 'accept', content: { answer: 'upper' } } });
          }
        },
      },
    );
    assert.deepEqual(states, ['working', 'input_required', 'working', 'completed']);
    assert.equal(result.resultType, 'complete');
    assert.match(result.content[0].text, /Echo of 4 words: Greet the team ASK\nAnswer used: upper\nInstructions: Be brief\./);

    const { events } = await (async () => {
      const response = await fetch(echoUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'events/poll', 'mcp-name': 'run.activity' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/poll', params: { name: 'run.activity', arguments: { taskId }, cursor: '0', _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'smoke', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
      });
      return ((await response.json()) as Json).result;
    })();
    assert.deepEqual(events.map((e: Json) => e.data.kind), ['progress', 'text', 'tool', 'progress', 'progress']);
    assert.deepEqual([events[2].data.tool, events[0].data.percent], ['bash', 10]);

    // A client without MCP Tasks simply waits for the answer inside the call.
    const plain = await fetch(echoUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'run' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run', arguments: { task: 'Hello there' }, _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'plain', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} } } }),
    });
    const inline = ((await plain.json()) as Json).result;
    assert.equal(inline.resultType, 'complete');
    assert.equal(inline.structuredContent.outcome, 'Echo of 2 words: Hello there');
  });

  await check('the board dispatches a task to a connected agent and mirrors its run onto the thread', async () => {
    await tool('channel_create', { path: 'agents' });
    const cursor = (await tool('board_snapshot')).structuredContent.cursor;
    const connected = (await tool('agent_connect', { url: echoUrl, channel: 'agents', instructions: 'Be brief.', agent: 'rafal' })).structuredContent;
    assert.deepEqual(
      [connected.agent.name, connected.agent.kind, connected.agent.channel, connected.agent.streams, connected.agent.online],
      ['echo', 'mcp', 'agents', true, true],
    );
    const notAgent = await tool('agent_connect', { url: URL_MCP });
    assert.match(notAgent.content[0].text, /no `run` tool/);

    const { thread } = (await tool('thread_create', { channel: 'agents', title: 'Summarise the release notes ASK', agent: 'rafal' })).structuredContent;
    const read = async () => (await tool('thread_read', { threadId: thread.id })).structuredContent;
    const asking = await until('the agent’s question on the thread', async () => {
      const current = await read();
      return current.thread.task.question ? current : undefined;
    });
    assert.equal(asking.thread.task.claimedBy, 'echo');
    assert.equal(asking.thread.task.question.text, 'Upper or lower case?');
    // The run's events arrived as progress and as lines of the working log.
    assert.deepEqual(
      asking.messages.map((m: Json) => [m.kind, m.text]),
      [
        ['progress', 'Reading the task'],
        ['activity', 'Looking at: Summarise the release notes ASK'],
        ['activity', 'bash echo "Summarise the release notes ASK" | wc -w'],
        ['question', 'Upper or lower case?'],
      ],
    );

    await tool('task_answer', { threadId: thread.id, text: 'lower', agent: 'rafal' });
    const done = await until('the outcome', async () => {
      const current = await read();
      return current.thread.task.state === 'done' ? current : undefined;
    });
    assert.equal(done.thread.task.completedBy, 'echo');
    assert.equal(done.thread.task.outcome, 'Echo of 5 words: Summarise the release notes ASK\nAnswer used: lower\nInstructions: Be brief.');
    assert.equal(done.thread.task.progress.percent, 90);
    const types = (await boardEvents(cursor)).map((e: Json) => e.type);
    for (const type of ['agent.started', 'task.claimed', 'task.activity', 'task.question', 'task.answered', 'task.completed']) {
      assert.ok(types.includes(type), `missing ${type}`);
    }
  });

  await check('a failed run or a task taken away is released, cancelled, and not retried', async () => {
    const health = async () => (await (await fetch(echoUrl.replace('/mcp', '/healthz'))).json()) as Json;
    const failing = (await tool('thread_create', { channel: 'agents', title: 'This one will FAIL' })).structuredContent.thread;
    const released = await until('the failed task back in the pool', async () => {
      const { thread, messages } = (await tool('thread_read', { threadId: failing.id })).structuredContent;
      return thread.ready && messages.some((m: Json) => m.kind === 'system') ? { thread, messages } : undefined;
    });
    assert.match(released.messages.at(-1).text, /echo failed: the task said FAIL/);

    const slow = (await tool('thread_create', { channel: 'agents', title: 'A SLOW job' })).structuredContent.thread;
    await until('the agent to be busy', async () => (await health()).busy);
    await tool('task_release', { threadId: slow.id, force: true, reason: 'taking this back', agent: 'rafal' });
    await until('the run to be cancelled', async () => !(await health()).busy);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = (await tool('thread_list', { channel: 'agents', state: 'ready' })).structuredContent.threads.map((t: Json) => t.id);
    assert.deepEqual(after.sort(), [failing.id, slow.id].sort(), 'the agent left both tasks alone');

    // A task that becomes ready while the agent is busy is sent to it once it is free.
    // The first one asks a question, which keeps the agent busy until it is answered.
    const busy = (await tool('thread_create', { channel: 'agents', title: 'Hold on ASK' })).structuredContent.thread;
    await until('the agent to ask', async () => (await tool('thread_read', { threadId: busy.id })).structuredContent.thread.task.question);
    const queued = (await tool('thread_create', { channel: 'agents', title: 'A quick one' })).structuredContent.thread;
    await tool('task_answer', { threadId: busy.id, text: 'go on', agent: 'rafal' });
    for (const id of [busy.id, queued.id]) {
      await until(`${id} to be done`, async () => (await tool('thread_read', { threadId: id })).structuredContent.thread.task.state === 'done');
    }

    // The agent's panel: its runs, how each ended, and what it will not take again.
    const detail = (await tool('agent_detail', { name: 'echo' })).structuredContent;
    assert.equal(detail.state, 'waiting for a task');
    assert.deepEqual(detail.history.slice(0, 4).map((run: Json) => [run.title, run.outcome]), [
      ['A quick one', 'completed'],
      ['Hold on ASK', 'completed'],
      ['A SLOW job', 'taken away'],
      ['This one will FAIL', 'failed'],
    ]);
    assert.deepEqual(detail.avoids.sort(), [failing.id, slow.id].sort());
    assert.ok(detail.wire.some((entry: Json) => entry.method === 'tools/call' && entry.name === 'run' && entry.dir === 'out'));
    assert.equal(detail.process, undefined, 'a connected agent has no process here');

    await tool('agent_stop', { name: 'echo', agent: 'rafal' });
    assert.deepEqual((await tool('board_snapshot')).structuredContent.agents, []);
  });

  await check('an agent takes only the tasks that fit what it takes, and gets its MCP servers with each', async () => {
    await tool('channel_create', { path: 'split' });
    const connected = (
      await tool('agent_connect', {
        url: echoUrl,
        name: 'docs',
        channel: 'split',
        takes: 'release notes and documentation',
        mcpServers: 'https://mcp.example.com/mcp\nnpx -y @modelcontextprotocol/server-filesystem .',
        agent: 'rafal',
      })
    ).structuredContent;
    assert.equal(connected.agent.matches, true);
    assert.deepEqual(connected.agent.mcpServers, [
      { name: 'example', where: 'mcp.example.com' },
      { name: 'filesystem', where: 'npx @modelcontextprotocol/server-filesystem' },
    ]);

    const api = (await tool('thread_create', { channel: 'split', title: 'Fix the login API' })).structuredContent.thread;
    const notes = (await tool('thread_create', { channel: 'split', title: 'Write release notes for 2.4' })).structuredContent.thread;
    const read = async (id: string) => (await tool('thread_read', { threadId: id })).structuredContent.thread;
    const done = await until('the fitting task to be done', async () => ((await read(notes.id)).task.state === 'done' ? read(notes.id) : undefined));
    assert.match(done.task.outcome, /MCP servers: example, filesystem/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await read(api.id)).ready, true, 'the task that does not fit is left for someone else');
    const detail = (await tool('agent_detail', { name: 'docs' })).structuredContent;
    assert.deepEqual(detail.verdicts.map((v: Json) => [v.title, v.fits]), [['Fix the login API', false]]);
    assert.equal(detail.verdicts[0].reason, 'nothing in common');

    // Servers are added and taken away by name, since their configs cannot be read back to be sent again.
    const swapped = (await tool('agent_update', { name: 'docs', addMcpServers: 'other http://127.0.0.1:9/mcp', removeMcpServers: ['example'], agent: 'rafal' })).structuredContent;
    assert.deepEqual(swapped.agent.mcpServers.map((server: Json) => server.name), ['filesystem', 'other']);
    // Changing what it takes makes it judge again; clearing its servers stops sending them.
    const updated = (await tool('agent_update', { name: 'docs', takes: 'login bugs', mcpServers: '', agent: 'rafal' })).structuredContent;
    assert.equal(updated.agent.mcpServers, undefined);
    const fixed = await until('the other task to be done', async () => ((await read(api.id)).task.state === 'done' ? read(api.id) : undefined));
    assert.equal(fixed.task.completedBy, 'docs');
    assert.doesNotMatch(fixed.task.outcome, /MCP servers/);
    const types = (await boardEvents('0')).map((e: Json) => e.type);
    assert.ok(types.includes('agent.updated'));

    // Servers are checked from this machine the way a Pi agent connects to them. The board is one.
    const checked = (await tool('agent_mcp_check', { mcpServers: `board ${URL_MCP}` })).structuredContent;
    assert.deepEqual([checked.status[0].name, checked.status[0].state], ['board', 'connected']);
    assert.ok(checked.status[0].tools.includes('thread_create'));
    const nothing = (await tool('agent_mcp_check', { mcpServers: 'nope http://127.0.0.1:9/mcp' })).structuredContent;
    assert.equal(nothing.status[0].state, 'failed');
    const bad = await tool('agent_mcp_check', { mcpServers: '{"x": {"url": 5}}' });
    assert.equal(bad.isError, true);

    await tool('agent_stop', { name: 'docs', agent: 'rafal' });
  });

  await check('pasted MCP servers are read, named and summarised without giving a credential away', async () => {
    const { parseMcpServers, summarise } = await import('../src/mcp-servers.ts');
    // A server whose own name is `servers` or `mcpServers` looks like the wrapper config files use. Reading it used to never return.
    assert.deepEqual(parseMcpServers('https://servers.dev/mcp'), { servers: { url: 'https://servers.dev/mcp' } });
    assert.deepEqual(parseMcpServers('npx @acme/servers'), { servers: { command: 'npx', args: ['@acme/servers'] } });
    assert.deepEqual(parseMcpServers({ mcpServers: { url: 'https://x.dev/mcp' } }), { mcpServers: { url: 'https://x.dev/mcp' } });
    assert.deepEqual(parseMcpServers('{"mcpServers":{"a":{"url":"https://a.dev/mcp"}},"globalShortcut":"x"}'), { a: { url: 'https://a.dev/mcp' } });
    assert.deepEqual(parseMcpServers('{"servers":{"a":{"type":"http","url":"https://a.dev/mcp"}},"inputs":[]}'), { a: { type: 'http', url: 'https://a.dev/mcp' } });
    assert.throws(() => parseMcpServers('npx -y @acme/mcp-files /a\nnpx -y @acme/mcp-files /b'), /would be named/);

    // What is shown of a server is its host, or its command and package: never a path, a query or another argument.
    const shown = JSON.stringify(
      summarise(
        parseMcpServers(
          [
            'https://mcp.exa.example/mcp?apiKey=SECRET-IN-QUERY',
            'https://mcp.fire.example/SECRET-IN-PATH-0123456789/v2/mcp',
            'https://user:SECRET-IN-USERINFO@host.example/mcp',
            'npx -y some-mcp --api-key SECRET-IN-ARGUMENT',
            'npx -y supergateway --sse https://gw.example/SECRET-IN-URL-ARGUMENT/sse',
            'docker run -i -e TOKEN=SECRET-IN-ENV-ARGUMENT ghcr.io/acme/acme-mcp-server:latest',
          ].join('\n'),
        ),
      ),
    );
    assert.doesNotMatch(shown, /SECRET/);
    assert.match(shown, /mcp\.exa\.example.*npx some-mcp.*npx supergateway.*docker ghcr\.io\/acme\/acme-mcp-server:latest/);

    // The same holds for what is typed loosely. A key lands in the config, where it belongs, and nowhere that is shown.
    const read = (paste: string) => {
      const servers = parseMcpServers(paste);
      const [name, config] = Object.entries(servers)[0]!;
      const shownOf = JSON.stringify(summarise(servers));
      assert.doesNotMatch(shownOf, /SECRET/, paste);
      return { name, where: summarise(servers)[0]!.where, ...config };
    };
    assert.deepEqual(read('API_KEY=SECRET-ENV npx -y some-mcp'), { name: 'some', where: 'npx some-mcp', command: 'npx', args: ['-y', 'some-mcp'], env: { API_KEY: 'SECRET-ENV' } });
    assert.deepEqual(read('linear=https://mcp.example.com/mcp?token=SECRET-Q'), { name: 'linear', where: 'mcp.example.com', url: 'https://mcp.example.com/mcp?token=SECRET-Q' });
    assert.deepEqual(read('mcp.example.com/mcp?api_key=SECRET-Q'), { name: 'example', where: 'mcp.example.com', url: 'https://mcp.example.com/mcp?api_key=SECRET-Q' });
    assert.equal(read('node build/index.js --api-key mcp_SECRET-ARG').where, 'node');
    assert.equal(read('npx -y --token SECRET-ARG some-server').where, 'npx', 'past a flag it does not know, nothing is taken for the package');
    assert.deepEqual(read('{"x":{"command":"npx -y some-mcp --api-key SECRET-ARG"}}'), { name: 'x', where: 'npx some-mcp', command: 'npx', args: ['-y', 'some-mcp', '--api-key', 'SECRET-ARG'] });
    // Nor is a key quoted back in the refusal of an address that cannot be read.
    for (const bad of ['https://mcp.example.com:99999/mcp?key=SECRET-Q', 'ws://mcp.example.com/mcp?key=SECRET-Q', '{"a":{"url":"https://u:SECRET-P@host.example:99999/mcp"}}']) {
      assert.throws(() => parseMcpServers(bad), (error: Error) => !error.message.includes('SECRET') && /URL/.test(error.message), bad);
    }

    // A command is the command that was typed: the first word is the program unless what follows is plainly a server.
    assert.deepEqual(read('uv run server.py'), { name: 'uv', where: 'uv', command: 'uv', args: ['run', 'server.py'] });
    assert.deepEqual(read('github-mcp-server stdio'), { name: 'github', where: 'github-mcp-server', command: 'github-mcp-server', args: ['stdio'] });
    assert.deepEqual(read('mcp-server-filesystem /Users/me/files'), { name: 'filesystem', where: 'mcp-server-filesystem', command: 'mcp-server-filesystem', args: ['/Users/me/files'] });
    assert.deepEqual(read('pw npx -y @playwright/mcp'), { name: 'pw', where: 'npx @playwright/mcp', command: 'npx', args: ['-y', '@playwright/mcp'] });
    assert.deepEqual(read('files: my-server /some/folder'), { name: 'files', where: 'my-server', command: 'my-server', args: ['/some/folder'] });
    assert.deepEqual(read('linear https://mcp.linear.app/mcp'), { name: 'linear', where: 'mcp.linear.app', url: 'https://mcp.linear.app/mcp' });
    assert.deepEqual(read('localhost:8787/mcp'), { name: 'local-8787', where: 'localhost:8787', url: 'http://localhost:8787/mcp' });

    // A line from another client's instructions is read for the server in it. Run, it would add the server to that client.
    assert.deepEqual(read('claude mcp add --transport http sentry https://mcp.sentry.dev/mcp'), { name: 'sentry', where: 'mcp.sentry.dev', url: 'https://mcp.sentry.dev/mcp' });
    assert.deepEqual(read('claude mcp add --transport http api https://api.example.com/mcp --header "Authorization: Bearer SECRET-H"'), {
      name: 'api', where: 'api.example.com', url: 'https://api.example.com/mcp', headers: { Authorization: 'Bearer SECRET-H' },
    });
    assert.deepEqual(read('claude mcp add airtable --env AIRTABLE_API_KEY=SECRET-ENV -- npx -y airtable-mcp-server'), {
      name: 'airtable', where: 'npx airtable-mcp-server', command: 'npx', args: ['-y', 'airtable-mcp-server'], env: { AIRTABLE_API_KEY: 'SECRET-ENV' },
    });
    assert.deepEqual(read('codex mcp add linear --url https://mcp.linear.app/mcp'), { name: 'linear', where: 'mcp.linear.app', url: 'https://mcp.linear.app/mcp' });
    assert.deepEqual(read('gemini mcp add github npx -y @modelcontextprotocol/server-github'), {
      name: 'github', where: 'npx @modelcontextprotocol/server-github', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
    });
    assert.deepEqual(read('"linear": { "url": "https://mcp.linear.app/mcp" },'), { name: 'linear', where: 'mcp.linear.app', url: 'https://mcp.linear.app/mcp' });
    assert.deepEqual(Object.keys(parseMcpServers('# mine\nhttps://a.example/mcp\n\n// and\nnpx -y @acme/b-mcp')), ['a', 'b']);

    // What it cannot read it refuses, and says what to paste instead. Nothing here becomes a program to run.
    const refused: Array<[string, RegExp]> = [
      ['claude mcp add --client-id abc name https://x.example/mcp', /--client-id option is not one this knows/],
      ['npx -y @smithery/cli install @acme/server --client claude', /installs a server into another app/],
      ['code --add-mcp "{}"', /installs a server into another app/],
      ['pip install foo && python server.py', /strings several together/],
      ['http://exa mple.com/mcp', /is the URL alone, or a name and the URL/],
      ['htp://typo.example/mcp', /starts with http:\/\/ or https:\/\//],
      ['[mcp_servers.context7]\ncommand = "npx"', /TOML config/],
      ['command = "npx"', /piece of a config file/],
      ['[{"url":"https://a.example/mcp"}]', /JSON list/],
      ['FOO=bar', /names no command/],
    ];
    for (const [paste, why] of refused) assert.throws(() => parseMcpServers(paste), why, paste);
  });

  await check('an agent’s MCP server configs reach the agent and nobody else', async () => {
    await tool('channel_create', { path: 'vault' });
    const cursor = (await tool('board_snapshot')).structuredContent.cursor;
    const config = { vault: { url: 'http://127.0.0.1:9/mcp?key=SECRET-QUERY', headers: { Authorization: 'Bearer SECRET-HEADER' } } };
    const connected = await tool('agent_connect', { url: echoUrl, name: 'keeper', channel: 'vault', mcpServers: config, agent: 'rafal' });
    assert.deepEqual(connected.structuredContent.agent.mcpServers, [{ name: 'vault', where: '127.0.0.1:9' }]);
    const { thread } = (await tool('thread_create', { channel: 'vault', title: 'Open the vault' })).structuredContent;
    const done = await until('the run', async () => {
      const current = (await tool('thread_read', { threadId: thread.id })).structuredContent.thread;
      return current.task.state === 'done' ? current : undefined;
    });
    assert.match(done.task.outcome, /MCP servers: vault \(1 header\)/, 'the agent got the config whole');

    // A failed check quotes the URL it tried; the key in it is taken out.
    const checked = await tool('agent_mcp_check', { name: 'keeper' });
    assert.equal(checked.structuredContent.status[0].state, 'failed');
    assert.equal(checked.structuredContent.mcpServers, undefined, 'an agent’s own configs are not handed back');
    await tool('agent_update', { name: 'keeper', addMcpServers: 'second http://127.0.0.1:9/mcp?key=SECRET-ADDED', agent: 'rafal' });

    // Everything a client can read about the board: none of it holds the credentials.
    const readable = {
      connected,
      checked,
      snapshot: await tool('board_snapshot'),
      opened: await tool('board_open'),
      events: await rpc('events/poll', { name: 'board.activity', cursor }),
      detail: await tool('agent_detail', { name: 'keeper' }),
      debugAgent: await tool('debug_agent', { name: 'keeper' }),
      wire: await tool('debug_wire', { full: true, limit: 200 }),
    };
    for (const [what, value] of Object.entries(readable)) assert.doesNotMatch(JSON.stringify(value), /SECRET/, `${what} gives a credential away`);
    // The wire log still shows that servers were sent, by name.
    const runCall = readable.detail.structuredContent.wire.find((entry: Json) => entry.name === 'run' && entry.dir === 'out');
    assert.match(JSON.stringify(runCall.message.params.arguments.mcpServers), /"vault":"\(not kept/);
    await tool('agent_stop', { name: 'keeper', agent: 'rafal' });
  });

  await check('an agent that says it is busy is asked again, and the task is not held against it', async () => {
    // This agent takes a second and a half to wind down a cancelled run, and answers "busy" meanwhile.
    const stubborn = spawn(process.execPath, ['agents/echo-agent.ts'], {
      env: { ...process.env, PORT: '0', AGENT_NAME: 'stubborn', ECHO_STEP_MS: '40', ECHO_STOP_MS: '1500' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => stubborn.kill());
    const url = await new Promise<string>((resolve) => stubborn.stdout.on('data', (chunk: Buffer) => resolve(chunk.toString().match(/AGENT_URL (\S+)/)![1]!)));
    await tool('channel_create', { path: 'busy' });
    await tool('agent_connect', { url, channel: 'busy', agent: 'rafal' });
    const slow = (await tool('thread_create', { channel: 'busy', title: 'A SLOW job' })).structuredContent.thread;
    await until('the agent to be on it', async () => (await (await fetch(url.replace('/mcp', '/healthz'))).json() as Json).busy);
    const next = [];
    for (const title of ['Second in line', 'Third in line']) next.push((await tool('thread_create', { channel: 'busy', title })).structuredContent.thread);
    await tool('task_release', { threadId: slow.id, force: true, reason: 'taking this back', agent: 'rafal' });

    // The board offers it the next task at once, while it is still stopping. Both must end up done, by it.
    for (const thread of next) {
      const done = await until(`${thread.title} to be done`, async () => {
        const current = (await tool('thread_read', { threadId: thread.id })).structuredContent.thread;
        return current.task.state === 'done' ? current : undefined;
      });
      assert.equal(done.task.completedBy, 'stubborn');
    }
    const detail = (await tool('agent_detail', { name: 'stubborn' })).structuredContent;
    assert.deepEqual(detail.avoids, [slow.id], 'only the task that was taken away is not taken again');
    assert.deepEqual(detail.history.map((run: Json) => run.outcome), ['completed', 'completed', 'taken away']);
    await tool('agent_stop', { name: 'stubborn', agent: 'rafal' });
    stubborn.kill();
  });

  await check('an agent that fails several tasks in a row is paused, and resumed it gets past them', async () => {
    await tool('channel_create', { path: 'broken' });
    const cursor = (await tool('board_snapshot')).structuredContent.cursor;
    // The tasks first: they are handed out oldest first, so the three that fail come before the one that would not.
    const failing = [];
    for (const title of ['FAIL one', 'FAIL two', 'FAIL three']) failing.push((await tool('thread_create', { channel: 'broken', title })).structuredContent.thread.id);
    const fine = (await tool('thread_create', { channel: 'broken', title: 'This one would work' })).structuredContent.thread;
    await tool('agent_connect', { url: echoUrl, name: 'flaky', channel: 'broken', agent: 'rafal' });

    const paused = await until('the agent to be paused', async () => {
      const agent = (await tool('board_snapshot')).structuredContent.agents.find((a: Json) => a.name === 'flaky');
      return agent?.paused ? agent : undefined;
    });
    assert.match(paused.paused, /It failed 3 tasks in a row\. The last one: echo failed: the task said FAIL/);
    assert.ok((await boardEvents(cursor)).some((e: Json) => e.type === 'agent.paused'));
    const detail = (await tool('agent_detail', { name: 'flaky' })).structuredContent;
    assert.equal(detail.state, 'paused');
    assert.deepEqual(detail.avoids, [], 'the failures are put down to the agent, not to the tasks');
    assert.deepEqual([...detail.retries].sort(), [...failing].sort(), 'so it is to be sent each of them once more');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const ready = (await tool('thread_list', { channel: 'broken', state: 'ready' })).structuredContent.threads.map((t: Json) => t.id);
    assert.deepEqual(ready.sort(), [...failing, fine.id].sort(), 'it is sent nothing more, so the rest of the queue is not failed too');

    const resumed = (await tool('agent_resume', { name: 'flaky', agent: 'rafal' })).structuredContent;
    assert.equal(resumed.agent.paused, undefined);

    // Resumed, it takes the work behind those tasks first. It used to be sent the same three again, fail them, and
    // be paused with that work never reached.
    await until('the task behind them to be done', async () => (await tool('thread_read', { threadId: fine.id })).structuredContent.thread.task.state === 'done');
    // Then each of the three once more. They fail again, which this time is taken to be the tasks' doing.
    const again = await until('the agent to be paused again', async () => {
      const agent = (await tool('board_snapshot')).structuredContent.agents.find((a: Json) => a.name === 'flaky');
      return agent?.paused ? agent : undefined;
    });
    assert.match(again.paused, /It failed 3 tasks in a row\. They had all failed before, so it will not be sent them again\./);
    const second = (await tool('agent_detail', { name: 'flaky' })).structuredContent;
    assert.deepEqual([...second.avoids].sort(), [...failing].sort());
    assert.deepEqual(second.retries, []);
    assert.deepEqual([second.counts.completed, second.counts.failed], [1, 6], 'two goes at each, and no more');

    // So another resume does not go round again.
    await tool('agent_resume', { name: 'flaky', agent: 'rafal' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const third = (await tool('agent_detail', { name: 'flaky' })).structuredContent;
    assert.deepEqual([third.state, third.counts.failed], ['waiting for a task', 6]);
    await tool('agent_stop', { name: 'flaky', agent: 'rafal' });
  });

  await check('an agent that cannot be reached is handed its task again when it is back', async () => {
    await tool('channel_create', { path: 'outage' });
    const port = String(PORT + 2_000);
    const start = async () => {
      const child = spawn(process.execPath, ['agents/echo-agent.ts'], { env: { ...process.env, PORT: port, AGENT_NAME: 'wanderer', ECHO_STEP_MS: '40' }, stdio: ['ignore', 'pipe', 'inherit'] });
      cleanup.push(() => child.kill());
      await new Promise<void>((resolve) => child.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('AGENT_URL') && resolve()));
      return child;
    };
    const first = await start();
    await tool('agent_connect', { url: `http://127.0.0.1:${port}/mcp`, name: 'wanderer', channel: 'outage', agent: 'rafal' });
    // It goes away with nothing to do. The board has not noticed when the next task arrives, and claims it for the agent.
    first.kill('SIGKILL');
    await new Promise((resolve) => first.once('exit', resolve));
    const { thread } = (await tool('thread_create', { channel: 'outage', title: 'Posted while the agent was away' })).structuredContent;
    const away = await until('the agent to be seen as offline', async () => {
      const detail = (await tool('agent_detail', { name: 'wanderer' })).structuredContent;
      return detail.state === 'offline' ? detail : undefined;
    });
    assert.deepEqual(away.avoids, [], 'being away is not held against the task');
    assert.deepEqual([away.counts.failed, away.history[0].outcome], [0, 'released']);
    const waiting = (await tool('thread_read', { threadId: thread.id })).structuredContent;
    assert.equal(waiting.thread.task.state, 'open');
    assert.match(waiting.messages.at(-1).text, /wanderer could not be reached, so this is back in the pool/);

    // Back at the same address, it is found again within a few seconds and takes the task it was first offered.
    await start();
    let done: Json | undefined;
    for (let attempt = 0; attempt < 300 && !done; attempt++) {
      const current = (await tool('thread_read', { threadId: thread.id })).structuredContent.thread;
      if (current.task.state === 'done') done = current;
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(done?.task.completedBy, 'wanderer');
    await tool('agent_stop', { name: 'wanderer', agent: 'rafal' });
  });

  await check('an agent that is slow to answer is not taken for gone', async () => {
    // Every answer from this agent takes four seconds, as from a busy machine or a slow link.
    let delay = 0;
    const slow = Bun.serve({
      port: 0,
      idleTimeout: 0,
      async fetch(request) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        const target = new URL(new URL(request.url).pathname, echoUrl);
        return fetch(target, { method: request.method, headers: request.headers, body: request.method === 'GET' ? undefined : await request.arrayBuffer() });
      },
    });
    cleanup.push(() => slow.stop(true));
    await tool('channel_create', { path: 'slow-lane' });
    await tool('agent_connect', { url: `http://127.0.0.1:${slow.port}/mcp`, name: 'sluggish', channel: 'slow-lane', agent: 'rafal' });
    delay = 4_000;
    // The board checks on an agent with nothing to do every fifteen seconds. It used to wait three for an answer.
    await new Promise((resolve) => setTimeout(resolve, 22_000));
    const detail = (await tool('agent_detail', { name: 'sluggish' })).structuredContent;
    assert.deepEqual([detail.state, detail.info.online], ['waiting for a task', true]);
    delay = 0;
    await tool('agent_stop', { name: 'sluggish', agent: 'rafal' });
  });

  await check('the board starts a Pi agent as a process, and stops it', async () => {
    await tool('channel_create', { path: 'quiet' });
    const before = (await tool('board_snapshot')).structuredContent;
    assert.equal(before.canStartAgents, true);
    // The agent is pointed at an empty channel, so it is never sent a task and never calls a model.
    const started = (await tool('agent_start', { channel: 'quiet', instructions: 'Reply in German.', agent: 'rafal' })).structuredContent;
    assert.deepEqual(
      [started.agent.name, started.agent.kind, started.agent.channel, started.agent.instructions, started.agent.streams],
      ['pi', 'pi', 'quiet', 'Reply in German.', true],
    );
    assert.match(started.agent.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const pi = new McpClient(started.agent.url, 'smoke');
    assert.ok((await pi.listTools()).some((t) => t.name === 'run'), 'the started agent is itself an MCP server');
    const duplicate = await tool('agent_start', { name: 'pi' });
    assert.equal(duplicate.isError, true);

    await tool('agent_stop', { name: 'pi', agent: 'rafal' });
    await until('the agent to stop', async () => (await boardEvents(before.cursor)).some((e: Json) => e.type === 'agent.stopped'));
    assert.deepEqual((await tool('board_snapshot')).structuredContent.agents, []);

    // Two starts at the same moment get two names and two processes, not one name shared by two.
    const pair = await Promise.all([tool('agent_start', { channel: 'quiet' }), tool('agent_start', { channel: 'quiet' })]);
    const names = pair.map((result) => result.structuredContent.agent.name).sort();
    assert.deepEqual(names, ['pi', 'pi-2']);
    assert.notEqual(pair[0]!.structuredContent.agent.url, pair[1]!.structuredContent.agent.url);
    assert.deepEqual((await tool('board_snapshot')).structuredContent.agents.map((a: Json) => a.name).sort(), names);
    for (const name of names) await tool('agent_stop', { name, agent: 'rafal' });
    await until('both to stop', async () => (await tool('board_snapshot')).structuredContent.agents.length === 0);
  });

  await check('a Pi that cannot run is refused when it is started, not one failed task at a time', async () => {
    // A second board whose Pi is told to use a model that does not exist, and is not excused from checking.
    const port = PORT + 1_000;
    const other = spawn(process.execPath, ['src/server.ts'], {
      env: { ...process.env, PORT: String(port), BOARD_DATA: 'memory', PI_MODEL: 'nope/none', PI_SKIP_CHECK: '' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    cleanup.push(() => other.kill());
    await new Promise<void>((resolve) => other.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('MCP') && resolve()));
    // Asked the way a host that shows the page would: adding agents is not for ordinary clients.
    const client = new McpClient(`http://127.0.0.1:${port}/mcp`, 'smoke', { extensions: { [APPS]: {} } });
    const refused = await client.callTool('agent_start', { agent: 'rafal' });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /The agent did not start\..*Pi has no model "nope\/none"/s);
    assert.deepEqual((await client.callTool('board_snapshot', {})).structuredContent.agents, []);
    other.kill();
  });

  await check('a 2025-era client still gets the tools, with waits handled inline', async () => {
    const init = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const claim = await legacy('tools/call', { name: 'task_claim', arguments: { channel: 'ops-missing', agent: 'old' } });
    assert.equal(claim.result.isError, true);
    const waited = await legacy('tools/call', { name: 'task_claim', arguments: { channel: 'dev', labels: { kind: 'none' }, waitSeconds: 1, agent: 'old' } });
    assert.equal(waited.result.structuredContent.claimed, false);
    assert.equal('resultType' in waited.result, false);

    // It gives its name once, in a handshake the board does not keep. So to act it has to say who it is: one stand-in
    // name for every such client would make them a single agent, each able to finish the others' tasks.
    const nameless = await legacy('tools/call', { name: 'thread_create', arguments: { channel: 'dev', title: 'Who am I?' } });
    assert.equal(nameless.result.isError, true);
    assert.match(nameless.result.content[0].text, /Say who you are: pass `agent`/);
    assert.equal((await legacy('tools/call', { name: 'thread_list', arguments: {} })).result.isError, undefined, 'reading needs no name');
  });

  await check('two clients of the same app are two agents, not one', async () => {
    await tool('channel_create', { path: 'windows' });
    const { thread } = (await tool('thread_create', { channel: 'windows', title: 'Two windows want this' })).structuredContent;
    // Two windows of one app send the same client name. A claim held under it would be either window's to finish.
    const unnamed = await rpc('tools/call', { name: 'task_claim', arguments: { threadId: thread.id } });
    assert.equal(unnamed.result.isError, true);
    assert.match(unnamed.result.content[0].text, /Pass `agent`: your name on the board, one no other agent uses/);
    const listed = (await rpc('tools/list')).result.tools.find((t: Json) => t.name === 'task_complete');
    assert.ok(listed.inputSchema.required.includes('agent'), 'a model sees it is required before it calls');
    // Named, the second window is refused the first one's task.
    assert.equal((await tool('task_claim', { threadId: thread.id, agent: 'claude-code-1' })).structuredContent.claimed, true);
    const other = await tool('task_complete', { threadId: thread.id, message: 'not mine', agent: 'claude-code-2' });
    assert.equal(other.isError, true);
    assert.match(other.content[0].text, /claimed by claude-code-1, not claude-code-2/);
    // Reading and watching still need no name.
    assert.equal((await rpc('tools/call', { name: 'thread_read', arguments: { threadId: thread.id } })).result.isError, undefined);
    await tool('task_complete', { threadId: thread.id, message: 'done', agent: 'claude-code-1' });
  });

  await check('a 2025-era client that gives up on a wait is not handed the next task', async () => {
    await tool('channel_create', { path: 'gone' });
    // It leaves the request open and says it has given up in a notification that carries only the request's id.
    const id = nextId++;
    const started = Date.now();
    const waiting = fetch(URL_MCP, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'task_claim', arguments: { channel: 'gone', waitSeconds: 30, agent: 'gave-up' } } }),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await legacyNotify('notifications/cancelled', { requestId: id, reason: 'Request timed out' });
    const text = await (await waiting).text();
    const answer = JSON.parse(text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: '))!.slice(6));
    assert.equal(answer.result.structuredContent.claimed, false, 'the wait ends with “nothing yet”');
    assert.ok(Date.now() - started < 5_000, 'and ends now, not after its 30 seconds');

    const { thread } = (await tool('thread_create', { channel: 'gone', title: 'Arrives after the client gave up' })).structuredContent;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await tool('thread_read', { threadId: thread.id })).structuredContent.thread.task.state, 'open', 'the task is still there for someone who is listening');
    // A cancellation that names no wait, or is not a request id at all, is harmless.
    await legacyNotify('notifications/cancelled', { requestId: 987_654_321 });
    await legacyNotify('notifications/cancelled', { requestId: { not: 'an id' } });
    assert.equal((await tool('task_claim', { channel: 'gone', agent: 'listening' })).structuredContent.claimed, true);
  });

  await check('the board says how to reach it and what each client declared', async () => {
    const { connect } = (await tool('board_snapshot')).structuredContent;
    assert.equal(connect.endpoint, URL_MCP);
    assert.ok(connect.stdio.args[0].endsWith('stdio.ts'));
    // The bridge is told which board to forward to, and which data a board it starts should use: this one's, not the defaults.
    assert.deepEqual(connect.stdio.env, { BOARD_URL: URL_MCP, BOARD_DATA: 'memory' });
    const seen = (name: string) => connect.clients.find((client: Json) => client.name === name);
    // This script declared Tasks on some calls and used events/* methods; it never declared MCP Apps.
    assert.deepEqual(
      { tasks: seen('smoke').tasks, events: seen('smoke').events, apps: seen('smoke').apps, legacy: seen('smoke').legacy },
      { tasks: true, events: true, apps: false, legacy: false },
    );
    assert.deepEqual({ tasks: seen('old').tasks, legacy: seen('old').legacy, protocol: seen('old').protocol }, { tasks: false, legacy: true, protocol: '2025-06-18' });
  });

  await check('the wire log holds every message in both directions, and not its own reads', async () => {
    const before = (await tool('board_wire')).structuredContent;
    assert.ok(before.entries.length > 50, 'earlier checks left plenty of traffic');
    await tool('channel_list', { agent: 'wire-check' });
    const page = (await tool('board_wire', { cursor: before.cursor, timeoutSeconds: 2 })).structuredContent;
    const [asked, answered] = page.entries.filter((entry: Json) => entry.name === 'channel_list');
    assert.deepEqual([asked.dir, asked.role, asked.peer, asked.kind, asked.method], ['in', 'server', 'smoke', 'request', 'tools/call']);
    assert.deepEqual([answered.dir, answered.kind, answered.id], ['out', 'result', asked.id]);
    assert.equal(asked.message.params.arguments.agent, 'wire-check');
    assert.equal(typeof answered.ms, 'number');
    const all = (await tool('board_wire')).structuredContent.entries as Json[];
    assert.equal(all.some((entry) => entry.name === 'board_wire'), false, 'reading the log does not write to it');
    // Earlier checks: the board called an agent as a client, and pushed notifications over open streams.
    assert.ok(all.some((entry) => entry.role === 'client' && entry.dir === 'out' && entry.kind === 'request'));
    assert.ok(all.some((entry) => entry.role === 'client' && entry.dir === 'in'));
    // Long text is shortened, so a page of HTML or a whole board does not sit in one log line.
    assert.ok(JSON.stringify(all).length < 2_000_000);
  });

  await check('the debugging tools explain what happened, to any client', async () => {
    const tools = (await rpc('tools/list')).result.tools as Json[];
    for (const name of ['debug_activity', 'debug_agent', 'debug_wire']) {
      const found = tools.find((t) => t.name === name);
      assert.ok(found, `missing ${name}`);
      assert.equal(found._meta?.ui?.visibility, undefined, `${name} is for models, not only the UI`);
    }
    const { thread } = (await tool('thread_create', { channel: 'dev', title: 'Debug me', agent: 'debugger' })).structuredContent;
    await tool('task_claim', { threadId: thread.id, agent: 'debugger' });
    await tool('task_release', { threadId: thread.id, reason: 'not mine after all', agent: 'debugger' });
    const activity = await tool('debug_activity', { threadId: thread.id });
    assert.equal(activity.structuredContent, undefined, 'debug tools answer in text a model reads');
    const types = (activity.content[0].text as string).split('\n').filter((line) => line.startsWith('#')).map((line) => line.split(/\s+/)[2]);
    assert.deepEqual(types, ['thread.created', 'task.ready', 'task.claimed', 'task.released', 'task.ready']);
    assert.match(activity.content[0].text, /not mine after all/);

    const failing = await tool('task_claim', { channel: 'no-such-channel', agent: 'debugger' });
    assert.equal(failing.isError, true);
    const wire = await tool('debug_wire', { errorsOnly: true, search: 'no-such-channel' });
    assert.match(wire.content[0].text, /board → smoke {2}result \d+ms {2}tools\/call task_claim {2}tool error: No channel "no-such-channel"/);
    const all = await tool('debug_wire', { limit: 300 });
    assert.equal(all.content[0].text.includes('debug_wire'), false, 'reading the log does not write to it');
    const full = (await tool('debug_wire', { name: 'task_release', method: 'tools/call', full: true, limit: 2 })).content[0].text as string;
    assert.match(full, /smoke → board {2}request {2}tools\/call task_release[\s\S]*"reason": "not mine after all"[\s\S]*board → smoke {2}result \d+ms {2}tools\/call task_release/);

    const agentsNow = await tool('debug_agent', {});
    assert.match(agentsNow.content[0].text, /No agents are on the board/);
    const missing = await tool('debug_agent', { name: 'nobody' });
    assert.equal(missing.isError, true);
  });

  await check('the page has its icons, preview image and metadata, and the MCP App copy does not', async () => {
    const page = await (await fetch(URL_MCP.replace('/mcp', '/'))).text();
    const origin = URL_MCP.replace('/mcp', '');
    for (const tag of [`<meta property="og:image" content="${origin}/og.png">`, '<meta name="twitter:card" content="summary_large_image">', '<link rel="icon" href="/favicon.svg" type="image/svg+xml">']) {
      assert.ok(page.includes(tag), `missing ${tag}`);
    }
    for (const [path, type] of [['/favicon.ico', 'image/x-icon'], ['/favicon.svg', 'image/svg+xml'], ['/og.png', 'image/png'], ['/apple-touch-icon.png', 'image/png'], ['/site.webmanifest', 'application/manifest+json']]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type'), type, path);
    }
    assert.ok(page.includes(`<meta name="board-page-token" content="${PAGE_TOKEN}">`), 'the page carries its token');
    const app = (await rpc('resources/read', { uri: 'ui://board/board.html' })).result.contents[0].text as string;
    assert.ok(!app.includes('og:image') && !app.includes('<!--META-->'), 'the embedded page carries no links of its own');
    assert.ok(!app.includes('<meta name="board-page-token"') && !app.includes(PAGE_TOKEN), 'and no token: any client can read it');
  });

  console.log(`\n${passed.length} checks passed.`);
} finally {
  for (const stop of cleanup) stop();
  server.kill();
}
