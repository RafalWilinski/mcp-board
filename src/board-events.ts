/**
 * The board's event catalog for MCP Events: one event type per kind of change,
 * plus `board.activity` for all of them. Every type takes the same two
 * optional arguments, `channel` and `threadId`.
 */
import { BOARD_EVENT_TYPES, channelContains } from './board.ts';
import type { BoardEvent } from './board.ts';
import type { EventCatalog } from './events.ts';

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
  'task.activity': 'The claimer did something: ran a tool, or said something while working. Finer-grained than progress.',
  'task.question': 'The claimer is blocked on a question.',
  'task.answered': 'A pending question was answered.',
  'task.completed': 'A task was completed.',
  'task.released': 'A claimed task went back to the pool, by choice or because its lease expired.',
  'agent.started': 'An agent was added to the board. `data.detail.agent` describes it.',
  'agent.stopped': 'An agent was removed from the board, or exited.',
  'agent.updated': 'An agent’s settings changed: its channel, what it takes, its instructions or its MCP servers.',
  'agent.paused': 'The board stopped sending an agent tasks, because it failed several in a row. `data.detail.agent.paused` says why.',
  'agent.resumed': 'Someone let a paused agent take tasks again.',
  'agent.offline': 'An agent the board dispatches to stopped answering.',
  'agent.online': 'An agent that was offline is answering again.',
};

export function eventData(event: BoardEvent): Json {
  const { seq: _seq, id: _id, timestamp: _timestamp, ...data } = event;
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

export const boardCatalog: EventCatalog<BoardEvent> = {
  types: [ACTIVITY_EVENT, ...BOARD_EVENT_TYPES].map((name) => ({ name, description: DESCRIPTIONS[name] ?? name })),
  inputSchema: {
    type: 'object',
    properties: {
      channel: { type: 'string', description: 'Only events in this channel or the channels nested under it, e.g. "dev".' },
      threadId: { type: 'string', description: 'Only events about this thread.' },
    },
    additionalProperties: false,
  },
  payloadSchema: {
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
  },
  matches(name, args, event) {
    if (name !== ACTIVITY_EVENT && name !== event.type) return false;
    if (args.channel && !channelContains(args.channel, event.channel)) return false;
    if (args.threadId && args.threadId !== event.threadId) return false;
    return true;
  },
  data: eventData,
};
