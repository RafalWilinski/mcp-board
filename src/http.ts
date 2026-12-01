/**
 * The HTTP front of an MCP server that speaks the Tasks and Events extensions.
 *
 * It sits before the SDK's handler for the things the SDK does not cover: the
 * `Mcp-Name` header rule for event methods, `subscriptions/listen` requests
 * that ask for task notifications, deciding which requests may use the tools
 * that exist for the board's own page (see `page.ts`), and the cancellations
 * of 2025-era clients (see `waits.ts`).
 */
import type { McpHttpHandler } from '@modelcontextprotocol/server';
import { EVENT_METHODS_WITH_NAME } from './events.ts';
import { PAGE_TOOLS, fromThePage, pageAccess, pageOnlyResponse } from './page.ts';
import { ErrorCode, META_CLIENT_INFO, META_PROTOCOL_VERSION, jsonRpcError } from './protocol.ts';
import { isTaskListen, serveTaskListen } from './tasks.ts';
import type { TaskStore } from './tasks.ts';
import type { InlineWaits } from './waits.ts';
import { wireName } from './wire.ts';
import type { WireLog } from './wire.ts';

/** Tools the wire log does not record: reading the log must not write to it, and the agent panel polls. */
const UNLOGGED_TOOLS = new Set(['board_wire', 'debug_wire', 'agent_detail']);

/** Who sent a message, from its envelope. A 2025-era client only says so once, in `initialize`. */
function sender(params: unknown): string {
  const read = (info: unknown) => (typeof info === 'object' && info !== null && typeof (info as { name?: unknown }).name === 'string' ? (info as { name: string }).name : undefined);
  const p = (params ?? {}) as { _meta?: Record<string, unknown>; clientInfo?: unknown };
  return read(p._meta?.[META_CLIENT_INFO]) ?? read(p.clientInfo) ?? 'client';
}

export function extensionHandler(
  mcp: McpHttpHandler,
  tasks: TaskStore,
  options: {
    onMessage?: (message: unknown) => void;
    serverInfo?: Record<string, unknown>;
    wire?: WireLog;
    /** The token this board put in the page it serves. Without one, no request may use the page's tools. */
    pageToken?: string;
    /** The waits a 2025-era client's cancellation can end. */
    waits?: InlineWaits;
  } = {},
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== 'POST') return mcp.fetch(request);
    let message: unknown;
    try {
      message = await request.clone().json();
    } catch {
      return mcp.fetch(request);
    }
    options.onMessage?.(message);
    // A 2025-era client gives up on a request by saying so, not by closing it. Its message has no envelope.
    for (const one of (Array.isArray(message) ? message : [message]) as Array<{ method?: unknown; params?: { requestId?: unknown; _meta?: Record<string, unknown> } } | null>) {
      if (one?.method === 'notifications/cancelled' && one.params?._meta?.[META_PROTOCOL_VERSION] === undefined) options.waits?.cancel(one.params?.requestId);
    }
    const { id, method, params } = (message ?? {}) as { id?: unknown; method?: unknown; params?: { name?: unknown } };
    const page = options.pageToken !== undefined && fromThePage(request, message, options.pageToken);

    const answer = async (): Promise<Response> => {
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
      if (isTaskListen(message)) return serveTaskListen(message, tasks, request.signal, options.serverInfo);
      // The server built for this request has the page's tools only if it may use them. Saying so here, and not
      // leaving it at "tool not found", tells a page with an old token what is wrong.
      if (method === 'tools/call' && typeof params?.name === 'string' && PAGE_TOOLS.has(params.name) && !page) return pageOnlyResponse(id, params.name);
      return mcp.fetch(request, pageAccess(page));
    };

    const wire = options.wire;
    if (!wire || typeof method !== 'string' || (method === 'tools/call' && UNLOGGED_TOOLS.has(String(params?.name)))) return answer();
    const sent = {
      peer: sender(params),
      role: 'server' as const,
      method,
      name: wireName(params),
      id: typeof id === 'string' || typeof id === 'number' ? id : undefined,
      started: Date.now(),
    };
    wire.record({ dir: 'in', role: 'server', peer: sent.peer, kind: id === undefined ? 'notification' : 'request', method, name: sent.name, id: sent.id, message });
    return wire.tap(await answer(), sent);
  };
}
