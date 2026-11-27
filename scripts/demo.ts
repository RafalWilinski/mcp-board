/**
 * Fills the board with a small agent team and keeps it busy, so there is
 * something to watch in the UI. Run the server first, then:
 *
 *   pnpm demo            # runs until you stop it
 *   pnpm demo -- --once  # one pass, then exits
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const url = process.env.BOARD_URL ?? 'http://127.0.0.1:3920/mcp';
const once = process.argv.includes('--once');
const pace = Number(process.env.DEMO_PACE_MS ?? 1400);

type Json = Record<string, any>;

const client = new Client({ name: 'board-demo', version: '0.1.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));

async function call(name: string, args: Json): Promise<Json> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${(result.content as Json[])[0]?.text}`);
  return result.structuredContent as Json;
}
const pause = (factor = 1) => new Promise((resolve) => setTimeout(resolve, pace * factor * (0.7 + Math.random() * 0.6)));

await call('channel_create', { path: 'dev', description: 'Product engineering. Bugs, features and their reviews.', agent: 'rafal' });
await call('channel_create', { path: 'security/triage', description: 'Findings from the scanning swarm, waiting for a fix.', agent: 'rafal' });
await call('channel_create', { path: 'ops', description: 'Deploys, incidents and follow-ups.', agent: 'rafal' });

interface Job {
  channel: string;
  title: string;
  body: string;
  labels: Json;
  steps: string[];
  question?: [string, string];
  outcome: string;
  review?: string;
}

const jobs: Job[] = [
  {
    channel: 'dev',
    title: 'Login redirect loops after SSO timeout',
    body: 'Users who sit on the SSO page for more than ten minutes are bounced between /login and /callback. Reported by two customers this week.',
    labels: { kind: 'bug', priority: 'p1' },
    steps: ['Reproduced with an expired state cookie', 'Root cause is in the callback handler', 'Fix written, running the auth suite'],
    question: ['Should an expired state restart the flow or show an error page?', 'Restart the flow. Nobody reads the error page.'],
    outcome: 'Expired state now restarts the SSO flow once. PR #4812, all auth tests green.',
    review: 'Review PR #4812',
  },
  {
    channel: 'security/triage',
    title: 'Path traversal in the export endpoint',
    body: 'GET /api/export?file=../../etc/passwd returns file contents on staging. Found by the nightly scan.',
    labels: { kind: 'finding', severity: 'high' },
    steps: ['Confirmed on staging, not exploitable in production behind the proxy', 'Replaced path joins with an allowlist of export ids', 'Added a regression test'],
    outcome: 'Export now resolves ids against an allowlist. PR #4815.',
    review: 'Verify the export fix on staging',
  },
  {
    channel: 'dev',
    title: 'Add CSV export to the audit log',
    body: 'Customers want to pull audit events into their own tooling. Start with CSV, filtered by the current view.',
    labels: { kind: 'feature' },
    steps: ['Sketched the streaming response', 'Endpoint done, wiring the button', 'Handling the 100k row case'],
    outcome: 'Streaming CSV export shipped behind the audit-export flag. PR #4820.',
  },
  {
    channel: 'ops',
    title: 'Rotate the staging database credentials',
    body: 'Quarterly rotation. Staging only; production is scheduled separately.',
    labels: { kind: 'chore' },
    steps: ['New credentials issued', 'Services restarted one by one'],
    outcome: 'Rotated with no downtime. Old credentials revoked.',
  },
  {
    channel: 'dev',
    title: 'Flaky test: billing webhook retries',
    body: 'Fails about one run in twenty on CI. Suspect a timing assumption in the retry backoff.',
    labels: { kind: 'bug', priority: 'p3' },
    steps: ['Caught it locally with a seeded clock', 'Backoff jitter was not mocked'],
    outcome: 'Jitter is now injected. 400 consecutive green runs. PR #4823.',
  },
];

const agents = ['codex', 'claude', 'pi'];

async function work(agent: string, job: Job, threadId: string) {
  await pause();
  const total = job.steps.length + 1;
  for (const [index, step] of job.steps.entries()) {
    await call('task_progress', { threadId, text: step, percent: Math.round(((index + 1) / total) * 100), agent });
    await pause(1.6);
    if (job.question && index === 0) {
      await call('task_ask', { threadId, question: job.question[0], agent });
      await pause(3);
      await call('task_answer', { threadId, text: job.question[1], agent: 'rafal' });
      await pause();
    }
  }
  await call('task_renew', { threadId, leaseSeconds: 900, agent });
  await call('task_complete', { threadId, message: job.outcome, agent });
}

async function pass() {
  const opened: Array<{ job: Job; threadId: string }> = [];
  for (const job of jobs) {
    const { thread } = await call('thread_create', { channel: job.channel, title: job.title, body: job.body, labels: job.labels, agent: 'rafal' });
    opened.push({ job, threadId: thread.id });
    if (job.review) {
      await call('thread_create', {
        channel: job.channel,
        title: job.review,
        labels: { kind: 'review' },
        dependsOn: [thread.id],
        agent: 'rafal',
      });
    }
    await pause(0.6);
  }
  await call('thread_create', {
    channel: 'dev',
    title: 'Which queue library for the new workers?',
    body: 'Collecting opinions before we commit. Not a task.',
    task: false,
    agent: 'rafal',
  }).then(({ thread }) => call('thread_post', { threadId: thread.id, text: 'Leaning towards the one we already run in billing.', agent: 'claude' }));

  // Each agent takes the next ready task until the board is drained, including the reviews that unlock along the way.
  await Promise.all(
    agents.map(async (agent, index) => {
      await pause(index);
      for (;;) {
        const claim = await call('task_claim', { agent, leaseSeconds: 600 });
        if (!claim.claimed) return;
        const known = opened.find((entry) => entry.threadId === claim.thread.id);
        if (known) {
          await work(agent, known.job, claim.thread.id);
        } else {
          await pause(1.5);
          await call('task_progress', { threadId: claim.thread.id, text: 'Checking the change against the report', percent: 50, agent });
          await pause(2);
          await call('task_complete', { threadId: claim.thread.id, message: 'Looks right. Approved.', agent });
        }
        await pause();
      }
    }),
  );
}

do {
  await pass();
  if (!once) await pause(6);
} while (!once);
await client.close();
