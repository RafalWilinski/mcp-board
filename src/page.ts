/**
 * Who may use the tools that exist for the board's own page.
 *
 * Adding an agent starts a process on this machine, and checking an MCP server
 * given as a command runs that command. Those tools are for the person looking
 * at the board, not for whichever model happens to be connected to it, so they
 * exist in a request only when it comes from one of two places:
 *
 *   - the page this board served, which sends back the token the board put in it;
 *   - a client that declares the MCP Apps extension: a host that shows the page
 *     and, by that extension's rules, keeps tools marked for the app away from
 *     its model.
 *
 * Every other client is not shown them in `tools/list` and is refused if it
 * calls one by name.
 *
 * This keeps a model from being talked into starting a process by text in a
 * thread. It is not a boundary between the users of one machine: whoever can
 * open the page can read its token.
 */
import { timingSafeEqual } from 'node:crypto';
import type { AuthInfo, McpRequestContext } from '@modelcontextprotocol/server';
import { EXT_APPS, ErrorCode, declaresExtension, jsonRpcError, readEnvelope } from './protocol.ts';

/** The tools only the page uses. `board_open` is not one: it is how a model shows the page. */
export const PAGE_TOOLS: ReadonlySet<string> = new Set([
  'board_snapshot',
  'board_wait',
  'board_wire',
  'agent_start',
  'agent_connect',
  'agent_detail',
  'agent_models',
  'agent_update',
  'agent_resume',
  'agent_mcp_check',
  'agent_mcp_sign_in',
  'agent_stop',
]);

/** The page sends its token in this header on every request. */
export const PAGE_TOKEN_HEADER = 'board-page-token';
/** The page finds its token in the `<meta>` tag of this name. */
export const PAGE_TOKEN_META = 'board-page-token';
/**
 * A 2025-era client declares its extensions once, in `initialize`, and its later requests cannot be told apart.
 * The stdio bridge, which sees the whole session, repeats what its client declared in this header.
 */
export const CLIENT_EXTENSIONS_HEADER = 'board-client-extensions';

const PAGE_SCOPE = 'board:page';
/** How the HTTP front tells the server it builds for a request that the request may use the page's tools. */
const PAGE_AUTH: AuthInfo = { token: 'page', clientId: 'board-page', scopes: [PAGE_SCOPE] };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

function sameToken(sent: string, token: string): boolean {
  const a = Buffer.from(sent);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether a request comes from the board's page or from a host that shows it. */
export function fromThePage(request: Request, message: unknown, token: string): boolean {
  const sent = request.headers.get(PAGE_TOKEN_HEADER);
  if (sent && sameToken(sent, token)) return true;
  const params = isObject(message) && isObject(message.params) ? message.params : {};
  if (declaresExtension(readEnvelope(params._meta), EXT_APPS)) return true;
  const relayed = request.headers.get(CLIENT_EXTENSIONS_HEADER) ?? '';
  return relayed.split(',').some((extension) => extension.trim() === EXT_APPS);
}

/** What to pass to the SDK's handler with a request that may use the page's tools. */
export const pageAccess = (allowed: boolean): { authInfo: AuthInfo } | undefined => (allowed ? { authInfo: PAGE_AUTH } : undefined);

/** Read back by the server factory: whether the request it is building a server for may use the page's tools. */
export const mayUsePageTools = (ctx: McpRequestContext): boolean => ctx.authInfo?.scopes.includes(PAGE_SCOPE) ?? false;

/**
 * The answer to a call of one of the page's tools from anyone else. It carries `pageOnly` so the page itself, holding
 * the token of a board that has since restarted, knows to fetch its new one.
 */
export function pageOnlyResponse(id: unknown, name: string): Response {
  return jsonRpcError(
    id,
    ErrorCode.InvalidParams,
    `${name} is one of the tools for the board's own page. They are offered to that page and to hosts that declare the MCP Apps extension, not to other clients.`,
    { pageOnly: true },
  );
}
