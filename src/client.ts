/**
 * A small MCP client for protocol revision 2026-07-28 over Streamable HTTP.
 *
 * It covers what the pieces of this project need from each other: calling a
 * tool, following a long-running call through MCP Tasks (including answering
 * its input requests and cancelling it), and receiving MCP Events.
 *
 * Agents use it to talk to the board, and the board uses it to talk to agents.
 */

type Json = Record<string, any>;

const TASKS = 'io.modelcontextprotocol/tasks';
const EVENTS = 'io.modelcontextprotocol/events';
const PROTOCOL = '2026-07-28';

export class McpError extends Error {
  code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = 'McpError';
    this.code = code;
  }
}

export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  cursor?: string;
  data: Json;
}

export interface CallOptions {
  signal?: AbortSignal;
  /** Called with every state of the MCP task behind the call, starting with its creation. */
  onTask?: (task: Json) => void;
}

/** One message this client sent or received, for anyone who wants to watch the wire. */
export interface WireTap {
  dir: 'in' | 'out';
  kind: 'request' | 'result' | 'error' | 'notification';
  method?: string;
  name?: string;
  id?: number;
  ms?: number;
  stream?: boolean;
  message: Json;
}

/** A request this client has sent and is reading the answer to. */
interface Sent {
  response: Response;
  method: string;
  name?: string;
  id: number;
  started: number;
}

export class McpClient {
  private nextId = 1;
  readonly url: string;
  readonly name: string;
  private capabilities: Json;
  private tap?: (message: WireTap) => void;

  /**
   * `capabilities` are added to the Tasks and Events extensions this client always declares, e.g. `{ elicitation: {} }`.
   * `tap` is told about every message that goes out or comes back.
   */
  constructor(url: string, name: string, capabilities: Json = {}, tap?: (message: WireTap) => void) {
    this.url = url;
    this.name = name;
    this.capabilities = { ...capabilities, extensions: { [TASKS]: {}, [EVENTS]: {}, ...capabilities.extensions } };
    this.tap = tap;
  }

  /** What the server is and which extensions it supports. */
  discover(signal?: AbortSignal): Promise<Json> {
    return this.rpc('server/discover', {}, undefined, signal);
  }

  async listTools(signal?: AbortSignal): Promise<Json[]> {
    return (await this.rpc('tools/list', {}, undefined, signal)).tools ?? [];
  }

  /** Calls a tool and returns its result as sent. A tool that answers with a task is followed to its end. */
  async callTool(name: string, args: Json = {}, options: CallOptions = {}): Promise<Json> {
    // The request itself is never abandoned midway: if it answers with a task, that task has to be cancelled,
    // and only the answer says which one it is. Aborting stops the wait for it, not the request.
    const call = this.rpc('tools/call', { name, arguments: args }, name);
    const { signal } = options;
    let result: Json;
    if (!signal) {
      result = await call;
    } else {
      let onAbort = () => {};
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new McpError('Aborted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        result = await Promise.race([call, aborted]);
      } catch (error) {
        if (signal.aborted) {
          void call.then((late) => (late.resultType === 'task' ? this.cancelTask(late.taskId) : undefined)).catch(() => undefined);
        }
        throw error;
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    }
    return result.resultType === 'task' ? this.settle(result as Json & { taskId: string }, options) : result;
  }

  /** Calls a tool and returns its structured result, throwing if the tool reports an error. */
  async tool(name: string, args: Json = {}, signal?: AbortSignal): Promise<Json> {
    const result = await this.callTool(name, args, { signal });
    if (result.isError) throw new McpError(textOf(result) || `${name} failed`);
    return result.structuredContent ?? {};
  }

  /** Answers input requests of a task that is waiting on them. */
  updateTask(taskId: string, inputResponses: Json): Promise<Json> {
    return this.rpc('tasks/update', { taskId, inputResponses }, taskId);
  }

  cancelTask(taskId: string): Promise<Json> {
    return this.rpc('tasks/cancel', { taskId }, taskId);
  }

  /** The current end of a server's event log. Subscribe from here to see only what happens next. */
  async cursor(name: string): Promise<string> {
    return (await this.rpc('events/poll', { name, cursor: null }, name)).cursor;
  }

  /** Events as they happen, from `cursor` on. Ends when `signal` aborts or the server closes the stream. */
  async *events(name: string, args: Json, cursor: string | null, signal?: AbortSignal): AsyncGenerator<EventOccurrence> {
    const sent = await this.post('events/stream', { name, arguments: args, cursor, heartbeatMs: 15_000 }, name, signal);
    for await (const frame of this.incoming(sent, signal)) {
      if (frame.error) throw new McpError(frame.error.message, frame.error.code);
      if (frame.method === 'notifications/events/event') yield frame.params as EventOccurrence;
      if (frame.method === 'notifications/events/terminated' || 'result' in frame) return;
    }
  }

  /**
   * Waits for an MCP task: listens for pushed status notifications, and falls
   * back to polling `tasks/get` if the stream drops. Aborting cancels the task.
   */
  private async settle(created: Json & { taskId: string }, { signal, onTask }: CallOptions): Promise<Json> {
    const { taskId } = created;
    const step = (task: Json): Json | undefined => {
      onTask?.(task);
      if (task.status === 'completed') return task.result;
      if (task.status === 'failed') throw new McpError(task.error?.message ?? 'The task failed', task.error?.code);
      if (task.status === 'cancelled') throw new McpError('The task was cancelled');
      return undefined;
    };
    try {
      onTask?.(created);
      const sent = await this.post('subscriptions/listen', { notifications: { taskIds: [taskId] } }, undefined, signal);
      for await (const frame of this.incoming(sent, signal)) {
        if (frame.method !== 'notifications/tasks') continue;
        const done = step(frame.params);
        if (done) return done;
      }
      for (;;) {
        if (signal?.aborted) throw new McpError('Aborted');
        const done = step(await this.rpc('tasks/get', { taskId }, taskId, signal));
        if (done) return done;
        await new Promise((resolve) => setTimeout(resolve, created.pollIntervalMs ?? 2_000));
      }
    } catch (error) {
      if (signal?.aborted) await this.cancelTask(taskId).catch(() => undefined);
      throw error;
    }
  }

  private async rpc(method: string, params: Json, name?: string, signal?: AbortSignal): Promise<Json> {
    const sent = await this.post(method, params, name, signal);
    let message: Json | undefined;
    for await (const frame of this.incoming(sent, signal)) if ('result' in frame || 'error' in frame) message = frame;
    if (!message) throw new McpError(`No response to ${method}`);
    if (message.error) throw new McpError(message.error.message, message.error.code);
    return message.result;
  }

  /** The messages that answer a request, each one shown to the tap as it arrives. */
  private async *incoming(sent: Sent, signal?: AbortSignal): AsyncGenerator<Json> {
    const stream = (sent.response.headers.get('content-type') ?? '').includes('text/event-stream');
    for await (const frame of frames(sent.response, signal)) {
      if (typeof frame.method === 'string') {
        this.tap?.({ dir: 'in', kind: 'notification', method: frame.method, name: frame.params?.name ?? frame.params?.taskId, stream, message: frame });
      } else if ('result' in frame || 'error' in frame) {
        this.tap?.({ dir: 'in', kind: 'error' in frame ? 'error' : 'result', method: sent.method, name: sent.name, id: sent.id, ms: Date.now() - sent.started, stream, message: frame });
      }
      yield frame;
    }
  }

  private async post(method: string, params: Json, name?: string, signal?: AbortSignal): Promise<Sent> {
    const id = this.nextId++;
    const message = {
      jsonrpc: '2.0',
      id,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': PROTOCOL,
          'io.modelcontextprotocol/clientInfo': { name: this.name, version: '0.1.0' },
          'io.modelcontextprotocol/clientCapabilities': this.capabilities,
        },
      },
    };
    this.tap?.({ dir: 'out', kind: 'request', method, name: name ?? params.name ?? params.taskId, id, message });
    const started = Date.now();
    const response = await fetch(this.url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL,
        'Mcp-Method': method,
        ...(name ? { 'Mcp-Name': name } : {}),
      },
      body: JSON.stringify(message),
    });
    return { response, method, name, id, started };
  }
}

/** The text of a tool result. */
export function textOf(result: Json): string {
  return (result.content ?? [])
    .filter((block: Json) => block.type === 'text')
    .map((block: Json) => block.text)
    .join('\n')
    .trim();
}

/** The JSON-RPC messages carried by a Server-Sent Events response. */
async function* frames(response: Response, signal?: AbortSignal): AsyncGenerator<Json> {
  if (!response.body) return;
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    yield (await response.json()) as Json;
    return;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += value;
      for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
        const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data: '));
        buffer = buffer.slice(end + 2);
        if (data) yield JSON.parse(data.slice(6)) as Json;
      }
    }
  } catch (error) {
    if (!signal?.aborted) throw error;
  } finally {
    reader.cancel().catch(() => undefined);
  }
}
