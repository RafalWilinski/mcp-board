/**
 * MCP Events (extension `io.modelcontextprotocol/events`, SEP-3415), for any
 * server that keeps an ordered log.
 *
 *   events/list    what can be subscribed to
 *   events/poll    pull events after a cursor
 *   events/stream  push events over the open response (SSE on Streamable HTTP)
 *
 * A server supplies a feed (the log) and a catalog (its event types and how a
 * subscription's arguments filter them). Cursors are positions in the log, so
 * a client that reconnects with its last cursor replays exactly what it missed.
 *
 * The board serves its activity this way, and so does every agent built with
 * `agents/agent-server.ts`.
 *
 * Webhook delivery (`events/subscribe`) is declined: the spec requires an
 * authenticated principal for it and these servers have no authentication.
 */
import { ProtocolError } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { ErrorCode, META_SUBSCRIPTION_ID } from './protocol.ts';

type Json = Record<string, unknown>;

export interface EventRecord {
  seq: number;
  id: string;
  timestamp: string;
}

/** An ordered log that can be read from a position and followed live. */
export interface EventFeed<E extends EventRecord> {
  readonly cursor: number;
  /** Events after `seq`. `truncated` is true when some of them have already left the log. */
  eventsAfter(seq: number): { events: E[]; truncated: boolean };
  subscribe(listener: (event: E) => void): () => void;
}

/** What a server offers for subscription. */
export interface EventCatalog<E extends EventRecord> {
  types: Array<{ name: string; description: string }>;
  /** JSON Schema of the subscription arguments. Every argument is a string. */
  inputSchema: Json & { properties: Record<string, unknown> };
  /** JSON Schema of an occurrence's `data`. */
  payloadSchema: Json;
  /** Whether `event` belongs to a subscription to `name` with these arguments. */
  matches(name: string, args: Record<string, string>, event: E): boolean;
  /** The occurrence's `data`. */
  data(event: E): Json;
}

/** A feed held in memory, for servers whose log is nothing more than this. */
export class MemoryFeed<E extends EventRecord> implements EventFeed<E> {
  private log: E[] = [];
  private seq = 0;
  private listeners = new Set<(event: E) => void>();
  private limit: number;

  constructor(limit = 2_000) {
    this.limit = limit;
  }

  get cursor(): number {
    return this.seq;
  }

  append(event: Omit<E, keyof EventRecord>): E {
    this.seq += 1;
    const full = { ...event, seq: this.seq, id: `evt_${String(this.seq).padStart(6, '0')}`, timestamp: new Date().toISOString() } as E;
    this.log.push(full);
    if (this.log.length > this.limit) this.log.splice(0, this.log.length - this.limit);
    for (const listener of [...this.listeners]) listener(full);
    return full;
  }

  eventsAfter(seq: number): { events: E[]; truncated: boolean } {
    const oldest = this.log[0]?.seq ?? this.seq + 1;
    return { events: this.log.filter((event) => event.seq > seq), truncated: seq < oldest - 1 };
  }

  subscribe(listener: (event: E) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const MAX_STREAMS = 256;
const DEFAULT_POLL_BATCH = 100;
const MAX_POLL_BATCH = 500;
const POLL_INTERVAL_MS = 2_000;

/** Open `events/stream` requests across the whole process (a server instance lives for one request). */
let openStreams = 0;

export const openEventStreams = () => openStreams;

interface Subscription {
  name: string;
  args: Record<string, string>;
  maxAgeMs?: number;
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

export function registerEventMethods<E extends EventRecord>(mcp: McpServer, feed: EventFeed<E>, catalog: EventCatalog<E>): void {
  const names = new Set(catalog.types.map((type) => type.name));
  const allowed = Object.keys(catalog.inputSchema.properties);

  const parse = (params: { name: string; arguments?: unknown; maxAgeMs?: unknown }): Subscription => {
    if (!names.has(params.name)) throw new ProtocolError(ErrorCode.NotFound, `Unknown event: ${params.name}`, { kind: 'event' });
    const args = params.arguments ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw new ProtocolError(ErrorCode.InvalidParams, '`arguments` must be an object');
    }
    for (const [key, value] of Object.entries(args)) {
      if (!allowed.includes(key)) {
        throw new ProtocolError(ErrorCode.InvalidParams, `Unknown argument "${key}". Supported: ${allowed.join(', ') || 'none'}.`);
      }
      if (typeof value !== 'string') throw new ProtocolError(ErrorCode.InvalidParams, `Argument "${key}" must be a string`);
    }
    const maxAgeMs = typeof params.maxAgeMs === 'number' && params.maxAgeMs >= 0 ? params.maxAgeMs : undefined;
    return { name: params.name, args: args as Record<string, string>, maxAgeMs };
  };
  const matches = (subscription: Subscription, event: E) => catalog.matches(subscription.name, subscription.args, event);
  const freshEnough = (subscription: Subscription, event: E) =>
    subscription.maxAgeMs === undefined || Date.now() - Date.parse(event.timestamp) <= subscription.maxAgeMs;
  const occurrence = (event: E, name: string): Json => ({ eventId: event.id, name, timestamp: event.timestamp, data: catalog.data(event) });

  /**
   * Resolves a client cursor to a position in the log.
   * `null` or absent means "start from now". A cursor ahead of the log (for
   * example from before a restart of an in-memory log) cannot be honoured, so
   * it restarts from now and reports the gap as `truncated`.
   */
  const resolveCursor = (cursor: unknown): { seq: number; fromNow: boolean; truncated: boolean } => {
    if (cursor === null || cursor === undefined) return { seq: feed.cursor, fromNow: true, truncated: false };
    if (typeof cursor !== 'string' || !/^\d{1,15}$/.test(cursor)) throw new ProtocolError(ErrorCode.InvalidParams, 'Invalid cursor');
    const seq = Number(cursor);
    if (seq > feed.cursor) return { seq: feed.cursor, fromNow: true, truncated: true };
    return { seq, fromNow: false, truncated: false };
  };

  mcp.server.setRequestHandler('events/list', { params: ListParams as unknown as z.ZodType<Json | undefined> }, async () => ({
    events: catalog.types.map((type) => ({
      name: type.name,
      description: type.description,
      delivery: ['poll', 'push'],
      inputSchema: catalog.inputSchema,
      payloadSchema: catalog.payloadSchema,
    })),
  }));

  mcp.server.setRequestHandler('events/poll', { params: PollParams }, async (params) => {
    const subscription = parse(params);
    const start = resolveCursor(params.cursor);
    if (start.fromNow) {
      return { events: [], cursor: String(start.seq), truncated: start.truncated, hasMore: false, nextPollMs: POLL_INTERVAL_MS };
    }
    const { events, truncated } = feed.eventsAfter(start.seq);
    const matching = events.filter((event) => matches(subscription, event) && freshEnough(subscription, event));
    const limit = Math.min(params.maxEvents ?? DEFAULT_POLL_BATCH, MAX_POLL_BATCH);
    const batch = matching.slice(0, limit);
    const hasMore = matching.length > batch.length;
    return {
      events: batch.map((event) => occurrence(event, subscription.name)),
      // With more to come, stop at the last event returned. Otherwise skip past everything seen, matching or not.
      cursor: String(hasMore ? batch[batch.length - 1]!.seq : feed.cursor),
      truncated,
      hasMore,
      nextPollMs: POLL_INTERVAL_MS,
    };
  });

  mcp.server.setRequestHandler('events/stream', { params: StreamParams }, async (params, ctx) => {
    const subscription = parse(params);
    const start = resolveCursor(params.cursor);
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
    const deliver = (event: E) => {
      if (!matches(subscription, event)) return;
      send('notifications/events/event', { ...occurrence(event, subscription.name), cursor: String(event.seq) });
    };

    // Everything from here to `subscribe` runs in one tick, so no event can fall between replay and live delivery.
    const replay = start.fromNow ? { events: [], truncated: start.truncated } : feed.eventsAfter(start.seq);
    send('notifications/events/active', { cursor: String(start.seq), truncated: replay.truncated, heartbeatMs });
    for (const event of replay.events) if (freshEnough(subscription, event)) deliver(event);
    const unsubscribe = feed.subscribe(deliver);

    const heartbeat = setInterval(() => {
      if (Date.now() - lastSent >= heartbeatMs) send('notifications/events/heartbeat', { cursor: String(feed.cursor) });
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
