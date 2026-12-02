/**
 * An agent as an MCP server.
 *
 * `serveAgent` turns a function that does a piece of work into an MCP server
 * (protocol revision 2026-07-28) with one tool, `run`. That is the whole
 * contract an agent needs to work for the board, or for any other MCP client:
 *
 *   run({ task, instructions?, context?, mcpServers?, model? })
 *     Starts the work. A client that supports MCP Tasks gets a task handle
 *     back at once; others wait for the result inside the call. An agent
 *     that already has a run going answers with an error result whose
 *     `structuredContent` is `{ busy: true }`, which tells the caller that
 *     the task is not at fault and that it can ask again. `mcpServers`,
 *     in the `mcpServers` shape MCP clients share, are servers whose tools the
 *     agent should have for this run; an agent that cannot use them ignores them.
 *
 *   match({ takes, tasks, model? })                                 optional
 *     Says which of the tasks fit `takes`, a description of the work the
 *     agent is meant to take. The board asks before it hands an agent work,
 *     so each agent gets the tasks that fit it. An agent without `match`
 *     takes whatever is ready.
 *
 *   The run as an MCP task
 *     working         `statusMessage` is the agent's latest progress line
 *     input_required  the agent asked a question, as a form elicitation with
 *                     one string field; answer it with `tasks/update`
 *     completed       `result` is the tool result, its text the outcome
 *     tasks/cancel    stops the run
 *
 *   The run as MCP Events
 *     `run.activity`, filtered by `taskId`, streams what the agent does while
 *     it works: progress, each tool it uses, and what it says along the way.
 */
import { randomUUID } from 'node:crypto';
import {
  McpServer,
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
} from '@modelcontextprotocol/server';
import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { MemoryFeed, registerEventMethods } from '../src/events.ts';
import type { EventCatalog, EventRecord } from '../src/events.ts';
import { extensionHandler } from '../src/http.ts';
import { EXT_EVENTS, EXT_TASKS, declaresExtension, envelopeOf, supportsFormElicitation } from '../src/protocol.ts';
import { TaskStore, allowTaskResults, registerTaskMethods } from '../src/tasks.ts';

type Json = Record<string, unknown>;

export interface AgentJob {
  /** What to do, in plain language. */
  task: string;
  /** Standing instructions from whoever dispatched the job. */
  instructions?: string;
  /** Where the job came from, e.g. the board thread. Informational. */
  context?: Json;
  /** MCP servers whose tools the agent should have for this job, keyed by name, in the shared `mcpServers` shape. */
  mcpServers?: Record<string, Json>;
  /** The model to use, as `provider/model-id`, for an agent that lets its caller choose. Empty: its own default. */
  model?: string;
}

/** A task as `match` sees it. */
export interface MatchTask {
  id: string;
  title: string;
  channel?: string;
  labels?: Record<string, string>;
  body?: string;
}

/** Whether one task fits, and why, in a few words. */
export interface MatchVerdict {
  id: string;
  fits: boolean;
  reason?: string;
}

/** Judges which tasks fit `takes`. Return a verdict for every task. */
export type AgentMatcher = (takes: string, tasks: MatchTask[], signal: AbortSignal, model?: string) => Promise<MatchVerdict[]>;

const MODEL_FIELD = z
  .string()
  .optional()
  .describe('The model to use, as provider/model-id, for an agent that lets its caller choose. Empty: its own default.');

/** What a running job can do besides its work. */
export interface AgentRun {
  /** Aborts when the requester cancels. */
  signal: AbortSignal;
  /** A milestone: becomes the task's status message and a `progress` event. */
  progress(text: string, percent?: number): void;
  /** Something finer-grained, streamed as an event only: a tool being used, or something said while working. */
  activity(kind: 'tool' | 'text', text: string, tool?: string): void;
  /** Asks the requester a question and waits. Resolves to undefined when nobody can answer. */
  ask(question: string): Promise<string | undefined>;
}

/** Does the job and resolves to its outcome, as text. */
export type AgentRunner = (job: AgentJob, run: AgentRun) => Promise<string>;

export interface ActivityEvent extends EventRecord {
  taskId: string;
  kind: 'progress' | 'tool' | 'text';
  text: string;
  percent?: number;
  tool?: string;
}

const activityCatalog: EventCatalog<ActivityEvent> = {
  types: [{ name: 'run.activity', description: 'What the agent is doing during a run: progress, tool use, and what it says while working.' }],
  inputSchema: {
    type: 'object',
    properties: { taskId: { type: 'string', description: 'Only events from this run: the id of the MCP task `run` returned.' } },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    required: ['taskId', 'kind', 'text'],
    properties: {
      taskId: { type: 'string' },
      kind: { type: 'string', enum: ['progress', 'tool', 'text'] },
      text: { type: 'string' },
      percent: { type: 'number', description: 'Rough completion, on progress events.' },
      tool: { type: 'string', description: 'The tool being used, on tool events.' },
    },
  },
  matches: (_name, args, event) => !args.taskId || args.taskId === event.taskId,
  data: ({ seq: _seq, id: _id, timestamp: _timestamp, ...data }) => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)),
};

const RUN_TTL_MS = 6 * 60 * 60_000;

export interface ServeAgentOptions {
  /** The agent's name, as it appears to clients. */
  name: string;
  /** One or two sentences on what this agent is good for. Shown to whoever connects. */
  description: string;
  run: AgentRunner;
  /** Offers the `match` tool, so a client can ask which tasks fit before it hands any over. */
  match?: AgentMatcher;
  /** Port to listen on. 0, the default, picks a free one. */
  port?: number;
  hostname?: string;
}

export function serveAgent(options: ServeAgentOptions): { url: string; stop: () => void } {
  const tasks = new TaskStore();
  const feed = new MemoryFeed<ActivityEvent>();
  const serverInfo = { name: options.name, version: '0.1.0' };
  let busy = false;

  const mcp = createMcpHandler(
    () => {
      const server = new McpServer(serverInfo, {
        instructions: `${options.description}\n\nCall \`run\` with a task. It answers with an MCP task: follow it for the outcome, and subscribe to the run.activity event with its taskId to watch the work.`,
        capabilities: { extensions: { [EXT_TASKS]: {}, [EXT_EVENTS]: {} } },
      });
      allowTaskResults(server);
      server.server.registerCapabilities({ tools: { listChanged: false } });
      registerTaskMethods(server, tasks);
      registerEventMethods(server, feed, activityCatalog);

      server.registerTool(
        'run',
        {
          title: `Run ${options.name}`,
          description: `Give ${options.name} a task and get the outcome. ${options.description}`,
          inputSchema: z.object({
            task: z.string().min(1).describe('What to do, in plain language, with everything needed to do it.'),
            instructions: z.string().optional().describe('Standing instructions to follow on top of the task.'),
            context: z.record(z.string(), z.unknown()).optional().describe('Where the task came from. Informational.'),
            mcpServers: z
              .record(z.string(), z.record(z.string(), z.unknown()))
              .optional()
              .describe('MCP servers whose tools to use for this task, keyed by name, in the `mcpServers` shape MCP clients share: `{ command, args, env }` or `{ url, headers }`.'),
            model: MODEL_FIELD,
          }),
        },
        async (args, ctx) => {
          if (busy) return { content: [{ type: 'text', text: `${options.name} is busy with another run.` }], structuredContent: { busy: true }, isError: true };
          const envelope = envelopeOf(ctx);
          const asTask = declaresExtension(envelope, EXT_TASKS);
          const canAsk = asTask && supportsFormElicitation(envelope);
          const abort = new AbortController();
          const answers = new Map<string, (answer: string | undefined) => void>();

          const handle = asTask
            ? tasks.create({
                ttlMs: RUN_TTL_MS,
                pollIntervalMs: 1_000,
                statusMessage: 'Starting',
                onCancel: () => abort.abort(),
                onInput: (key, response) => {
                  const reply = response as { action?: unknown; content?: { answer?: unknown } } | null;
                  answers.get(key)?.(reply?.action === 'accept' && typeof reply.content?.answer === 'string' ? reply.content.answer : undefined);
                },
              })
            : undefined;
          const taskId = handle?.taskId ?? randomUUID();
          if (!asTask) ctx.mcpReq.signal.addEventListener('abort', () => abort.abort(), { once: true });

          const run: AgentRun = {
            signal: abort.signal,
            progress(text, percent) {
              handle?.setStatus(text);
              feed.append({ taskId, kind: 'progress', text, percent });
            },
            activity(kind, text, tool) {
              feed.append({ taskId, kind, text, tool });
            },
            async ask(question) {
              if (!handle || !canAsk || abort.signal.aborted) return undefined;
              const key = `q_${randomUUID().slice(0, 8)}`;
              const answer = new Promise<string | undefined>((resolve) => {
                answers.set(key, resolve);
                abort.signal.addEventListener('abort', () => resolve(undefined), { once: true });
              });
              handle.requireInput(
                {
                  [key]: {
                    method: 'elicitation/create',
                    params: {
                      mode: 'form',
                      message: question,
                      requestedSchema: { type: 'object', properties: { answer: { type: 'string', title: 'Answer' } }, required: ['answer'] },
                    },
                  },
                },
                `Waiting for an answer: ${question}`,
              );
              const text = await answer;
              answers.delete(key);
              handle.resume('Working');
              return text;
            },
          };

          busy = true;
          const work: Promise<CallToolResult> = options
            .run({ task: args.task, instructions: args.instructions, context: args.context, mcpServers: args.mcpServers, model: args.model }, run)
            .then(
              (outcome): CallToolResult => ({ content: [{ type: 'text', text: outcome }], structuredContent: { outcome } }),
              // A run that fails is still a finished tool call: the task completes with an error result.
              (error): CallToolResult => ({ content: [{ type: 'text', text: `${options.name} failed: ${(error as Error).message}` }], isError: true }),
            )
            .finally(() => {
              busy = false;
            });

          if (!handle) return work;
          void work.then((result) => handle.complete(result as Json, result.isError ? 'Failed' : 'Done'));
          return handle.createResult() as CallToolResult;
        },
      );

      const matcher = options.match;
      if (matcher) {
        server.registerTool(
          'match',
          {
            title: `Which tasks fit ${options.name}`,
            description: `Says which of the given tasks fit a description of the work ${options.name} is meant to take. Takes nothing on; it only judges.`,
            inputSchema: z.object({
              takes: z.string().min(1).describe('The work this agent is meant to take, in plain language.'),
              tasks: z
                .array(
                  z.object({
                    id: z.string(),
                    title: z.string(),
                    channel: z.string().optional(),
                    labels: z.record(z.string(), z.string()).optional(),
                    body: z.string().optional(),
                  }),
                )
                .min(1)
                .max(50),
              model: MODEL_FIELD,
            }),
            annotations: { readOnlyHint: true },
          },
          async (args, ctx) => {
            try {
              const verdicts = await matcher(args.takes, args.tasks, ctx.mcpReq.signal, args.model);
              const known = new Set(args.tasks.map((task) => task.id));
              const matches = verdicts.filter((verdict) => known.has(verdict.id));
              const fits = matches.filter((verdict) => verdict.fits).map((verdict) => verdict.id);
              return {
                content: [{ type: 'text', text: fits.length ? `Fits: ${fits.join(', ')}` : 'None of these fit.' }],
                structuredContent: { matches },
              };
            } catch (error) {
              return { content: [{ type: 'text', text: `${options.name} could not judge the tasks: ${(error as Error).message}` }], isError: true };
            }
          },
        );
      }
      return server;
    },
    { onerror: (error) => console.error(`[${options.name}]`, error.message) },
  );

  const handleMcp = extensionHandler(mcp, tasks, { serverInfo });
  const server = Bun.serve({
    hostname: options.hostname ?? '127.0.0.1',
    port: options.port ?? 0,
    idleTimeout: 0,
    async fetch(request) {
      const rejected =
        hostHeaderValidationResponse(request, localhostAllowedHostnames()) ?? originValidationResponse(request, localhostAllowedOrigins());
      if (rejected) return rejected;
      const path = new URL(request.url).pathname;
      if (path === '/mcp') return handleMcp(request);
      if (path === '/healthz') return Response.json({ ok: true, name: options.name, busy });
      return new Response('Not found', { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    stop: () => {
      tasks.close();
      void mcp.close();
      void server.stop(true);
    },
  };
}
