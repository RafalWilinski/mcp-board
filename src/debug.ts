/**
 * Debugging tools, for any MCP client: the same three views the UI has for
 * finding out why something did not happen.
 *
 *   debug_activity  the board's own log: who claimed, released, asked, finished, and why
 *   debug_agent     what an agent is doing, what it did, how each run ended, what it printed
 *   debug_wire      every MCP message the board received and sent, raw
 *
 * They answer in text only, one line per thing. Clients that find structured
 * content in a result tend to show that instead, and a model reads these lines
 * far better than the objects behind them. They only read.
 */
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import type { AgentDetail, AgentManager } from './agents.ts';
import type { Board, BoardEvent } from './board.ts';
import type { WireEntry, WireLog } from './wire.ts';

type Json = Record<string, unknown>;

const ok = (text: string): CallToolResult => ({ content: [{ type: 'text', text }] });

const clock = (iso: string) => iso.slice(11, 23);
const ago = (iso: string) => {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return seconds < 90 ? `${seconds}s ago` : seconds < 5400 ? `${Math.round(seconds / 60)}m ago` : `${Math.round(seconds / 360) / 10}h ago`;
};
const clip = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
const brief = (value: unknown, length = 160) => (value === undefined || value === null ? '' : clip(typeof value === 'string' ? value : JSON.stringify(value), length));
const contains = (haystack: unknown, needle: string | undefined) => !needle || String(haystack ?? '').toLowerCase().includes(needle.toLowerCase());

/** The few words that say what a message carries. */
export function wireSummary(entry: WireEntry): string {
  const message = (entry.message ?? {}) as Record<string, any>;
  if (entry.kind === 'error') return `error ${message.error?.code ?? ''}: ${message.error?.message ?? ''}`.trim();
  if (entry.kind === 'request') {
    const { _meta, name, taskId, uri, ...params } = message.params ?? {};
    return brief(entry.method === 'tools/call' ? params.arguments : Object.keys(params).length ? params : '');
  }
  if (entry.kind === 'notification') {
    const params = message.params ?? {};
    if (entry.method === 'notifications/events/event') return [params.data?.type ?? params.data?.kind, params.data?.summary ?? params.data?.text].filter(Boolean).join(' · ') || brief(params.data);
    if (entry.method === 'notifications/tasks') return [params.status, params.statusMessage].filter(Boolean).join(' · ');
    const { _meta, name, ...rest } = params;
    return brief(Object.keys(rest).length ? rest : '');
  }
  const result = message.result ?? {};
  if (result.resultType === 'task' || (result.taskId && result.status)) return [`task ${result.taskId}`, result.status, result.statusMessage].filter(Boolean).join(' · ');
  const text = result.content?.find?.((block: Json) => block.type === 'text')?.text;
  if (typeof text === 'string') return `${result.isError ? 'tool error: ' : ''}${clip(text.split('\n').find((line: string) => line.trim()) ?? '', 160)}`;
  const { _meta, ...rest } = result;
  return brief(Object.keys(rest).length ? rest : '');
}

export function wireLine(entry: WireEntry): string {
  const flow = entry.dir === 'in' ? `${entry.peer} → board` : `board → ${entry.peer}`;
  const kind = entry.kind === 'result' || entry.kind === 'error' ? `${entry.kind}${entry.ms === undefined ? '' : ` ${entry.ms}ms`}` : entry.kind;
  const summary = wireSummary(entry);
  return `#${entry.seq} ${clock(entry.at)}  ${flow}  ${kind}  ${entry.method ?? ''}${entry.name ? ` ${entry.name}` : ''}${summary ? `  ${summary}` : ''}`;
}

const failed = (entry: WireEntry) => entry.kind === 'error' || (entry.message as { result?: { isError?: boolean } })?.result?.isError === true;

function eventLine(event: BoardEvent): string {
  return `#${event.seq} ${clock(event.timestamp)}  ${event.type}  ${event.summary}${event.threadId ? `  (${event.threadId})` : ''}`;
}

function agentLine(detail: AgentDetail): string {
  const { info, current, counts } = detail;
  const doing = detail.state === 'working' && current
    ? `working on “${current.title}” (${current.threadId})${current.status ? `, MCP task ${current.status}` : ''}${current.statusMessage ? `: ${current.statusMessage}` : ''}`
    : detail.state;
  return `${info.name}  ${info.kind === 'pi' ? 'Pi, started by this board' : `MCP server at ${info.url}`}  ·  takes ${info.channel ? `#${info.channel}` : 'every channel'}  ·  ${doing}  ·  ${counts.runs} runs, ${counts.completed} completed, ${counts.failed} failed, ${counts.released} handed back`;
}

function agentText(detail: AgentDetail, wire: WireEntry[] | undefined, logLines: number): string {
  const { info, current } = detail;
  const lines = [
    agentLine(detail),
    '',
    `endpoint: ${info.url}`,
    `streams its steps over MCP Events: ${info.streams ? 'yes' : 'no'}`,
    `instructions: ${info.instructions ?? '(none)'}`,
    `${info.kind === 'pi' ? 'started' : 'connected'} by ${info.startedBy} ${ago(info.startedAt)}`,
    `last heard from: ${detail.lastHeardAt ? ago(detail.lastHeardAt) : 'not since it was added'}`,
    ...(detail.process?.pid ? [`process: pid ${detail.process.pid}, output in ${detail.process.logFile}`] : []),
  ];
  if (current) {
    lines.push('', 'Current run:', `  ${current.title} (${current.threadId}), started ${ago(current.startedAt)}`);
    lines.push(`  ${current.taskId ? `MCP task ${current.taskId}: ${current.status}${current.statusMessage ? `, “${current.statusMessage}”` : ''}` : 'the run tool has not answered with a task yet'}`);
  }
  lines.push('', detail.history.length ? 'Recent runs, newest first:' : 'No runs yet.');
  for (const run of detail.history.slice(0, 15)) {
    const took = Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000);
    lines.push(`  ${run.outcome.padEnd(10)} ${run.title} (${run.threadId}), took ${took}s, ${ago(run.endedAt)}${run.reason ? `: ${run.reason}` : ''}`);
  }
  if (detail.avoids.length) lines.push('', `Will not be sent again (failed or taken away): ${detail.avoids.join(', ')}`);
  if (detail.process) {
    const shown = detail.process.lines.slice(-logLines);
    lines.push('', shown.length ? `Output, last ${shown.length} lines:` : 'Output: nothing printed yet.', ...shown.map((line) => `  ${line}`));
  } else {
    lines.push('', 'Output: this agent runs elsewhere, so its output is not visible to the board.');
  }
  if (wire?.length) lines.push('', 'Last messages with the board:', ...wire.slice(-15).map((entry) => `  ${wireLine(entry)}`));
  return lines.join('\n');
}

export function registerDebugTools(mcp: McpServer, deps: { board: Board; agents?: AgentManager; wire?: WireLog }): void {
  const { board, agents, wire } = deps;

  mcp.registerTool(
    'debug_activity',
    {
      title: 'Debug: board activity',
      description:
        'The board’s own log of what happened, oldest first: channels and threads created, tasks claimed, renewed, released (with the reason), questions asked and answered, tasks completed, agents started and stopped. Start here when a task is stuck or did not go where expected. Clients with MCP Events can follow the same log live with events/poll or events/stream.',
      inputSchema: z.object({
        threadId: z.string().optional().describe('Only what happened to this thread.'),
        channel: z.string().optional().describe('Only this channel and the channels nested under it.'),
        type: z.string().optional().describe('Only events whose type starts with this, e.g. "task.released" or "agent.".'),
        after: z.number().int().nonnegative().optional().describe('Only events after this sequence number, e.g. the cursor from an earlier call.'),
        limit: z.number().int().positive().max(500).optional().describe('At most this many of the newest matching events. Default 60.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const all = args.after === undefined ? board.recentEvents(2000) : board.eventsAfter(args.after).events;
      const matching = all.filter(
        (event) =>
          (!args.threadId || event.threadId === args.threadId) &&
          (!args.channel || event.channel === args.channel || event.channel.startsWith(`${args.channel}/`)) &&
          (!args.type || event.type.startsWith(args.type)),
      );
      const shown = matching.slice(-(args.limit ?? 60));
      const text = [
        shown.length ? shown.map(eventLine).join('\n') : 'Nothing matches.',
        '',
        `${shown.length} of ${matching.length} matching events. cursor: ${board.cursor}. Pass after: ${board.cursor} to see only what happens next.`,
      ].join('\n');
      return ok(text);
    },
  );

  if (agents) {
    mcp.registerTool(
      'debug_agent',
      {
        title: 'Debug: an agent',
        description:
          'What the board knows about its agents. Without a name: every agent, with what it is doing and how its runs went. With a name: that agent in full, including its current run and MCP task status, its recent runs and why each failed or was handed back, the tasks it will not be sent again, the tail of its output if this board started it, and its last MCP messages with the board.',
        inputSchema: z.object({
          name: z.string().optional().describe('The agent’s name. Omit to list every agent.'),
          logLines: z.number().int().positive().max(400).optional().describe('How many lines of a started agent’s output to include. Default 40.'),
        }),
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        if (!args.name) {
          const all = agents.list().map((info) => agents.detail(info.name));
          return ok(all.length ? all.map(agentLine).join('\n') : 'No agents are on the board. Start or connect one from the board UI.');
        }
        const detail = agents.detail(args.name, args.logLines ?? 40);
        const exchanged = wire?.withPeer(args.name, 30);
        return ok(agentText(detail, exchanged, args.logLines ?? 40));
      },
    );
  }

  if (wire) {
    mcp.registerTool(
      'debug_wire',
      {
        title: 'Debug: MCP messages',
        description:
          'The raw MCP traffic: every JSON-RPC message the board received or sent, oldest first, one line each. This covers both of the board’s roles, as the server its clients call and as the client of its agents, including notifications on open streams (task status, run.activity, board events). Use it to see exactly what a client sent, what the board answered, or what passed between the board and an agent. Narrow it with the filters; set full to get the whole messages. Calls to this tool are not recorded in it.',
        inputSchema: z.object({
          peer: z.string().optional().describe('Only messages with this client or agent, e.g. "claude-code" or "pi". Matches part of the name.'),
          method: z.string().optional().describe('Only this method, e.g. "tools/call", "tasks/update", "notifications/tasks". Matches part of it.'),
          name: z.string().optional().describe('Only messages about this tool, task id or event name, e.g. "task_claim" or "run". Matches part of it.'),
          search: z.string().optional().describe('Only messages whose JSON contains this text, e.g. a thread id or a word from an error.'),
          errorsOnly: z.boolean().optional().describe('Only protocol errors and tool results that report an error.'),
          includeUi: z.boolean().optional().describe('Also show the board UI’s own calls (board-ui), which are left out by default.'),
          includeHeartbeats: z.boolean().optional().describe('Also show stream heartbeats, which are left out by default.'),
          after: z.number().int().nonnegative().optional().describe('Only messages after this sequence number, e.g. the cursor from an earlier call.'),
          limit: z.number().int().positive().max(300).optional().describe('At most this many of the newest matching messages. Default 60.'),
          full: z.boolean().optional().describe('Include each message in full, as JSON. Long strings in it are shortened.'),
        }),
        annotations: { readOnlyHint: true },
      },
      async (args) => {
        const source = args.after === undefined ? wire.recent(2000).entries : wire.after(args.after, 2000).entries;
        const matching = source.filter(
          (entry) =>
            (args.includeUi || entry.peer !== 'board-ui') &&
            (args.includeHeartbeats || entry.method !== 'notifications/events/heartbeat') &&
            contains(entry.peer, args.peer) &&
            contains(entry.method, args.method) &&
            contains(entry.name, args.name) &&
            (!args.search || contains(JSON.stringify(entry.message), args.search)) &&
            (!args.errorsOnly || failed(entry)),
        );
        const shown = matching.slice(-(args.limit ?? 60));
        const body = shown.map((entry) => (args.full ? `${wireLine(entry)}\n${JSON.stringify(entry.message, null, 2)}\n` : wireLine(entry)));
        const text = [
          body.length ? body.join('\n') : 'Nothing matches.',
          '',
          `${shown.length} of ${matching.length} matching messages. cursor: ${wire.cursor}. Pass after: ${wire.cursor} to see only newer ones.${args.full ? '' : ' Set full: true for whole messages.'}`,
        ].join('\n');
        return ok(text);
      },
    );
  }
}
