/**
 * The wire log: every JSON-RPC message the board receives or sends, in order.
 *
 * The board is an MCP server to its clients and an MCP client to its agents,
 * so both directions and both roles end up here: requests, their results and
 * errors, and the notifications that travel over open streams. It is what the
 * UI's wire log shows, and it is kept in memory only.
 *
 * One thing is left out of it. MCP server configs pass through here on their
 * way to an agent, and they can hold credentials, while the log can be read by
 * any client. So wherever a message carries `mcpServers` or `addMcpServers`,
 * the log keeps the servers' names and nothing else.
 */

export interface WireEntry {
  seq: number;
  at: string;
  /** `in`: the board received it. `out`: the board sent it. */
  dir: 'in' | 'out';
  /** Which side of the connection the board was on. */
  role: 'server' | 'client';
  /** Who was on the other end: a client's name, or an agent's. */
  peer: string;
  kind: 'request' | 'result' | 'error' | 'notification';
  /** The method. For a result or an error, the method of the request it answers. */
  method?: string;
  /** The tool, event or task the message is about, when it names one. */
  name?: string;
  id?: string | number;
  /** For a result or an error: how long the request took. */
  ms?: number;
  /** True when the message travelled over an open event stream rather than as a plain response. */
  stream?: boolean;
  /** The message itself, with very long strings and lists shortened. */
  message: unknown;
}

export type WireRecord = Omit<WireEntry, 'seq' | 'at' | 'message'> & { message: unknown };

/** What a tapped response needs to know about the request it answers. */
export interface WireRequest {
  peer: string;
  role: WireEntry['role'];
  method?: string;
  name?: string;
  id?: string | number;
  started: number;
}

const KEEP = 1500;
const MAX_STRING = 600;
const MAX_ITEMS = 40;
const MAX_DEPTH = 10;

/** A copy that is safe to keep and to send to a browser: a page of HTML or a long list does not belong in a log line. */
function compact(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… (+${value.length - MAX_STRING} characters)` : value;
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '…';
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((item) => compact(item, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `… (+${value.length - MAX_ITEMS} more)`] : items;
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, CONFIG_KEYS.has(key) ? withoutConfigs(item) : compact(item, depth + 1)]));
}

/** Fields that carry MCP server configs: in tool arguments, and in the answer to a check of servers that were given. */
const CONFIG_KEYS = new Set(['mcpServers', 'addMcpServers']);
const NOT_KEPT = '(not kept in the log: MCP server configs can hold credentials)';

/** Server configs with everything but the servers' names taken out. A list is the public summary of them, and is kept. */
function withoutConfigs(value: unknown): unknown {
  if (Array.isArray(value)) return compact(value);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).slice(0, MAX_ITEMS).map((name) => [name, NOT_KEPT]));
  return value === undefined || value === null ? value : NOT_KEPT;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The tool, event or task a set of params is about. */
export function wireName(params: unknown): string | undefined {
  if (!isObject(params)) return undefined;
  for (const key of ['name', 'taskId', 'uri']) if (typeof params[key] === 'string') return params[key] as string;
  return undefined;
}

export class WireLog {
  private entries: WireEntry[] = [];
  private seq = 0;
  private listeners = new Set<() => void>();

  get cursor(): number {
    return this.seq;
  }

  record(record: WireRecord): void {
    this.entries.push({ ...record, seq: ++this.seq, at: new Date().toISOString(), message: compact(record.message) });
    if (this.entries.length > KEEP) this.entries.splice(0, this.entries.length - KEEP);
    for (const listener of [...this.listeners]) listener();
  }

  /** A message that came back, or arrived on a stream, in answer to `request`. */
  answer(request: WireRequest, message: unknown, dir: WireEntry['dir'], stream: boolean): void {
    if (!isObject(message)) return;
    const base = { dir, role: request.role, peer: request.peer, stream, message };
    if (typeof message.method === 'string') {
      this.record({ ...base, kind: 'notification', method: message.method, name: wireName(message.params) });
    } else if ('result' in message || 'error' in message) {
      this.record({
        ...base,
        kind: 'error' in message ? 'error' : 'result',
        method: request.method,
        name: request.name,
        id: request.id,
        ms: Date.now() - request.started,
      });
    }
  }

  /**
   * Records what a response carries without getting in its way. A plain JSON
   * response is read from a copy. An event stream is passed through untouched
   * while each message on it is read as it goes by.
   */
  tap(response: Response, request: WireRequest): Response {
    const type = response.headers.get('content-type') ?? '';
    if (type.includes('text/event-stream') && response.body) {
      const decoder = new TextDecoder();
      let buffer = '';
      const through = new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          controller.enqueue(chunk);
          buffer += decoder.decode(chunk, { stream: true });
          for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
            const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data: '));
            buffer = buffer.slice(end + 2);
            if (!data) continue;
            try {
              this.answer(request, JSON.parse(data.slice(6)), 'out', true);
            } catch { /* not ours to judge: the client gets the bytes either way */ }
          }
        },
      });
      return new Response(response.body.pipeThrough(through), { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    if (type.includes('json')) {
      void response.clone().json().then((message) => this.answer(request, message, 'out', false)).catch(() => undefined);
    }
    return response;
  }

  /** Entries after `cursor`, oldest first. `truncated` means some were dropped before they could be read. */
  after(cursor: number, limit = 400): { entries: WireEntry[]; cursor: number; truncated: boolean } {
    const fresh = this.entries.filter((entry) => entry.seq > cursor);
    const oldest = this.entries[0]?.seq ?? this.seq + 1;
    return { entries: fresh.slice(-limit), cursor: this.seq, truncated: cursor < oldest - 1 && cursor > 0 ? true : fresh.length > limit };
  }

  /** The most recent messages exchanged with one peer. */
  withPeer(peer: string, limit = 60): WireEntry[] {
    const mine = this.entries.filter((entry) => entry.peer === peer);
    return mine.slice(-limit);
  }

  /** The most recent entries, for a reader that is just arriving. */
  recent(limit = 300): { entries: WireEntry[]; cursor: number; truncated: boolean } {
    return { entries: this.entries.slice(-limit), cursor: this.seq, truncated: false };
  }

  /** Resolves when something is recorded, or after `ms`, or when `signal` aborts. */
  wait(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.listeners.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.listeners.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
