/**
 * The MCP servers an agent gets: reading what a person pastes, checking that
 * each server answers, and signing in to the ones that use OAuth.
 *
 * Servers are kept in the `mcpServers` shape MCP clients share, so a config
 * copied from Claude Desktop, Claude Code or Cursor works as it is. A person
 * can also paste a single line: a URL, or a command that starts a server.
 *
 * Checking and signing in use Pi's own MCP connection and its credential
 * store (~/.pi/agent/mcp-auth.json, keyed by server name and URL). A Pi agent
 * started by this board connects with the same code and the same store, so a
 * sign-in done here is the one its runs use, and `pi mcp login` and the board
 * share sign-ins too. Pi does not export these, so they are imported from the
 * pinned package by path.
 *
 * A server's config can hold credentials anywhere: a header, an environment
 * variable, an argument, a key in its URL. So a config is never shown: not to
 * clients, not in events, not in the wire log. What may be seen of a server is
 * its name and `serverWhere`, the host of its URL or the command and package
 * it runs.
 */
import { validateMcpServerConfig } from '@earendil-works/pi-mcp';
import {
  McpOAuthCredentialStore,
  McpServerConnection,
  createDefaultTransport,
  signInMcpServer,
} from '../node_modules/@earendil-works/pi-coding-agent/dist/extensions/mcp/runtime.js';
import { BoardError } from './board.ts';

type Json = Record<string, any>;
export type McpServers = Record<string, Json>;

export interface McpServerStatus {
  name: string;
  /** `connected`, `needs sign-in` (an OAuth server with no sign-in yet), or `failed`. */
  state: 'connected' | 'needs sign-in' | 'failed';
  tools: string[];
  error?: string;
  /** Where it is, as far as anyone may see: see `serverWhere`. */
  where: string;
  checkedAt: string;
}

/** What anyone may see of a server. */
export interface McpServerSummary {
  name: string;
  where: string;
}

const MAX_SERVERS = 12;
const NAME = /^[A-Za-z0-9_-]{1,40}$/;
const CHECK_MS = 20_000;

/**
 * Where a server is, as far as anyone may see: the host of its URL, or its command and the package it runs.
 * The rest of a URL and the other arguments are left out, because that is where keys are put.
 */
export function serverWhere(config: Json): string {
  if (typeof config.url === 'string') {
    try {
      return new URL(config.url).host;
    } catch {
      return 'a URL';
    }
  }
  return [basename(config.command), packageOf(config)].filter(Boolean).join(' ') || 'a command';
}

export function summarise(servers: McpServers): McpServerSummary[] {
  return Object.entries(servers).map(([name, config]) => ({ name, where: serverWhere(config) }));
}

const basename = (command: unknown) => String(command ?? '').split(/[\\/]/).pop() ?? '';
/** A package or image name: `@scope/pkg@1.2`, `mcp-server-fetch`, `ghcr.io/org/image:tag`. Nothing with a URL, a query or an assignment in it. */
const PACKAGE = /^@?[a-z0-9][\w.-]*(\/[\w.-]+)*(@[\w.^~-]+)?(:[\w.-]+)?$/i;
/** Programs whose first plain argument is the package they run. */
const RUNNER = /^(npx|bunx|pnpx|uvx|pipx)$/;

/**
 * The package or image a command runs, when an argument plainly names one: a scoped package, or a name with
 * `mcp` in it. For a runner such as npx, its first plain argument. Never an argument that could be a credential.
 */
function packageOf(config: Json): string | undefined {
  const args: string[] = Array.isArray(config.args) ? config.args.filter((arg: unknown): arg is string => typeof arg === 'string') : [];
  const named = args.find((arg) => PACKAGE.test(arg) && (arg.startsWith('@') || /mcp/i.test(arg)));
  if (named) return named;
  const first = RUNNER.test(basename(config.command)) ? args.find((arg) => !arg.startsWith('-')) : undefined;
  return first && PACKAGE.test(first) ? first : undefined;
}

/** An error message with everything from the server's config taken out: a failed connection likes to quote the URL it tried, key and all. */
function scrub(message: string, config: Json): string {
  const parts: unknown[] = [...Object.values(config.headers ?? {}), ...Object.values(config.env ?? {}), ...(config.args ?? [])];
  if (typeof config.url === 'string') {
    parts.push(config.url);
    try {
      const url = new URL(config.url);
      parts.push(url.href, url.search.slice(1), url.username, url.password, ...url.searchParams.values(), ...url.pathname.split('/').filter((segment) => segment.length >= 16));
    } catch {
      // Not a URL: nothing more to take out.
    }
  }
  const secrets = parts.filter((part): part is string => typeof part === 'string' && part.length >= 8).sort((a, b) => b.length - a.length);
  let text = message;
  for (const secret of secrets) text = text.split(secret).join('…');
  return text.slice(0, 400);
}

/**
 * Reads what a person pasted into servers, keyed by name. Accepts an `mcpServers` JSON object (with or without
 * the `mcpServers` key around it), a single entry on its own, or one server per line: a URL, or a command with
 * its arguments, either one optionally preceded by a name (`linear https://mcp.linear.app/mcp`).
 */
export function parseMcpServers(input: unknown): McpServers {
  const servers: McpServers = {};
  for (const [name, entry] of readEntries(input)) {
    if (!NAME.test(name)) throw new BoardError('invalid', `“${name}” cannot name an MCP server: use letters, digits, - and _.`);
    if (name in servers) throw new BoardError('invalid', `Two of these servers would be named “${name}”. Put a name of your own before one of them, as in: other-${name} <url or command>.`);
    const result = validateMcpServerConfig(name, normalise(entry));
    if (result.kind === 'invalid') throw new BoardError('invalid', result.error);
    servers[name] = result.config;
  }
  return limitMcpServers(servers);
}

/** Refuses more servers than an agent may have. */
export function limitMcpServers(servers: McpServers): McpServers {
  if (Object.keys(servers).length > MAX_SERVERS) throw new BoardError('invalid', `An agent can have ${MAX_SERVERS} MCP servers at most.`);
  return servers;
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
/** One server's own config, as opposed to an object that holds servers by name. */
const isEntry = (value: unknown): value is Json => isRecord(value) && (typeof value.url === 'string' || typeof value.command === 'string');

/** The servers in what was pasted, each with its name, not yet checked. */
function readEntries(input: unknown): Array<[string, unknown]> {
  if (input === undefined || input === null) return [];
  let value = input;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    if (!text.startsWith('{')) return text.split('\n').map((line) => line.trim()).filter(Boolean).map(fromLine);
    try {
      value = JSON.parse(text);
    } catch (error) {
      throw new BoardError('invalid', `That looks like JSON but does not parse: ${(error as Error).message}`);
    }
  }
  if (!isRecord(value)) throw new BoardError('invalid', 'MCP servers are an object keyed by server name.');
  // A single entry pasted on its own: `{ "url": … }` or `{ "command": … }`.
  if (isEntry(value)) return [[suggestName(value), value]];
  // The wrapper other clients' config files put around their servers. A server that is itself named `servers`
  // or `mcpServers` is an entry, not a wrapper, and is read as one.
  for (const key of ['mcpServers', 'servers']) {
    const inner = value[key];
    if (isRecord(inner) && !isEntry(inner)) return Object.entries(inner);
  }
  return Object.entries(value);
}

/** Fields other clients spell differently. */
function normalise(entry: unknown): unknown {
  if (!entry || typeof entry !== 'object') return entry;
  const copy: Json = { ...(entry as Json) };
  // Claude Code and VS Code write the transport as `type: "streamable-http"`/`"sse"`/`"local"`; Pi wants `http`, `stdio` or none.
  if (copy.type === 'streamable-http' || copy.type === 'sse') copy.type = copy.type === 'sse' ? 'sse' : 'http';
  if (copy.type === 'local' || copy.type === 'remote') delete copy.type;
  if (copy.serverUrl && !copy.url) (copy.url = copy.serverUrl), delete copy.serverUrl;
  return copy;
}

function fromLine(line: string): [string, Json] {
  const words = line.match(/"[^"]*"|'[^']*'|\S+/g)!.map((word) => word.replace(/^(["'])(.*)\1$/, '$2'));
  // An optional name first, when the second word is the server itself.
  const named = words.length > 1 && NAME.test(words[0]!) && (isUrl(words[1]!) || !isUrl(words[0]!)) && looksLikeName(words[0]!, words[1]!);
  const [name, rest] = named ? [words[0]!, words.slice(1)] : [undefined, words];
  const config: Json = isUrl(rest[0]!) ? { url: rest[0] } : { command: rest[0], args: rest.slice(1) };
  return [name ?? suggestName(config), config];
}

const isUrl = (word: string) => /^https?:\/\//i.test(word);
/** `linear https://…` is a name and a server; `npx -y pkg` is a command. A name is never followed by a flag, and a command never by a URL. */
const looksLikeName = (first: string, second: string) => isUrl(second) || (!second.startsWith('-') && !/^(npx|uvx|bunx|node|bun|python3?|deno|docker|pnpm|npm|yarn)$/.test(first));

/** A name for a server nobody named: the service in its URL, or the package its command runs. */
function suggestName(config: Json): string {
  let base: string;
  if (typeof config.url === 'string') {
    const host = new URL(config.url).hostname.replace(/^(www|mcp|api)\./, '');
    base = host === '127.0.0.1' || host === 'localhost' ? `local-${new URL(config.url).port || 'server'}` : host.split('.').slice(0, -1).join('-') || host;
  } else {
    // The package or image it runs, e.g. @scope/server-x, mcp-server-x, ghcr.io/org/x-mcp-server. Otherwise the program itself.
    const segments = (packageOf(config) ?? basename(config.command)).replace(/(?<=.)[@:][\w.^~-]+$/, '').split('/');
    const last = segments.pop()!;
    // `@playwright/mcp` is Playwright's server, not one called "mcp".
    const scope = segments.pop()?.replace(/^@/, '');
    base = /^(mcp|server|mcp-server)$/i.test(last) && scope ? scope : last.replace(/^(mcp-server-|server-)/, '').replace(/(-mcp-server|-mcp|-server)$/, '');
  }
  return base.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'server';
}

let credentials: InstanceType<typeof McpOAuthCredentialStore> | undefined;
const store = () => (credentials ??= new McpOAuthCredentialStore());

function connection(name: string, config: Json, cwd: string) {
  return new McpServerConnection({
    entry: { name, config: config as any, source: 'mcp-board', scope: 'extension' },
    cwd,
    createTransport: createDefaultTransport,
    credentials: store(),
    onTools: () => undefined,
  });
}

/** Connects to a server the way a Pi agent would, lists its tools, and disconnects. */
export async function checkMcpServer(name: string, config: Json, cwd: string): Promise<McpServerStatus> {
  const server = connection(name, config, cwd);
  const base = { name, where: serverWhere(config), checkedAt: new Date().toISOString() };
  let late = false;
  const timer = setTimeout(() => ((late = true), void server.close()), CHECK_MS);
  try {
    await server.getClient();
    return { ...base, state: 'connected', tools: server.tools.map((tool: Json) => tool.name) };
  } catch (error) {
    if (server.state === 'needs-auth') return { ...base, state: 'needs sign-in', tools: [] };
    const message = scrub(server.error ?? (error as Error).message, config);
    return { ...base, state: 'failed', tools: [], error: late ? `no answer in ${CHECK_MS / 1000} seconds` : message };
  } finally {
    clearTimeout(timer);
    await server.close().catch(() => undefined);
  }
}

export async function checkMcpServers(servers: McpServers, cwd: string): Promise<McpServerStatus[]> {
  return Promise.all(Object.entries(servers).map(([name, config]) => checkMcpServer(name, config, cwd)));
}

const signIns = new Map<string, AbortController>();

/**
 * Starts signing in to an OAuth server. Resolves with the page to open as soon as there is one, or with
 * `signedIn` when a stored sign-in could simply be refreshed. The sign-in then finishes in the background,
 * when the browser comes back to a callback on this machine; check the server again to see it connected.
 */
export async function startMcpSignIn(name: string, config: Json, cwd: string): Promise<{ authorizationUrl?: string; signedIn?: boolean }> {
  if (typeof config.url !== 'string') throw new BoardError('invalid', `${name} is started as a command; only servers reached by URL sign in.`);
  signIns.get(name)?.abort();
  const abort = new AbortController();
  signIns.set(name, abort);
  setTimeout(() => abort.abort(), 10 * 60_000).unref();

  // Learn what the server asks for (its resource metadata and scope) before signing in.
  const probe = connection(name, config, cwd);
  await probe.getClient().catch(() => undefined);
  await probe.close().catch(() => undefined);

  return new Promise((resolve, reject) => {
    const signingIn = signInMcpServer({
      serverUrl: config.url,
      store: store().forServer(name, config.url),
      settings: probe.oauthSettings(),
      challenge: probe.challenge,
      signal: abort.signal,
      prompt: {
        showAuthorizationUrl: (url: URL) => resolve({ authorizationUrl: url.href }),
        // The browser runs on this machine and returns to the loopback callback, so nothing is pasted.
        promptForRedirectUrl: (signal: AbortSignal) => new Promise<undefined>((done) => signal.addEventListener('abort', () => done(undefined), { once: true })),
      },
    });
    signingIn.then(
      () => resolve({ signedIn: true }),
      (error: Error) => reject(new BoardError('invalid', `Could not sign in to ${name}: ${scrub(error.message, config)}`)),
    ).finally(() => {
      if (signIns.get(name) === abort) signIns.delete(name);
    });
  });
}
