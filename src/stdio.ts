/**
 * stdio entry point, for hosts that launch an MCP server as a local process
 * (the Claude desktop app, for one).
 *
 * Every agent has to see the same board, so this process does not hold one.
 * It forwards each JSON-RPC message it reads on stdin to the board's HTTP
 * endpoint and writes the answers to stdout, and it starts the HTTP server
 * first if nothing is listening yet.
 *
 *   bun src/stdio.ts
 *
 * Environment: BOARD_URL (default http://127.0.0.1:3920/mcp).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

type Json = Record<string, any>;

const url = new URL(process.env.BOARD_URL ?? 'http://127.0.0.1:3920/mcp');
const root = join(import.meta.dir, '..');
const log = (line: string) => process.stderr.write(`[board] ${line}\n`);
const write = (message: Json) => process.stdout.write(`${JSON.stringify(message)}\n`);

/** Which request field the `Mcp-Name` header mirrors, per the Streamable HTTP binding of each method. */
const NAME_FIELD: Record<string, string> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
  'tasks/get': 'taskId',
  'tasks/update': 'taskId',
  'tasks/cancel': 'taskId',
  'events/poll': 'name',
  'events/stream': 'name',
  'events/subscribe': 'name',
  'events/unsubscribe': 'name',
};

async function healthy(): Promise<boolean> {
  try {
    const response = await fetch(new URL('/healthz', url), { signal: AbortSignal.timeout(1_000) });
    return response.ok && ((await response.json()) as Json).name === 'runlayer-board';
  } catch {
    return false;
  }
}

/** Starts the HTTP server as its own process, so it outlives this one and stays up for other agents. */
async function ensureServer(): Promise<void> {
  if (await healthy()) return;
  const logFile = join(root, '.board', 'server.log');
  mkdirSync(dirname(logFile), { recursive: true });
  const out = openSync(logFile, 'a');
  spawn(process.execPath, [join(root, 'src', 'server.ts')], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    env: { ...process.env, HOST: url.hostname, PORT: url.port || '80' },
  }).unref();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (await healthy()) {
      log(`started the board server on ${url.origin} (log: ${logFile})`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`No board server at ${url.origin}, and starting one did not work. See ${logFile}.`);
}

const inFlight = new Map<string | number, AbortController>();
/** The revision a 2025-era client settled on in `initialize`, which it then expects on every request. */
let negotiated: string | undefined;
/**
 * The extensions that client declared in `initialize`. Its later requests do not repeat them, and the board keeps no
 * session, so they travel with each request: the board offers the tools for its page only to a host that shows it.
 */
let declared: string[] = [];
/** That client's name, which it also gave only then. Without it the board could not tell this client from any other of its era. */
let clientName: string | undefined;

async function forward(message: Json): Promise<void> {
  const { id, method, params } = message;
  const expectsReply = method !== undefined && id !== undefined && id !== null;
  const abort = new AbortController();
  if (expectsReply) inFlight.set(id, abort);
  if (method === 'notifications/cancelled') inFlight.get(params?.requestId)?.abort();

  const modern = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  const name = method ? params?.[NAME_FIELD[method] ?? ''] : undefined;
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (typeof modern === 'string') {
    headers['MCP-Protocol-Version'] = modern;
    headers['Mcp-Method'] = method;
    if (typeof name === 'string') headers['Mcp-Name'] = name;
  } else {
    if (method === 'initialize') {
      declared = Object.keys(params?.capabilities?.extensions ?? {});
      clientName = typeof params?.clientInfo?.name === 'string' ? params.clientInfo.name : undefined;
    } else if (negotiated) headers['MCP-Protocol-Version'] = negotiated;
    if (declared.length > 0) headers['Board-Client-Extensions'] = declared.join(', ');
    if (clientName) headers['Board-Client-Name'] = encodeURIComponent(clientName);
  }

  try {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(message), signal: abort.signal });
    if (!expectsReply) return;
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && response.body) {
      // A streamed answer: pass each message on as it arrives.
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
          const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data: '));
          buffer = buffer.slice(end + 2);
          if (data) write(JSON.parse(data.slice(6)));
        }
      }
    } else if (type.includes('application/json')) {
      const reply = (await response.json()) as Json;
      if (method === 'initialize' && typeof reply.result?.protocolVersion === 'string') negotiated = reply.result.protocolVersion;
      // Errors raised before the request was parsed come back without an id; restore it so the caller can match them.
      write(reply.id === null || reply.id === undefined ? { ...reply, id } : reply);
    } else {
      write({ jsonrpc: '2.0', id, error: { code: -32603, message: `The board answered ${response.status} ${response.statusText}` } });
    }
  } catch (error) {
    if (expectsReply && !abort.signal.aborted) {
      write({ jsonrpc: '2.0', id, error: { code: -32603, message: `Could not reach the board at ${url.origin}: ${(error as Error).message}` } });
    }
  } finally {
    if (expectsReply) inFlight.delete(id);
  }
}

await ensureServer().catch((error) => log((error as Error).message));

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  }
  // Requests run side by side: a long poll must not hold up the calls behind it.
  for (const one of Array.isArray(message) ? message : [message]) void forward(one as Json);
});
lines.on('close', () => {
  for (const abort of inFlight.values()) abort.abort();
  process.exit(0);
});
