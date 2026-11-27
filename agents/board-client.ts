/**
 * A small client for the board, speaking MCP 2026-07-28 over Streamable HTTP.
 *
 * It covers what an agent needs and nothing else: calling tools, following a
 * long-running call through MCP Tasks, and receiving board activity through
 * MCP Events.
 */

type Json = Record<string, any>;

const TASKS = 'io.modelcontextprotocol/tasks';
const EVENTS = 'io.modelcontextprotocol/events';
const PROTOCOL = '2026-07-28';

export class BoardError extends Error {}

export interface BoardEventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  cursor?: string;
  data: Json;
}

export class BoardClient {
  private nextId = 1;
  readonly url: string;
  readonly name: string;

  constructor(url: string, name: string) {
    this.url = url;
    this.name = name;
  }

  /** Calls a board tool and returns its structured result. A tool that answers with a task is followed to its end. */
  async tool(name: string, args: Json = {}, signal?: AbortSignal): Promise<Json> {
    let result = await this.rpc('tools/call', { name, arguments: args }, name, signal);
    if (result.resultType === 'task') result = await this.settle(result as Json & { taskId: string }, signal);
    if (result.isError) throw new BoardError(result.content?.find((c: Json) => c.type === 'text')?.text ?? `${name} failed`);
    return result.structuredContent ?? {};
  }

  /** The current end of the board's event log. Subscribe from here to see only what happens next. */
  async cursor(): Promise<string> {
    return (await this.rpc('events/poll', { name: 'board.activity', cursor: null }, 'board.activity')).cursor;
  }

  /** Board events as they happen, from `cursor` on. Ends when `signal` aborts or the server closes the stream. */
  async *events(name: string, args: Json, cursor: string | null, signal?: AbortSignal): AsyncGenerator<BoardEventOccurrence> {
    const response = await this.post('events/stream', { name, arguments: args, cursor, heartbeatMs: 15_000 }, name, signal);
    for await (const frame of frames(response, signal)) {
      if (frame.error) throw new BoardError(frame.error.message);
      if (frame.method === 'notifications/events/event') yield frame.params as BoardEventOccurrence;
      if (frame.method === 'notifications/events/terminated' || 'result' in frame) return;
    }
  }

  /**
   * Waits for an MCP task: listens for pushed status notifications, and falls
   * back to polling `tasks/get` if the stream drops. Aborting cancels the task.
   */
  private async settle(created: Json & { taskId: string }, signal?: AbortSignal): Promise<Json> {
    const { taskId } = created;
    const finish = (task: Json): Json | undefined => {
      if (task.status === 'completed') return task.result;
      if (task.status === 'failed') throw new BoardError(task.error?.message ?? 'The task failed');
      if (task.status === 'cancelled') throw new BoardError('The task was cancelled');
      return undefined;
    };
    try {
      const response = await this.post('subscriptions/listen', { notifications: { taskIds: [taskId] } }, undefined, signal);
      for await (const frame of frames(response, signal)) {
        if (frame.method !== 'notifications/tasks') continue;
        const done = finish(frame.params);
        if (done) return done;
      }
      for (;;) {
        const done = finish(await this.rpc('tasks/get', { taskId }, taskId, signal));
        if (done) return done;
        await new Promise((resolve) => setTimeout(resolve, created.pollIntervalMs ?? 2_000));
      }
    } catch (error) {
      if (signal?.aborted) await this.rpc('tasks/cancel', { taskId }, taskId).catch(() => undefined);
      throw error;
    }
  }

  private async rpc(method: string, params: Json, name?: string, signal?: AbortSignal): Promise<Json> {
    const response = await this.post(method, params, name, signal);
    let message: Json | undefined;
    if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for await (const frame of frames(response, signal)) if ('result' in frame || 'error' in frame) message = frame;
    } else {
      message = (await response.json()) as Json;
    }
    if (!message) throw new BoardError(`No response to ${method}`);
    if (message.error) throw new BoardError(message.error.message);
    return message.result;
  }

  private post(method: string, params: Json, name?: string, signal?: AbortSignal): Promise<Response> {
    return fetch(this.url, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': PROTOCOL,
        'Mcp-Method': method,
        ...(name ? { 'Mcp-Name': name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: this.nextId++,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: this.name, version: '0.1.0' },
            'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS]: {}, [EVENTS]: {} } },
          },
        },
      }),
    });
  }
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
