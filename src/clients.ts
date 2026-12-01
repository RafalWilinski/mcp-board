/**
 * What the board has seen of the MCP clients that connected to it: who they
 * are, which protocol revision they speak, and which of the extensions the
 * board builds on they declared or actually used.
 *
 * This is observation, not negotiation. It exists so the UI can tell someone
 * what will and will not work with the client they just connected, from what
 * that client really sent.
 */
import { EXT_EVENTS, EXT_TASKS, META_CLIENT_CAPABILITIES, META_CLIENT_INFO, META_PROTOCOL_VERSION } from './protocol.ts';

const EXT_UI = 'io.modelcontextprotocol/ui';
const MAX_CLIENTS = 24;

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface SeenClient {
  name: string;
  version?: string;
  protocol: string;
  /** A 2025-era client: one handshake, no per-request envelope, so its later calls cannot be told apart. */
  legacy: boolean;
  /** Declared the MCP Tasks extension, so long waits come back as task handles. */
  tasks: boolean;
  /** Declared the MCP Events extension, or called an events method. */
  events: boolean;
  /** Declared the MCP Apps extension, so it can render the board UI. */
  apps: boolean;
  /** Can show a form when a task asks a question. */
  elicitation: boolean;
  firstSeen: string;
  lastSeen: string;
}

export class ClientLog {
  private readonly seen = new Map<string, SeenClient>();
  private readonly onNew?: (client: SeenClient) => void;

  constructor(onNew?: (client: SeenClient) => void) {
    this.onNew = onNew;
  }

  /** Reads one incoming JSON-RPC message. Anything that does not say who sent it is ignored. */
  note(message: unknown): void {
    if (!isObject(message) || !isObject(message.params)) return;
    const meta = isObject(message.params._meta) ? message.params._meta : {};
    const legacy = message.method === 'initialize';
    const info = legacy ? message.params.clientInfo : meta[META_CLIENT_INFO];
    const protocol = legacy ? message.params.protocolVersion : meta[META_PROTOCOL_VERSION];
    const capabilities = legacy ? message.params.capabilities : meta[META_CLIENT_CAPABILITIES];
    if (!isObject(info) || typeof info.name !== 'string' || typeof protocol !== 'string') return;

    const extensions = isObject(capabilities) && isObject(capabilities.extensions) ? capabilities.extensions : {};
    const elicitation = isObject(capabilities) ? capabilities.elicitation : undefined;
    const method = typeof message.method === 'string' ? message.method : '';
    const at = new Date().toISOString();
    const version = typeof info.version === 'string' ? info.version : undefined;
    const key = `${info.name}\n${version ?? ''}\n${protocol}`;

    const known = this.seen.get(key);
    const client: SeenClient = known ?? {
      name: info.name, version, protocol, legacy,
      tasks: false, events: false, apps: false, elicitation: false,
      firstSeen: at, lastSeen: at,
    };
    client.tasks ||= isObject(extensions[EXT_TASKS]);
    client.events ||= isObject(extensions[EXT_EVENTS]) || method.startsWith('events/');
    client.apps ||= isObject(extensions[EXT_UI]);
    client.elicitation ||= isObject(elicitation) && (Object.keys(elicitation).length === 0 || isObject(elicitation.form));
    client.lastSeen = at;
    if (known) return;

    this.seen.set(key, client);
    if (this.seen.size > MAX_CLIENTS) this.seen.delete(this.seen.keys().next().value as string);
    this.onNew?.(client);
  }

  /** Most recently seen first. */
  list(): SeenClient[] {
    return [...this.seen.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }
}
