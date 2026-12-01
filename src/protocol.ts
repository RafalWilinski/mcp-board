/**
 * Names, error codes and small helpers shared by the MCP Tasks and MCP Events
 * implementations. Both are official extensions to protocol revision
 * 2026-07-28; `@modelcontextprotocol/server` ships no server-side helper for
 * either one yet, so the wire shapes are implemented here against the specs:
 *
 *   Tasks   https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks.html
 *   Events  https://github.com/modelcontextprotocol/ext-events (SEP-3415)
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type { ServerContext } from '@modelcontextprotocol/server';

export const PROTOCOL_VERSION = '2026-07-28';

export const EXT_TASKS = 'io.modelcontextprotocol/tasks';
export const EXT_EVENTS = 'io.modelcontextprotocol/events';
/** MCP Apps: a client that declares it can show the board's page. */
export const EXT_APPS = 'io.modelcontextprotocol/ui';

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_SUBSCRIPTION_ID = 'io.modelcontextprotocol/subscriptionId';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

/**
 * A 2025-era client gives its name once, in `initialize`, and the board keeps no session to remember it by. The stdio
 * bridge, which sees the whole session, repeats the name in this header, URI-encoded.
 */
export const CLIENT_NAME_HEADER = 'board-client-name';

export const ErrorCode = {
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  HeaderMismatch: -32020,
  MissingRequiredClientCapability: -32021,
  /** Events extension codes (SEP-3415). */
  NotFound: -32023,
  Forbidden: -32024,
  ResourceExhausted: -32025,
  Unsupported: -32026,
} as const;

export const SERVER_INFO = { name: 'runlayer-board', title: 'Board', version: '0.1.0' };

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The per-request envelope a 2026-07-28 client sends in `params._meta`. Empty for 2025-era clients. */
export interface ClientEnvelope {
  clientName?: string;
  capabilities: Json;
}

export function readEnvelope(meta: unknown): ClientEnvelope {
  if (!isObject(meta)) return { capabilities: {} };
  const info = meta[META_CLIENT_INFO];
  const capabilities = meta[META_CLIENT_CAPABILITIES];
  return {
    clientName: isObject(info) && typeof info.name === 'string' ? info.name : undefined,
    capabilities: isObject(capabilities) ? capabilities : {},
  };
}

export function envelopeOf(ctx: ServerContext): ClientEnvelope {
  return readEnvelope(ctx.mcpReq.envelope);
}

export function declaresExtension(envelope: ClientEnvelope, extension: string): boolean {
  const extensions = envelope.capabilities.extensions;
  return isObject(extensions) && isObject(extensions[extension]);
}

/** Form-mode elicitation: an empty `elicitation: {}` means form support, per the core spec. */
export function supportsFormElicitation(envelope: ClientEnvelope): boolean {
  const elicitation = envelope.capabilities.elicitation;
  if (!isObject(elicitation)) return false;
  return Object.keys(elicitation).length === 0 || isObject(elicitation.form);
}

export function missingCapability(extension: string): ProtocolError {
  return new ProtocolError(ErrorCode.MissingRequiredClientCapability, 'Missing required client capability', {
    requiredCapabilities: { extensions: { [extension]: {} } },
  });
}

export function jsonRpcError(id: unknown, code: number, message: string, data?: unknown, status = 200): Response {
  return Response.json(
    { jsonrpc: '2.0', id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } },
    { status },
  );
}

/** A Server-Sent Events response that carries JSON-RPC messages, as Streamable HTTP does. */
export function sseResponse(start: (stream: SseStream) => void, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const closers: Array<() => void> = [];

  const stream: SseStream = {
    get closed() {
      return closed;
    },
    send(message) {
      if (closed) return;
      try {
        controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...message })}\n\n`));
      } catch {
        stream.close();
      }
    },
    comment(text) {
      if (closed) return;
      try {
        controller.enqueue(encoder.encode(`: ${text}\n\n`));
      } catch {
        stream.close();
      }
    },
    onClose(fn) {
      if (closed) fn();
      else closers.push(fn);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const fn of closers.splice(0)) fn();
      try {
        controller.close();
      } catch {
        // already closed by the client
      }
    },
  };

  const readable = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      start(stream);
    },
    cancel() {
      stream.close();
    },
  });

  if (signal) {
    if (signal.aborted) stream.close();
    else {
      const onAbort = () => stream.close();
      signal.addEventListener('abort', onAbort, { once: true });
      stream.onClose(() => signal.removeEventListener('abort', onAbort));
    }
  }

  return new Response(readable, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

export interface SseStream {
  readonly closed: boolean;
  send(message: Json): void;
  comment(text: string): void;
  onClose(fn: () => void): void;
  close(): void;
}
