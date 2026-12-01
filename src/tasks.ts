/**
 * MCP Tasks (extension `io.modelcontextprotocol/tasks`, revision 2026-07-28).
 *
 * A tool call that would block for a long time (waiting for a task to become
 * claimable, waiting for another agent to finish) answers immediately with a
 * `CreateTaskResult` (`resultType: "task"`). The caller then polls `tasks/get`,
 * answers questions with `tasks/update`, gives up with `tasks/cancel`, or
 * opens `subscriptions/listen` with `taskIds` to have `notifications/tasks`
 * pushed to it.
 *
 * Task ids are unguessable and there is no way to list them, as the spec
 * requires, so holding an id is what lets a caller read or cancel a task.
 */
import { randomUUID } from 'node:crypto';
import { ProtocolError } from '@modelcontextprotocol/server';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
  ErrorCode,
  EXT_TASKS,
  META_SERVER_INFO,
  META_SUBSCRIPTION_ID,
  SERVER_INFO,
  declaresExtension,
  envelopeOf,
  jsonRpcError,
  missingCapability,
  readEnvelope,
  sseResponse,
} from './protocol.ts';

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

type Json = Record<string, unknown>;

/** The flat task object used by `tasks/get` and `notifications/tasks`. */
export interface DetailedTask {
  taskId: string;
  status: McpTaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  /** Present when `status` is `completed`: the result the original request would have returned. */
  result?: Json;
  /** Present when `status` is `failed`: the JSON-RPC error. */
  error?: { code: number; message: string; data?: unknown };
  /** Present when `status` is `input_required`. */
  inputRequests?: Record<string, Json>;
}

export interface TaskHooks {
  /** Called once when the requester cancels. Stop the underlying work here. */
  onCancel?: () => void;
  /** Called for each response to an outstanding input request. */
  onInput?: (key: string, response: unknown) => void;
}

export interface TaskHandle {
  readonly taskId: string;
  readonly settled: boolean;
  /** The `CreateTaskResult` to return from the tool call. */
  createResult(): Json;
  setStatus(message: string): void;
  /** Moves the task to `input_required` with exactly these outstanding requests. */
  requireInput(requests: Record<string, Json>, message?: string): void;
  /** Back to `working` with no outstanding requests. */
  resume(message?: string): void;
  /** Finishes the task with the result the original request would have returned. */
  complete(result: Json, statusMessage?: string): void;
  fail(error: { code: number; message: string; data?: unknown }): void;
}

interface TaskRecord {
  task: DetailedTask;
  hooks: TaskHooks;
  expiresAt: number;
}

const isTerminal = (status: McpTaskStatus) => status === 'completed' || status === 'failed' || status === 'cancelled';

export class TaskStore {
  private records = new Map<string, TaskRecord>();
  private listeners = new Set<(task: DetailedTask) => void>();
  private sweeper: NodeJS.Timeout;

  constructor() {
    this.sweeper = setInterval(() => this.expire(), 5_000);
    this.sweeper.unref();
  }

  close(): void {
    clearInterval(this.sweeper);
  }

  create(options: { ttlMs: number; pollIntervalMs?: number; statusMessage?: string } & TaskHooks): TaskHandle {
    const at = new Date().toISOString();
    const record: TaskRecord = {
      task: {
        taskId: randomUUID(),
        status: 'working',
        statusMessage: options.statusMessage,
        createdAt: at,
        lastUpdatedAt: at,
        ttlMs: options.ttlMs,
        pollIntervalMs: options.pollIntervalMs ?? 2_000,
      },
      hooks: { onCancel: options.onCancel, onInput: options.onInput },
      expiresAt: Date.now() + options.ttlMs,
    };
    this.records.set(record.task.taskId, record);

    const change = (patch: Partial<DetailedTask>) => {
      if (isTerminal(record.task.status)) return;
      const next = { ...record.task, ...patch };
      // Callers re-state the current status freely; only a real change is published.
      if (JSON.stringify(next) === JSON.stringify(record.task)) return;
      record.task = { ...next, lastUpdatedAt: new Date().toISOString() };
      this.publish(record.task);
    };

    return {
      taskId: record.task.taskId,
      get settled() {
        return isTerminal(record.task.status);
      },
      createResult: () => {
        const { result: _result, error: _error, inputRequests: _inputRequests, ...seed } = record.task;
        return { resultType: 'task', ...seed };
      },
      setStatus: (statusMessage) => change({ statusMessage }),
      requireInput: (inputRequests, statusMessage) =>
        change({ status: 'input_required', inputRequests, statusMessage: statusMessage ?? record.task.statusMessage }),
      resume: (statusMessage) =>
        change({ status: 'working', inputRequests: undefined, statusMessage: statusMessage ?? record.task.statusMessage }),
      // The embedded result is a complete wire result in its own right, so it carries its own `resultType`.
      complete: (result, statusMessage) =>
        change({ status: 'completed', statusMessage, result: { resultType: 'complete', ...result }, inputRequests: undefined }),
      fail: (error) => change({ status: 'failed', error, inputRequests: undefined }),
    };
  }

  get(taskId: string): DetailedTask | undefined {
    return this.records.get(taskId)?.task;
  }

  /** Routes `tasks/update` responses to the task. Keys that are not outstanding are ignored, as the spec asks. */
  update(taskId: string, inputResponses: Record<string, unknown>): boolean {
    const record = this.records.get(taskId);
    if (!record) return false;
    const outstanding = record.task.inputRequests ?? {};
    for (const [key, response] of Object.entries(inputResponses)) {
      if (key in outstanding) record.hooks.onInput?.(key, response);
    }
    return true;
  }

  /** Cancellation is cooperative: the task is marked cancelled and the owner's `onCancel` runs. */
  cancel(taskId: string): boolean {
    const record = this.records.get(taskId);
    if (!record) return false;
    if (isTerminal(record.task.status)) return true;
    record.task = {
      ...record.task,
      status: 'cancelled',
      statusMessage: 'Cancelled by the requester',
      inputRequests: undefined,
      lastUpdatedAt: new Date().toISOString(),
    };
    this.publish(record.task);
    record.hooks.onCancel?.();
    return true;
  }

  subscribe(listener: (task: DetailedTask) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private publish(task: DetailedTask): void {
    for (const listener of [...this.listeners]) listener(task);
  }

  private expire(): void {
    const at = Date.now();
    for (const [taskId, record] of this.records) {
      if (record.expiresAt > at) continue;
      // A task that outlives its ttl is cancelled first, so open listen streams end cleanly.
      this.cancel(taskId);
      this.records.delete(taskId);
    }
  }
}

/** Drops fields that are undefined so they do not appear on the wire. */
function wire(task: DetailedTask): Json {
  return Object.fromEntries(Object.entries(task).filter(([, value]) => value !== undefined));
}

const TaskIdParams = z.looseObject({ taskId: z.string() });
const UpdateParams = z.looseObject({ taskId: z.string(), inputResponses: z.record(z.string(), z.unknown()).optional() });

/** Registers `tasks/get`, `tasks/update` and `tasks/cancel` on a server instance. */
export function registerTaskMethods(mcp: McpServer, store: TaskStore): void {
  const requireExtension = (ctx: Parameters<typeof envelopeOf>[0]) => {
    if (!declaresExtension(envelopeOf(ctx), EXT_TASKS)) throw missingCapability(EXT_TASKS);
  };
  const unknownTask = (taskId: string) => new ProtocolError(ErrorCode.InvalidParams, `Unknown task: ${taskId}`);

  mcp.server.setRequestHandler('tasks/get', { params: TaskIdParams }, async (params, ctx) => {
    requireExtension(ctx);
    const task = store.get(params.taskId);
    if (!task) throw unknownTask(params.taskId);
    return wire(task);
  });

  mcp.server.setRequestHandler('tasks/update', { params: UpdateParams }, async (params, ctx) => {
    requireExtension(ctx);
    // The SDK treats `inputResponses` as protocol-level data and moves it from the params to the request context.
    const responses = ctx.mcpReq.inputResponses ?? params.inputResponses ?? {};
    if (!store.update(params.taskId, responses)) throw unknownTask(params.taskId);
    return {};
  });

  mcp.server.setRequestHandler('tasks/cancel', { params: TaskIdParams }, async (params, ctx) => {
    requireExtension(ctx);
    if (!store.cancel(params.taskId)) throw unknownTask(params.taskId);
    return {};
  });
}

/**
 * The SDK validates every `tools/call` result as a `CallToolResult`, which
 * adds an empty `content` array to a `CreateTaskResult`. This wraps its
 * validation hook so a task result goes out exactly as the Tasks spec defines
 * it. Call it before the first tool is registered. If the hook ever disappears
 * the server still works; task results then carry the harmless extra field.
 */
export function allowTaskResults(mcp: McpServer): void {
  type Handler = (request: unknown, ctx: unknown) => Promise<Json>;
  const server = mcp.server as unknown as { _wrapHandler?: (method: string, handler: Handler) => Handler };
  const original = server._wrapHandler;
  if (typeof original !== 'function') return;
  server._wrapHandler = function (this: unknown, method: string, handler: Handler): Handler {
    if (method !== 'tools/call') return original.call(this, method, handler);
    return async (request, ctx) => {
      let taskResult: Json | undefined;
      const validated = original.call(this, method, async (innerRequest, innerCtx) => {
        const result = await handler(innerRequest, innerCtx);
        if (result?.resultType !== 'task') return result;
        // The tool layer has already normalised the result by adding an empty `content`; drop it again.
        const { content, ...task } = result;
        taskResult = Array.isArray(content) && content.length === 0 ? task : result;
        return { content: [] };
      });
      const result = await validated(request, ctx);
      return taskResult ?? result;
    };
  };
}

/** True for a `subscriptions/listen` request that asks for task notifications. */
export function isTaskListen(message: unknown): message is { id: string | number; params: { notifications: { taskIds: string[] } } } {
  if (typeof message !== 'object' || message === null) return false;
  const { method, params, id } = message as { method?: unknown; params?: { notifications?: { taskIds?: unknown } }; id?: unknown };
  return (
    method === 'subscriptions/listen' &&
    (typeof id === 'string' || typeof id === 'number') &&
    Array.isArray(params?.notifications?.taskIds)
  );
}

/**
 * Serves `subscriptions/listen` for task ids: acknowledges first, sends each
 * task's current state, then pushes `notifications/tasks` on every change.
 * The stream ends with the listen request's result once every task it covers
 * has reached a terminal status.
 *
 * The SDK's own listen router only knows the four core list-change filters,
 * which is why this request is answered here instead.
 */
export function serveTaskListen(
  message: { id: string | number; params: { notifications: { taskIds: string[] }; _meta?: unknown } },
  store: TaskStore,
  signal?: AbortSignal,
  serverInfo: Json = SERVER_INFO,
): Response {
  const envelope = readEnvelope(message.params._meta);
  if (!declaresExtension(envelope, EXT_TASKS)) {
    return jsonRpcError(message.id, ErrorCode.MissingRequiredClientCapability, 'Missing required client capability', {
      requiredCapabilities: { extensions: { [EXT_TASKS]: {} } },
    });
  }
  const subscriptionId = message.id;
  const taskIds = [...new Set(message.params.notifications.taskIds.filter((id) => typeof id === 'string'))];
  const honored = taskIds.filter((taskId) => store.get(taskId) !== undefined);
  const stamp = (params: Json) => ({ ...params, _meta: { [META_SUBSCRIPTION_ID]: subscriptionId } });

  return sseResponse((stream) => {
    const open = new Set(honored);
    const finish = () => {
      stream.send({ id: subscriptionId, result: { resultType: 'complete', _meta: { [META_SUBSCRIPTION_ID]: subscriptionId, [META_SERVER_INFO]: serverInfo } } });
      stream.close();
    };
    const push = (task: DetailedTask) => {
      if (!open.has(task.taskId)) return;
      stream.send({ method: 'notifications/tasks', params: stamp(wire(task)) });
      if (isTerminal(task.status)) open.delete(task.taskId);
    };

    stream.send({ method: 'notifications/subscriptions/acknowledged', params: stamp({ notifications: { taskIds: honored } }) });
    for (const taskId of honored) push(store.get(taskId)!);
    if (open.size === 0) return finish();

    const unsubscribe = store.subscribe((task) => {
      push(task);
      if (open.size === 0) finish();
    });
    const keepAlive = setInterval(() => stream.comment('keepalive'), 15_000);
    stream.onClose(() => {
      unsubscribe();
      clearInterval(keepAlive);
    });
  }, signal);
}
