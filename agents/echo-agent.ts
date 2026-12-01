/**
 * A scripted agent with no model behind it, for trying the agent contract and
 * for the test suite. It reports progress, pretends to use a tool, and echoes
 * the task back.
 *
 *   bun agents/echo-agent.ts
 *
 * Words in the task steer it, so every path of the contract can be exercised:
 *   ASK   asks a question first and puts the answer in its outcome
 *   SLOW  takes thirty seconds, long enough to be cancelled
 *   FAIL  fails
 *
 * It also answers `match` without a model: a task fits when its title shares a
 * word of four or more letters with what the agent takes. And it reports the
 * MCP servers it was given, so the test suite can see them arrive.
 *
 * Environment: PORT (a free one), AGENT_NAME (echo), ECHO_STEP_MS (300), and
 * ECHO_STOP_MS (0): how long it takes to wind down a cancelled run, during
 * which it answers the next `run` with "busy".
 */
import { serveAgent } from './agent-server.ts';

const name = process.env.AGENT_NAME || 'echo';
const step = Number(process.env.ECHO_STEP_MS ?? 300);
const stopping = Number(process.env.ECHO_STOP_MS ?? 0);

const agent = serveAgent({
  name,
  description: 'A scripted agent for testing. It reports progress and echoes the task back; it does no real work.',
  port: Number(process.env.PORT ?? 0),
  async match(takes, tasks) {
    const words = (text: string) => new Set(text.toLowerCase().match(/[a-z]{4,}/g) ?? []);
    const wanted = words(takes);
    return tasks.map((task) => {
      const shared = [...words(task.title)].filter((word) => wanted.has(word));
      return { id: task.id, fits: shared.length > 0, reason: shared.length ? `mentions ${shared.join(', ')}` : 'nothing in common' };
    });
  },
  async run(job, run) {
    const pause = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        run.signal.addEventListener('abort', () => (clearTimeout(timer), setTimeout(() => reject(new Error('cancelled')), stopping)), { once: true });
      });
    const title = job.task.split('\n')[0]!.trim();

    run.progress('Reading the task', 10);
    await pause(step);
    run.activity('text', `Looking at: ${title}`);
    run.activity('tool', `echo "${title}" | wc -w`, 'bash');
    await pause(step);

    let answer: string | undefined;
    if (/\bASK\b/.test(job.task)) {
      answer = (await run.ask('Upper or lower case?')) ?? 'nobody answered';
      run.progress(`Got an answer: ${answer}`, 50);
    }
    if (/\bSLOW\b/.test(job.task)) await pause(30_000);
    if (/\bFAIL\b/.test(job.task)) throw new Error('the task said FAIL');

    run.progress('Writing the reply', 90);
    await pause(step);
    const words = title.split(/\s+/).length;
    return [`Echo of ${words} words: ${title}`, answer ? `Answer used: ${answer}` : '', job.instructions ? `Instructions: ${job.instructions}` : '',
      // Their names, and how many headers each came with: enough to see a config arrived whole, without repeating it.
      job.mcpServers ? `MCP servers: ${Object.entries(job.mcpServers).map(([server, config]) => {
        const headers = Object.keys((config.headers as object | undefined) ?? {}).length;
        return headers ? `${server} (${headers} ${headers === 1 ? 'header' : 'headers'})` : server;
      }).join(', ')}` : '']
      .filter(Boolean)
      .join('\n');
  },
});

console.log(`AGENT_URL ${agent.url}`);

const stop = () => {
  agent.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
if (process.env.AGENT_MANAGED) {
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) stop();
  }, 2_000).unref();
}
