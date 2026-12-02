/**
 * Runs one piece of work in a Pi session (https://pi.dev).
 *
 * Pi gets its own coding tools (read, write, edit, bash) in a working
 * directory, plus two tools that connect it to whoever asked for the work:
 * `report_progress` and `ask_requester`. What those do is up to the caller,
 * which is how the same session serves both the pull worker and the MCP agent.
 *
 * MCP servers given with the job are connected through Pi's own MCP support,
 * and their tools are declared to the model as `mcp__<server>__<tool>`. OAuth
 * servers use the sign-ins Pi keeps in ~/.pi/agent/mcp-auth.json, the same
 * ones `pi mcp login` and the board's "sign in" button store.
 *
 * `matchTasks` is the other thing an agent is asked: which tasks fit the work
 * it is meant to take. It is one short model call, with no tools.
 */
import {
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  createAgentSession,
  defineTool,
  getAgentDir,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

type Json = Record<string, any>;

export interface PiJob {
  /** The agent's name, as it should think of itself. */
  name: string;
  /** Directory Pi works in. */
  cwd: string;
  /** `provider/model-id`. Omit for Pi's own default. */
  model?: string;
  /** The task. */
  prompt: string;
  /** Extra standing instructions. */
  instructions?: string;
  /** MCP servers whose tools Pi gets for this job, keyed by name, in the shared `mcpServers` shape. */
  mcpServers?: Record<string, Json>;
  /** Aborting stops the session. */
  signal?: AbortSignal;
  progress(text: string, percent?: number): void | Promise<void>;
  /** Resolves to the answer, or undefined when nobody can answer. */
  ask(question: string): Promise<string | undefined>;
  /** Called for each tool Pi uses and for what it says between tool calls. */
  activity?(kind: 'tool' | 'text', text: string, tool?: string): void;
}

export interface PiResult {
  outcome?: string;
  model: string;
  toolCalls: number;
  tokens: number;
  cost: number;
}

const OWN_TOOLS = ['report_progress', 'ask_requester'];
const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

/**
 * Pi does not throw when the model call fails: it ends the turn with an assistant message whose stopReason is
 * "error". Without this, a provider that refuses every request (out of credit, bad key) reads as "no outcome".
 */
function modelError(messages: Json[]): string | undefined {
  const last = [...messages].reverse().find((message) => message.role === 'assistant');
  if (last?.stopReason !== 'error') return undefined;
  const raw = String(last.errorMessage ?? 'the model call failed');
  const detail = raw.match(/"message"\s*:\s*"([^"]+)"/)?.[1] ?? raw;
  return `${last.provider}/${last.model} refused the request: ${clip(detail, 300)}`;
}

let runtime: Promise<ModelRuntime> | undefined;

async function pickModel(wanted: string | undefined) {
  runtime ??= ModelRuntime.create();
  const modelRuntime = await runtime;
  if (!wanted) return { modelRuntime, model: undefined }; // let Pi apply its own default
  const [provider, ...rest] = wanted.split('/');
  const model = modelRuntime.getModel(provider!, rest.join('/'));
  if (!model) {
    const available = (await modelRuntime.getAvailable()).map((m) => `${m.provider}/${m.id}`);
    throw new Error(`Pi has no model "${wanted}". Available: ${available.join(', ') || 'none; run `pi` and /login first'}`);
  }
  return { modelRuntime, model };
}

/**
 * Makes sure Pi can run at all: that the model asked for exists and Pi is logged in to its provider, or, with
 * no model asked for, that Pi is logged in to anything. Throws with what to do about it. An agent calls this
 * before it offers itself for work, because otherwise it finds out one failed task at a time.
 */
export async function checkPi(wanted: string | undefined): Promise<string> {
  const { modelRuntime, model } = await pickModel(wanted);
  if (model) {
    if (!(await modelRuntime.getAuth(model))) {
      throw new Error(`Pi is not logged in to ${model.provider}, the provider of ${wanted}. Run \`pi\` and \`/login\` first.`);
    }
    return `${model.provider}/${model.id}`;
  }
  if ((await modelRuntime.getAvailable()).length === 0) {
    throw new Error('Pi has no model it can use: it is not logged in to any provider. Run `pi` and `/login` first.');
  }
  return 'Pi’s default model';
}

function systemPrompt(job: PiJob): string {
  return `You are "${job.name}", an agent doing a task for someone who follows your work as it happens.

- Work only inside the current directory.
- Call report_progress at each milestone with one short sentence and a rough percent.
- If you cannot continue without a decision from a person, call ask_requester and wait for the answer. Do not ask for things you can decide or find out yourself. If it says nobody can answer, make the call yourself and say what you chose.
- Verify your work before you finish: run it, or run its tests.
${mcpLine(job)}- Finish with a short plain-text summary: what you did, which files you created or changed, and how you verified it. That summary is handed back as the task's outcome, so do not address it to anyone and do not ask follow-up questions in it.${
    job.instructions?.trim() ? `\n\nStanding instructions from whoever dispatched you. Follow them on every task:\n${job.instructions.trim()}` : ''
  }`;
}

function mcpLine(job: PiJob): string {
  const names = Object.keys(job.mcpServers ?? {});
  return names.length ? `- You also have the tools of these MCP servers, named mcp__<server>__<tool>: ${names.join(', ')}. Use them where they help.\n` : '';
}

/**
 * Pi's MCP extension, loading exactly the job's servers and nothing from the user's own mcp.json. Tools are
 * declared to the model directly unless an entry says otherwise, since this session has no codemode.
 */
function mcpExtension(servers: Record<string, Json>) {
  return createMcpExtension({
    loadConfig: () => ({
      servers: Object.entries(servers).map(([name, config]) => ({
        name,
        config: { exposure: 'direct', ...config } as any,
        source: 'mcp-board',
        scope: 'extension' as const,
      })),
      errors: [],
      autoEnableCodemode: false,
    }),
    // Nobody is at this session's terminal. Sign-ins happen from the board, before the run.
    openUrl: () => undefined,
  });
}

export async function runPi(job: PiJob): Promise<PiResult> {
  const { modelRuntime, model } = await pickModel(job.model);
  const servers = job.mcpServers && Object.keys(job.mcpServers).length > 0 ? job.mcpServers : undefined;

  const tools = [
    defineTool({
      name: 'report_progress',
      label: 'Report progress',
      description: 'Tell whoever is following this task what you have just done or are about to do.',
      promptSnippet: 'report_progress: report a milestone to the requester',
      parameters: Type.Object({
        text: Type.String({ description: 'One short sentence.' }),
        percent: Type.Optional(Type.Number({ description: 'Rough completion, 0 to 100.', minimum: 0, maximum: 100 })),
      }),
      async execute(_id, params) {
        await job.progress(clip(params.text, 1_900), params.percent);
        return { content: [{ type: 'text', text: 'Reported.' }], details: undefined };
      },
    }),
    defineTool({
      name: 'ask_requester',
      label: 'Ask the requester',
      description: 'Ask a question you need answered before you can continue, and wait for the answer.',
      promptSnippet: 'ask_requester: ask a blocking question and wait for the answer',
      parameters: Type.Object({ question: Type.String() }),
      async execute(_id, params) {
        const answer = await job.ask(params.question);
        const text = answer === undefined ? 'Nobody can answer right now. Decide yourself and say what you chose.' : `Answer: ${answer}`;
        return { content: [{ type: 'text', text }], details: undefined };
      },
    }),
  ];

  const resourceLoader = new DefaultResourceLoader({
    cwd: job.cwd,
    agentDir: getAgentDir(),
    // The session runs with just the tools above. Whatever is installed in the user's own Pi stays out of it.
    noExtensions: true,
    extensionFactories: servers ? [mcpExtension(servers)] : [],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: [systemPrompt(job)],
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: job.cwd,
    modelRuntime,
    model,
    resourceLoader,
    sessionManager: SessionManager.inMemory(job.cwd),
    customTools: tools,
    tools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls', ...OWN_TOOLS, ...(servers ? ['mcp__*'] : [])],
  });
  // Starts the MCP extension, which connects the servers; the first prompt waits for them, ten seconds at most.
  if (servers) await session.bindExtensions({});

  const onAbort = () => void session.abort();
  job.signal?.addEventListener('abort', onAbort, { once: true });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'tool_execution_start' && !OWN_TOOLS.includes(event.toolName)) {
      const args = event.args as Json;
      const shown = args?.command ?? args?.path ?? args?.pattern ?? (args && Object.keys(args).length ? JSON.stringify(args) : '');
      job.activity?.('tool', clip(String(shown).replace(/\s+/g, ' '), 160), event.toolName);
    }
    // What Pi says before reaching for a tool. Its last message, with no tool call, is the outcome instead.
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      const parts = event.message.content as Json[];
      const text = parts.filter((part) => part.type === 'text').map((part) => part.text).join('').trim();
      if (text && parts.some((part) => part.type === 'toolCall' && !OWN_TOOLS.includes(part.name))) job.activity?.('text', clip(text, 500));
    }
  });

  try {
    if (job.signal?.aborted) return { model: '', toolCalls: 0, tokens: 0, cost: 0 };
    await session.prompt(job.prompt);
    const failure = job.signal?.aborted ? undefined : modelError(session.messages as Json[]);
    if (failure) throw new Error(failure);
    const stats = session.getSessionStats();
    return {
      outcome: job.signal?.aborted ? undefined : session.getLastAssistantText()?.trim() || undefined,
      model: `${session.model?.provider}/${session.model?.id}`,
      toolCalls: stats.toolCalls,
      tokens: stats.tokens.total,
      cost: stats.cost,
    };
  } finally {
    job.signal?.removeEventListener('abort', onAbort);
    unsubscribe();
    session.dispose();
  }
}

export interface MatchJob {
  name: string;
  cwd: string;
  model?: string;
  /** The work this agent is meant to take. */
  takes: string;
  tasks: Array<{ id: string; title: string; channel?: string; labels?: Record<string, string>; body?: string }>;
  signal?: AbortSignal;
}

/** Asks the model, once and with no tools, which tasks fit the work this agent takes. */
export async function matchTasks(job: MatchJob): Promise<Array<{ id: string; fits: boolean; reason?: string }>> {
  const { modelRuntime, model } = await pickModel(job.model);
  const resourceLoader = new DefaultResourceLoader({
    cwd: job.cwd,
    agentDir: getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: `You decide which tasks on a shared task board an agent named "${job.name}" should take. Several agents share the board; each takes only the work it is meant for, and a task that fits nobody waits for a person. Answer with JSON only.`,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: job.cwd,
    modelRuntime,
    model,
    resourceLoader,
    sessionManager: SessionManager.inMemory(job.cwd),
    noTools: 'all',
  });
  const onAbort = () => void session.abort();
  job.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const tasks = job.tasks.map((task) => ({ ...task, body: task.body ? clip(task.body, 600) : undefined }));
    await session.prompt(`The agent is meant to take this work:
${job.takes.trim()}

Tasks:
${JSON.stringify(tasks, null, 1)}

For every task, decide whether it fits that description. Judge by what the task asks for, not by its wording alone. When the description excludes something, a task that is mainly that does not fit.
Answer with a JSON array and nothing else, one entry per task: [{"id": "...", "fits": true, "reason": "a few words"}]`);
    const failure = modelError(session.messages as Json[]);
    if (failure) throw new Error(failure);
    const text = session.getLastAssistantText() ?? '';
    const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
    const parsed = JSON.parse(json) as Array<{ id?: unknown; fits?: unknown; reason?: unknown }>;
    return parsed
      .filter((entry) => typeof entry?.id === 'string' && typeof entry.fits === 'boolean')
      .map((entry) => ({ id: entry.id as string, fits: entry.fits as boolean, reason: typeof entry.reason === 'string' ? clip(entry.reason, 200) : undefined }));
  } finally {
    job.signal?.removeEventListener('abort', onAbort);
    session.dispose();
  }
}
