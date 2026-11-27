/**
 * HTTP entry point.
 *
 *   POST /mcp   the MCP endpoint (Streamable HTTP, protocol revision 2026-07-28,
 *               with a stateless fallback for 2025-era clients)
 *   GET  /      the board UI, running standalone in a browser
 */
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import { dirname, join } from 'node:path';
import { AgentManager } from './agents.ts';
import { Board } from './board.ts';
import { EVENT_METHODS_WITH_NAME, openEventStreams } from './events.ts';
import { createBoardServer } from './mcp.ts';
import { ErrorCode, META_CLIENT_CAPABILITIES, META_CLIENT_INFO, META_PROTOCOL_VERSION, jsonRpcError } from './protocol.ts';
import { TaskStore, isTaskListen, serveTaskListen } from './tasks.ts';
import { standaloneHtml } from './ui.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3920);
const dataFile = process.env.BOARD_DATA ?? '.board/state.json';

const board = new Board({ file: dataFile === 'memory' ? undefined : dataFile });
const tasks = new TaskStore();
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
const agents = new AgentManager({
  board,
  boardUrl: `http://${host.includes(':') ? `[${host}]` : host}:${port}/mcp`,
  root: join(import.meta.dir, '..'),
  logDir: join(dataFile === 'memory' ? '.board' : dirname(dataFile), 'agents'),
  // An agent runs shell commands for whoever posts a task, so only a board on loopback may start one.
  enabled: loopback || process.env.BOARD_ALLOW_AGENT_START === '1',
});

const mcp = createMcpHandler(() => createBoardServer({ board, tasks, agents }), {
  onerror: (error) => console.error('[mcp]', error.message),
});

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Logs each distinct client once: who it is, which protocol revision it speaks, which extensions it declares. */
const seenClients = new Set<string>();
function noteClient(message: unknown): void {
  if (!isObject(message) || !isObject(message.params)) return;
  const meta = isObject(message.params._meta) ? message.params._meta : {};
  const legacy = message.method === 'initialize';
  const info = legacy ? message.params.clientInfo : meta[META_CLIENT_INFO];
  const version = legacy ? message.params.protocolVersion : meta[META_PROTOCOL_VERSION];
  const capabilities = legacy ? message.params.capabilities : meta[META_CLIENT_CAPABILITIES];
  if (!isObject(info) || typeof version !== 'string') return;
  const extensions = isObject(capabilities) && isObject(capabilities.extensions) ? Object.keys(capabilities.extensions) : [];
  const line = `${info.name} ${info.version ?? ''} · protocol ${version} · extensions: ${extensions.map((e) => e.split('/').pop()).join(', ') || 'none'}`;
  if (seenClients.has(line)) return;
  seenClients.add(line);
  console.log(`[mcp] client ${line}`);
}

/**
 * Sits in front of the SDK handler for the two things it does not cover:
 * the `Mcp-Name` header rule for event methods, and `subscriptions/listen`
 * requests that ask for task notifications.
 */
async function handleMcp(request: Request): Promise<Response> {
  if (request.method !== 'POST') return mcp.fetch(request);
  let message: unknown;
  try {
    message = await request.clone().json();
  } catch {
    return mcp.fetch(request);
  }
  noteClient(message);
  const { id, method, params } = (message ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown } };

  if (typeof method === 'string' && EVENT_METHODS_WITH_NAME.has(method) && typeof params?.name === 'string') {
    const header = request.headers.get('mcp-name');
    if (header !== params.name) {
      return jsonRpcError(
        id,
        ErrorCode.HeaderMismatch,
        `Bad Request: the Mcp-Name header must equal params.name ("${params.name}")`,
        { mismatch: { header: header ?? '(missing)', body: params.name } },
        400,
      );
    }
  }
  if (isTaskListen(message)) return serveTaskListen(message, tasks, request.signal);
  return mcp.fetch(request);
}

const server = Bun.serve({
  hostname: host,
  port,
  // Event streams and long polls stay quiet for longer than Bun's default idle limit.
  idleTimeout: 0,
  async fetch(request) {
    // On loopback, reject requests that reach us through another hostname or from another site (DNS rebinding).
    if (loopback) {
      const rejected =
        hostHeaderValidationResponse(request, localhostAllowedHostnames()) ??
        originValidationResponse(request, localhostAllowedOrigins());
      if (rejected) return rejected;
    }
    const path = new URL(request.url).pathname;
    if (path === '/mcp') return handleMcp(request);
    if (request.method === 'GET' && (path === '/' || path === '/index.html')) {
      return new Response(standaloneHtml(), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (request.method === 'GET' && path === '/healthz') {
      return Response.json({ ok: true, name: 'runlayer-board', cursor: board.cursor, eventStreams: openEventStreams() });
    }
    return new Response('Not found', { status: 404 });
  },
  error(error) {
    console.error('[http]', error);
    return new Response('Internal error', { status: 500 });
  },
});

const shown = host.includes(':') ? `[${host}]` : host;
console.log('Board is running.');
console.log(`  UI   http://${shown}:${server.port}/`);
console.log(`  MCP  http://${shown}:${server.port}/mcp`);
console.log(`  Data ${dataFile === 'memory' ? 'in memory only' : dataFile}`);
if (!loopback) {
  console.warn(`  Warning: listening on ${host} with no authentication. Anyone who can reach this port can read and change the board.`);
}

function shutdown() {
  agents.stopAll();
  board.close();
  tasks.close();
  void mcp.close();
  // Open event streams would hold a graceful stop forever, so connections are closed outright.
  void server.stop(true);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
