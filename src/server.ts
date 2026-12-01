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
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AgentManager } from './agents.ts';
import { Board } from './board.ts';
import { ClientLog } from './clients.ts';
import { openEventStreams } from './events.ts';
import { extensionHandler } from './http.ts';
import { createBoardServer } from './mcp.ts';
import { mayUsePageTools } from './page.ts';
import { CLIENT_NAME_HEADER, SERVER_INFO } from './protocol.ts';
import { TaskStore } from './tasks.ts';
import { publicFile, standaloneHtml } from './ui.ts';
import { InlineWaits } from './waits.ts';
import { WireLog } from './wire.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3920);
const dataFile = process.env.BOARD_DATA ?? '.board/state.json';

/** Where the stdio bridge would keep a board it starts itself: the default file, under the project root. */
const defaultData = join(import.meta.dir, '..', '.board', 'state.json');
/** Tells the bridge where this board's data is, when that is anywhere else. */
const bridgeData: Record<string, string> =
  dataFile === 'memory' ? { BOARD_DATA: 'memory' } : resolve(dataFile) === defaultData ? {} : { BOARD_DATA: resolve(dataFile) };

const board = new Board({ file: dataFile === 'memory' ? undefined : dataFile });
const tasks = new TaskStore();
const waits = new InlineWaits();
/** Every MCP message in and out, for the UI's wire log. Set BOARD_WIRE=off to keep none. */
const wire = process.env.BOARD_WIRE === 'off' ? undefined : new WireLog();
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
const agents = new AgentManager({
  board,
  root: join(import.meta.dir, '..'),
  // A board that keeps nothing (tests, demos) logs its agents somewhere of its own, not over a real board's logs.
  logDir: dataFile === 'memory' ? join(tmpdir(), `mcp-board-${process.pid}`, 'agents') : join(dirname(dataFile), 'agents'),
  file: dataFile === 'memory' ? undefined : join(dirname(dataFile), 'agents.json'),
  // Agents act on whatever is posted, and the board sends them its tasks, so only a board on loopback may add one.
  enabled: loopback || process.env.BOARD_ALLOW_AGENT_START === '1',
  wire,
});

/** Every client that has connected, with what it declared. Each new one is logged once. */
const clients = new ClientLog((client) => {
  const declared = [client.tasks && 'tasks', client.events && 'events', client.apps && 'ui'].filter(Boolean).join(', ') || 'none';
  console.log(`[mcp] client ${client.name} ${client.version ?? ''} · protocol ${client.protocol} · extensions: ${declared}`);
});
const shown = host.includes(':') ? `[${host}]` : host;
/** What someone needs to point another MCP client at this board. Filled in once the port is known. */
const connect = () => {
  const endpoint = `http://${shown}:${server.port}/mcp`;
  return {
    endpoint,
    // The bridge finds the board by BOARD_URL, and starts one there if nothing answers. Without it the bridge
    // assumes port 3920 and the default data file, which on any other board is a different board.
    stdio: { command: process.execPath, args: [join(import.meta.dir, 'stdio.ts')], env: { BOARD_URL: endpoint, ...bridgeData } },
    clients: clients.list(),
  };
};

/** Put in the page this board serves, and asked for back by the tools that exist only for that page. New with every start. */
const pageToken = randomBytes(24).toString('base64url');

/** The name the stdio bridge passes on for a 2025-era client, which cannot give it with each request itself. */
function relayedName(request: Request | undefined): string | undefined {
  try {
    return decodeURIComponent(request?.headers.get(CLIENT_NAME_HEADER) ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || undefined;
  } catch {
    return undefined;
  }
}

const mcp = createMcpHandler(
  (ctx) =>
    createBoardServer({
      board, tasks, agents, connect, wire, waits,
      page: mayUsePageTools(ctx),
      legacy: ctx.era === 'legacy',
      clientName: relayedName(ctx.requestInfo),
    }),
  {
    onerror: (error) => console.error('[mcp]', error.message),
  },
);

const handleMcp = extensionHandler(mcp, tasks, { onMessage: (message) => clients.note(message), serverInfo: SERVER_INFO, wire, pageToken, waits });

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
      return new Response(standaloneHtml(new URL(request.url).origin, pageToken), { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (request.method === 'GET') {
      const file = publicFile(path);
      if (file) return file;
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
