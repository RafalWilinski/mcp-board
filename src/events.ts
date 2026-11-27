/**
 * MCP Events (extension `io.modelcontextprotocol/events`, SEP-3415).
 *
 * The board's event log is exposed as typed, filterable event streams:
 *
 *   events/list    what can be subscribed to
 *   events/poll    pull events after a cursor
 *   events/stream  push events over the open response (SSE on Streamable HTTP)
 *
 * Every event type takes the same two optional arguments, `channel` and
 * `threadId`. Cursors are positions in the board's log, so a client that
 * reconnects with its last cursor replays exactly what it missed.
 *
 * Webhook delivery (`events/subscribe`) is declined: the spec requires an
 * authenticated principal for it and this server has no authentication.
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { BOARD_EVENT_TYPES, channelContains } from './board.ts';
import type { Board, BoardEvent } from './board.ts';
import { ErrorCode, META_SUBSCRIPTION_ID } from './protocol.ts';

type Json = Record<string, unknown>;

/** Every board event, whatever its type. The UI subscribes to this one. */
export const ACTIVITY_EVENT = 'board.activity';

const DESCRIPTIONS: Record<string, string> = {
  [ACTIVITY_EVENT]: 'Every board event, in order. `data.type` says which kind it is.',
  'channel.created': 'A channel was created.',
  'thread.created': 'A thread (a task or a discussion) was opened.',
  'thread.labeled': 'Labels on a thread were set or removed.',
  'message.posted': 'A message was posted in a thread.',
  'task.ready': 'A task became claimable: it was opened, released, or its last dependency completed.',
  'task.claimed': 'An agent claimed a task and holds its lease.',
  'task.renewed': 'The claimer extended its lease.',
  'task.progress': 'The claimer posted a progress update.',
  'task.question': 'The claimer is blocked on a question.',
  'task.answered': 'A pending question was answered.',
  'task.completed': 'A task was completed.',
  'task.released': 'A claimed task went back to the pool, by choice or because its lease expired.',
  'agent.started': 'A worker agent was started from the board. `data.detail.agent` describes it.',
  'agent.stopped': 'A worker agent started from the board stopped or exited.',
};

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    channel: {
      type: 'string',
      description: 'Only events in this channel or the channels nested under it, e.g. "dev".',
    },
    threadId: { type: 'string', description: 'Only events about this thread.' },
  },
  additionalProperties: false,
};

const PAYLOAD_SCHEMA = {
  type: 'object',
  required: ['type', 'actor', 'channel', 'summary'],
  properties: {
    type: { type: 'string', enum: [...BOARD_EVENT_TYPES] },
    actor: { type: 'string', description: 'Who caused the event. "board" for automatic ones such as lease expiry.' },
    channel: { type: 'string' },
    summary: { type: 'string', description: 'One readable line describing the event.' },
    threadId: { type: 'string' },
    thread: { type: 'object', description: 'The thread as it is after the event, including its task state.' },
    message: { type: 'object', description: 'The message this event added to the thread, if any.' },
    channelRecord: { type: 'object', description: 'The channel, on channel.created.' },
    detail: { type: 'object', description: 'Type-specific extras, e.g. `percent` on task.progress.' },
  },
};

const EVENT_NAMES = [ACTIVITY_EVENT, ...BOARD_EVENT_TYPES];

const MAX_STREAMS = 256;
const DEFAULT_POLL_BATCH = 100;
const MAX_POLL_BATCH = 500;
const POLL_INTERVAL_MS = 2_000;

/** Open `events/stream` requests across the whole process (a server instance lives for one request). */
let openStreams = 0;

export const openEventStreams = () => openStreams;

interface Subscription {
  name: string;
  channel?: string;
  threadId?: string;
  maxAgeMs?: number;
}

function parseSubscription(params: { name: string; arguments?: unknown; maxAgeMs?: unknown }): Subscription {
  if (!EVENT_NAMES.includes(params.name as (typeof EVENT_NAMES)[number])) {
    throw new ProtocolError(ErrorCode.NotFound, `Unknown event: ${params.name}`, { kind: 'event' });
  }
  const args = (params.arguments ?? {}) as Json;
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new ProtocolError(ErrorCode.InvalidParams, '`arguments` must be an object');
  }
  for (const [key, value] of Object.entries(args)) {
    if (key !== 'channel' && key !== 'threadId') {
      throw new ProtocolError(ErrorCode.InvalidParams, `Unknown argument "${key}". Supported: channel, threadId.`);
    }
    if (typeof value !== 'string') throw new ProtocolError(ErrorCode.InvalidParams, `Argument "${key}" must be a string`);
  }
  const maxAgeMs = typeof params.maxAgeMs === 'number' && params.maxAgeMs >= 0 ? params.maxAgeMs : undefined;
  return { name: params.name, channel: args.channel as string | undefined, threadId: args.threadId as string | undefined, maxAgeMs };
}

function matches(subscription: Subscription, event: BoardEvent): boolean {
  if (subscription.name !== ACTIVITY_EVENT && subscription.name !== event.type) return false;
  if (subscription.channel && !channelContains(subscription.channel, event.channel)) return false;
  if (subscription.threadId && subscription.threadId !== event.threadId) return false;
  return true;
}

function freshEnough(subscription: Subscription, event: BoardEvent): boolean {
  return subscription.maxAgeMs === undefined || Date.now() - Date.parse(event.timestamp) <= subscription.maxAgeMs;
}

export function eventData(event: BoardEvent): Json {
  const { seq: _seq, id: _id, timestamp: _timestamp, ...data } = event;
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

function occurrence(event: BoardEvent, name: string): Json {
  return { eventId: event.id, name, timestamp: event.timestamp, data: eventData(event) };
}

/**
 * Resolves a client cursor to a position in the log.
 * `null` or absent means "start from now". A cursor ahead of the log (for
 * example from before a restart of an in-memory board) cannot be honoured, so
 * it restarts from now and reports the gap as `truncated`.
 */
function resolveCursor(board: Board, cursor: unknown): { seq: number; fromNow: boolean; truncated: boolean } {
  if (cursor === null || cursor === undefined) return { seq: board.cursor, fromNow: true, truncated: false };
  if (typeof cursor !== 'string' || !/^\d{1,15}$/.test(cursor)) {
    throw new ProtocolError(ErrorCode.InvalidParams, 'Invalid cursor');
  }
  const seq = Number(cursor);
  if (seq > board.cursor) return { seq: board.cursor, fromNow: true, truncated: true };
  return { seq, fromNow: false, truncated: false };
}

const SubscriptionParams = {
  name: z.string(),
  arguments: z.unknown().optional(),
  cursor: z.unknown().optional(),
  maxAgeMs: z.unknown().optional(),
};
const ListParams = z.looseObject({ cursor: z.string().optional() }).optional();
const PollParams = z.looseObject({ ...SubscriptionParams, maxEvents: z.number().int().positive().optional() });
const StreamParams = z.looseObject({ ...SubscriptionParams, heartbeatMs: z.number().positive().optional() });
const WebhookParams = z.looseObject({ name: z.string() });

export function registerEventMethods(mcp: McpServer, board: Board): void {
  mcp.server.setRequestHandler('events/list', { params: ListParams as unknown as z.ZodType<Json | undefined> }, async () => ({
    events: EVENT_NAMES.map((name) => ({
      name,
      description: DESCRIPTIONS[name],
      delivery: ['poll', 'push'],
      inputSchema: INPUT_SCHEMA,
      payloadSchema: PAYLOAD_SCHEMA,
    })),
  }));

  mcp.server.setRequestHandler('events/poll', { params: PollParams }, async (params) => {
    const subscription = parseSubscription(params);
    const start = resolveCursor(board, params.cursor);
    if (start.fromNow) {
      return { events: [], cursor: String(start.seq), truncated: start.truncated, hasMore: false, nextPollMs: POLL_INTERVAL_MS };
    }
    const { events, truncated } = board.eventsAfter(start.seq);
    const matching = events.filter((event) => matches(subscription, event) && freshEnough(subscription, event));
    const limit = Math.min(params.maxEvents ?? DEFAULT_POLL_BATCH, MAX_POLL_BATCH);
    const batch = matching.slice(0, limit);
    const hasMore = matching.length > batch.length;
    return {
      events: batch.map((event) => occurrence(event, subscription.name)),
      // With more to come, stop at the last event returned. Otherwise skip past everything seen, matching or not.
      cursor: String(hasMore ? batch[batch.length - 1]!.seq : board.cursor),
      truncated,
      hasMore,
      nextPollMs: POLL_INTERVAL_MS,
    };
  });

  mcp.server.setRequestHandler('events/stream', { params: StreamParams }, async (params, ctx) => {
    const subscription = parseSubscription(params);
    const start = resolveCursor(board, params.cursor);
    if (openStreams >= MAX_STREAMS) {
      throw new ProtocolError(ErrorCode.ResourceExhausted, 'Too many open event streams', { limit: 'streams', max: MAX_STREAMS });
    }
    const heartbeatMs = Math.min(60_000, Math.max(1_000, Math.floor(params.heartbeatMs ?? 15_000)));
    const subscriptionId = ctx.mcpReq.id;
    const signal = ctx.mcpReq.signal;

    // Notifications are sent one at a time so they reach the client in log order.
    let queue: Promise<unknown> = Promise.resolve();
    let lastSent = Date.now();
    const send = (method: string, body: Json) => {
      if (signal.aborted) return;
      lastSent = Date.now();
      queue = queue
        .then(() => ctx.mcpReq.notify({ method, params: { ...body, _meta: { [META_SUBSCRIPTION_ID]: subscriptionId } } }))
        .catch(() => undefined);
    };
    const deliver = (event: BoardEvent) => {
      if (!matches(subscription, event)) return;
      send('notifications/events/event', { ...occurrence(event, subscription.name), cursor: String(event.seq) });
    };

    // Everything from here to `subscribe` runs in one tick, so no event can fall between replay and live delivery.
    const replay = start.fromNow ? { events: [], truncated: start.truncated } : board.eventsAfter(start.seq);
    send('notifications/events/active', { cursor: String(start.seq), truncated: replay.truncated, heartbeatMs });
    for (const event of replay.events) if (freshEnough(subscription, event)) deliver(event);
    const unsubscribe = board.subscribe(deliver);

    const heartbeat = setInterval(() => {
      if (Date.now() - lastSent >= heartbeatMs) send('notifications/events/heartbeat', { cursor: String(board.cursor) });
    }, Math.min(heartbeatMs, 1_000));

    openStreams += 1;
    try {
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
    } finally {
      openStreams -= 1;
      clearInterval(heartbeat);
      unsubscribe();
    }
    await queue;
    return { _meta: { [META_SUBSCRIPTION_ID]: subscriptionId } };
  });

  const noWebhooks = async (): Promise<Json> => {
    throw new ProtocolError(
      ErrorCode.Unsupported,
      'Webhook delivery is not offered: it requires an authenticated principal and this server has no authentication. Use events/poll or events/stream.',
      { feature: 'webhook' },
    );
  };
  mcp.server.setRequestHandler('events/subscribe', { params: WebhookParams }, noWebhooks);
  mcp.server.setRequestHandler('events/unsubscribe', { params: WebhookParams }, noWebhooks);
}

/** The methods whose `Mcp-Name` header must equal `params.name` (SEP-3415, Streamable HTTP binding). */
export const EVENT_METHODS_WITH_NAME = new Set(['events/poll', 'events/stream', 'events/subscribe', 'events/unsubscribe']);
