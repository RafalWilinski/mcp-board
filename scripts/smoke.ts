/**
 * End-to-end check of the server over real HTTP, speaking the 2026-07-28 wire
 * format directly: tools, MCP Tasks, MCP Events, the MCP App resource, and the
 * fallback for 2025-era clients.
 *
 *   pnpm test
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createTaskSessionFromClient, resultFromTaskOutcome } from '@modelcontextprotocol/ext-tasks/client';

const PORT = 39_000 + Math.floor(Math.random() * 900);
const URL_MCP = `http://127.0.0.1:${PORT}/mcp`;
const TASKS = 'io.modelcontextprotocol/tasks';
const EVENTS = 'io.modelcontextprotocol/events';

type Json = Record<string, any>;

const server = spawn(process.execPath, ['src/server.ts'], {
  env: { ...process.env, PORT: String(PORT), BOARD_DATA: 'memory' },
  stdio: ['ignore', 'pipe', 'inherit'],
});
await new Promise<void>((resolve, reject) => {
  server.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('MCP') && resolve());
  server.on('exit', (code) => reject(new Error(`server exited with ${code}`)));
});

let nextId = 1;
const WITH_TASKS = { extensions: { [TASKS]: {} }, elicitation: {} };

function request(method: string, params: Json, options: { caps?: Json; name?: string | null; signal?: AbortSignal } = {}) {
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

async function tool(name: string, args: Json = {}, caps?: Json): Promise<Json> {
  const { result, error } = await rpc('tools/call', { name, arguments: args }, { caps });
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

const passed: string[] = [];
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
    assert.deepEqual(result.tools.find((t: Json) => t.name === 'board_wait')._meta.ui.visibility, ['app']);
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
    for (const mode of ['legacy', 'auto'] as const) {
      const client = new Client({ name: `smoke-stdio-${mode}`, version: '1.0.0' }, { versionNegotiation: { mode } });
      await client.connect(
        new StdioClientTransport({ command: process.execPath, args: ['src/stdio.ts'], env: { ...process.env, BOARD_URL: URL_MCP } as Record<string, string> }),
      );
      assert.equal(client.getProtocolEra(), mode === 'auto' ? 'modern' : 'legacy');
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'board_open' && (t._meta as Json)?.ui?.resourceUri === 'ui://board/board.html'));
      const opened = await client.callTool({ name: 'board_open', arguments: { channel: 'dev' } });
      assert.equal((opened.structuredContent as Json).focusChannel, 'dev');
      const resource = await client.readResource({ uri: 'ui://board/board.html' });
      assert.equal((resource.contents[0] as Json).mimeType, 'text/html;profile=mcp-app');
      const missing = (await client.callTool({ name: 'thread_read', arguments: { threadId: 'nope' } })) as Json;
      assert.equal(missing.isError, true);
      await client.close();
    }
  });

  await check('the board starts a Pi agent with custom instructions, and stops it', async () => {
    await tool('channel_create', { path: 'quiet' });
    const before = (await tool('board_snapshot')).structuredContent;
    assert.equal(before.canStartAgents, true);
    assert.deepEqual(before.agents, []);
    // The agent is pointed at an empty channel, so it waits without ever calling a model.
    const started = (await tool('agent_start', { channel: 'quiet', instructions: 'Reply in German.', agent: 'rafal' })).structuredContent;
    assert.deepEqual([started.agent.name, started.agent.channel, started.agent.instructions, started.agent.startedBy], ['pi', 'quiet', 'Reply in German.', 'rafal']);
    assert.deepEqual((await tool('board_snapshot')).structuredContent.agents.map((a: Json) => a.name), ['pi']);
    const duplicate = await tool('agent_start', { name: 'pi' });
    assert.equal(duplicate.isError, true);

    const events = async () => (await rpc('events/poll', { name: 'board.activity', cursor: before.cursor })).result.events.map((e: Json) => e.data);
    assert.match((await events()).find((e: Json) => e.type === 'agent.started').summary, /rafal started agent pi on #quiet/);

    await tool('agent_stop', { name: 'pi', agent: 'rafal' });
    for (let attempt = 0; !(await events()).some((e: Json) => e.type === 'agent.stopped'); attempt++) {
      assert.ok(attempt < 50, 'the agent did not stop');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual((await tool('board_snapshot')).structuredContent.agents, []);
    const hidden = (await rpc('tools/list')).result.tools.find((t: Json) => t.name === 'agent_start');
    assert.deepEqual(hidden._meta.ui.visibility, ['app'], 'starting agents is for the UI, not for models');
  });

  await check('a 2025-era client still gets the tools, with waits handled inline', async () => {
    const legacy = async (method: string, params: Json) => {
      const response = await fetch(URL_MCP, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      });
      const text = await response.text();
      const payload = text.startsWith('{') ? text : text.split('\n').find((line) => line.startsWith('data: '))!.slice(6);
      return JSON.parse(payload) as Json;
    };
    const init = await legacy('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'old', version: '1' } });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    const claim = await legacy('tools/call', { name: 'task_claim', arguments: { channel: 'ops-missing' } });
    assert.equal(claim.result.isError, true);
    const waited = await legacy('tools/call', { name: 'task_claim', arguments: { channel: 'dev', labels: { kind: 'none' }, waitSeconds: 1 } });
    assert.equal(waited.result.structuredContent.claimed, false);
    assert.equal('resultType' in waited.result, false);
  });

  console.log(`\n${passed.length} checks passed.`);
} finally {
  server.kill();
}
