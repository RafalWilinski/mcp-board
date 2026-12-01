/**
 * The MCP servers an agent gets: reading what a person pastes, checking that
 * each server answers, and signing in to the ones that use OAuth.
 *
 * Servers are kept in the `mcpServers` shape MCP clients share, so a config
 * copied from Claude Desktop, Claude Code or Cursor works as it is. A person
 * can also paste a single line: a URL, a command that starts a server, or the
 * `claude mcp add …` line a server's own instructions give.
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
 * its name and `serverWhere`, the host of its URL or the program and package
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

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * Where a server is, as far as anyone may see: the host of its URL, or the program it starts and, when that program
 * is one that runs a package, the package. The rest of a URL and every other argument are left out, because that is
 * where keys are put.
 */
export function serverWhere(config: Json): string {
  if (typeof config.url === 'string') {
    try {
      return new URL(config.url).host;
    } catch {
      return 'a URL';
    }
  }
  return [programOf(config.command), packageOf(config)].filter(Boolean).join(' ') || 'a command';
}

export function summarise(servers: McpServers): McpServerSummary[] {
  return Object.entries(servers).map(([name, config]) => ({ name, where: serverWhere(config) }));
}

/** The program a command starts, by name alone: no folder, and nothing that follows the name, whatever was typed after it. */
const programOf = (command: unknown) => (String(command ?? '').trim().split(/\s+/)[0]!.split(/[\\/]/).pop() ?? '').match(/^[\w.@+-]*/)![0];

/** A package or image name: `@scope/pkg@1.2`, `mcp-server-fetch`, `ghcr.io/org/image:tag`. Nothing with a URL, a query or an assignment in it. */
const PACKAGE = /^@?[a-z0-9][\w.-]*(\/[\w.-]+)*(@[\w.^~-]+)?(:[\w.-]+)?$/i;

/**
 * How a program that runs a package is told which one: the words that come first (`pipx run`), the flags that stand
 * alone, the flags that take a value, and the flags whose value is the package itself.
 */
interface Runner {
  sub?: string[];
  alone: string[];
  valued: string[];
  names?: string[];
}
const NODE: Runner = {
  alone: ['-y', '--yes', '-q', '--quiet', '--no', '--no-install', '--prefer-offline', '--prefer-online', '--offline', '--bun', '--silent', '--verbose'],
  valued: ['--registry', '--cache'],
  names: ['-p', '--package'],
};
const UV: Runner = {
  alone: ['-q', '--quiet', '-v', '--verbose', '--isolated', '--no-cache', '-n', '--refresh', '--offline', '--native-tls'],
  valued: ['--python', '-p', '--with', '--index-url', '-i', '--extra-index-url', '--index', '--default-index'],
  names: ['--from'],
};
const CONTAINER: Runner = {
  sub: ['run'],
  alone: ['-i', '-t', '-it', '-ti', '--rm', '--init', '--interactive', '--tty', '--read-only'],
  valued: ['-e', '--env', '--env-file', '-v', '--volume', '--mount', '--name', '-p', '--publish', '--network', '--net', '-w', '--workdir', '-u', '--user', '--platform', '--entrypoint', '-l', '--label', '--add-host', '-m', '--memory', '--cpus', '--pull', '-h', '--hostname'],
};
const RUNNERS: Record<string, Runner[]> = {
  npx: [NODE],
  bunx: [NODE],
  pnpx: [NODE],
  npm: [{ ...NODE, sub: ['exec'] }, { ...NODE, sub: ['x'] }],
  pnpm: [{ ...NODE, sub: ['dlx'] }],
  yarn: [{ ...NODE, sub: ['dlx'] }],
  bun: [{ ...NODE, sub: ['x'] }],
  uvx: [UV],
  uv: [{ ...UV, sub: ['tool', 'run'] }],
  pipx: [{ sub: ['run'], alone: ['--no-cache', '-q', '--quiet', '-v', '--verbose'], valued: ['--python', '--pip-args', '--index-url', '-i'], names: ['--spec'] }],
  docker: [CONTAINER],
  podman: [CONTAINER],
};

/**
 * The package or image a command runs, when the program is one that runs packages and says plainly which. An
 * argument is never taken for the package because of how it looks: `--api-key mcp_…` looks like one.
 */
function packageOf(config: Json): string | undefined {
  const args: string[] = Array.isArray(config.args) ? config.args.filter(isString) : [];
  for (const runner of RUNNERS[programOf(config.command)] ?? []) {
    const sub = runner.sub ?? [];
    if (!sub.every((word, index) => args[index] === word)) continue;
    const found = firstPlain(args.slice(sub.length), runner);
    return found && PACKAGE.test(found) ? found : undefined;
  }
  return undefined;
}

/** The first argument that is neither a flag nor a flag's value. It gives up at a flag it does not know, since what follows that may be its value. */
function firstPlain(args: string[], runner: Runner): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return args[i + 1];
    if (!arg.startsWith('-')) return arg;
    const cut = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = cut === -1 ? arg : arg.slice(0, cut);
    if (runner.names?.includes(flag)) return cut === -1 ? args[i + 1] : arg.slice(cut + 1);
    if (runner.valued.includes(flag)) i += cut === -1 ? 1 : 0;
    else if (!runner.alone.includes(flag)) return undefined;
  }
  return undefined;
}

/** An error message with everything from the server's config taken out: a failed connection likes to quote the URL it tried, key and all. */
function scrub(message: string, config: Json): string {
  const written = [...Object.values(config.headers ?? {}), ...Object.values(config.env ?? {}), ...(Array.isArray(config.args) ? config.args : [])].filter(isString);
  // Arguments typed into the command itself, after the program.
  if (typeof config.command === 'string') written.push(...config.command.trim().split(/\s+/).slice(1));
  const parts: string[] = [...written];
  if (typeof config.url === 'string') {
    parts.push(config.url);
    try {
      const url = new URL(config.url);
      parts.push(url.href, url.search.slice(1), url.username, url.password, ...url.searchParams.values(), ...url.pathname.split('/').filter((segment) => segment.length >= 16));
    } catch {
      // Not a URL: nothing more to take out.
    }
  }
  // A value written as `${NAME}` is read from the environment when the server starts. What it stands for is as secret as one written out.
  for (const text of [...written, config.url].filter(isString)) {
    for (const [, name] of text.matchAll(/\$\{(?:env:)?(\w+)\}/g)) if (process.env[name!]) parts.push(process.env[name!]!);
  }
  const secrets = parts.filter((part) => part.length >= 8).sort((a, b) => b.length - a.length);
  let text = message;
  for (const secret of secrets) text = text.split(secret).join('…');
  return text.slice(0, 400);
}

/**
 * Reads what a person pasted into servers, keyed by name. Accepts an `mcpServers` JSON object (with or without the
 * `mcpServers` key around it), a single entry on its own, or one server per line. See `fromLine` for what a line
 * may be. What it cannot read it refuses, saying what to paste instead: a guess here ends up as a program that runs.
 */
export function parseMcpServers(input: unknown): McpServers {
  const servers: McpServers = {};
  for (const [name, entry] of readEntries(input)) {
    if (!NAME.test(name)) throw new BoardError('invalid', `“${name.slice(0, 40)}” cannot name an MCP server: use letters, digits, - and _, 40 at most.`);
    if (name in servers) throw new BoardError('invalid', `Two of these servers would be named “${name}”. Put a name of your own before one of them, as in: other-${name}: <url or command>.`);
    const config = normalise(entry);
    if (isRecord(config) && typeof config.url === 'string' && !URL.canParse(config.url)) {
      // Said without the address itself, which may end in a key.
      throw new BoardError('invalid', `The address of “${name}” cannot be read as a URL. It starts ${startOf(config.url)}: check the host and the port.`);
    }
    const result = validateMcpServerConfig(name, config);
    if (result.kind === 'invalid') throw new BoardError('invalid', isRecord(config) ? scrub(result.error, config) : result.error);
    servers[name] = result.config;
  }
  return limitMcpServers(servers);
}

/** The scheme, host and port of an address: the part that never holds a key. */
const startOf = (url: string) => (url.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?[^/?#]{0,80}/i)?.[0] ?? 'oddly').replace(/\/\/[^@/]*@/, '//');

/** Refuses more servers than an agent may have. */
export function limitMcpServers(servers: McpServers): McpServers {
  if (Object.keys(servers).length > MAX_SERVERS) throw new BoardError('invalid', `An agent can have ${MAX_SERVERS} MCP servers at most.`);
  return servers;
}

const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
/** One server's own config, as opposed to an object that holds servers by name. */
const isEntry = (value: unknown): value is Json => isRecord(value) && (typeof value.url === 'string' || typeof value.command === 'string');

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BoardError('invalid', `That looks like JSON but does not parse: ${(error as Error).message}`);
  }
}

const ONE_PER_LINE = 'Paste the whole JSON block, braces included, or one server per line: its URL, or the command that starts it.';

/** The servers in what was pasted, each with its name, not yet checked. */
function readEntries(input: unknown): Array<[string, unknown]> {
  if (input === undefined || input === null) return [];
  let value: unknown = input;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    if (text.startsWith('[')) {
      const toml = /^\[\s*[\w."'-]+\s*\]/.test(text);
      throw new BoardError('invalid', toml ? `That is a TOML config, as Codex keeps. ${ONE_PER_LINE}` : `That is a JSON list, and MCP servers are an object keyed by server name. ${ONE_PER_LINE}`);
    }
    // One server lifted out of a config file, with its key but without the braces around it.
    if (/^"[^"\n]*"\s*:\s*\{/.test(text)) value = parseJson(`{${text.replace(/,\s*$/, '')}}`);
    else if (text.startsWith('{')) value = parseJson(text);
    else {
      const lines = text.split('\n').map((line) => line.trim());
      // Blank lines and comments say nothing about a server.
      return lines.filter((line) => line && !/^(#|\/\/)/.test(line)).map(fromLine);
    }
  }
  if (!isRecord(value)) throw new BoardError('invalid', 'MCP servers are an object keyed by server name.');
  // A single entry pasted on its own: `{ "url": … }` or `{ "command": … }`.
  if (isEntry(value)) return [[suggestName(normalise(value) as Json), value]];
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
  // A command typed with its arguments in one string, `"command": "npx -y pkg"`, is not a program by that name.
  // A path may have spaces of its own, so one that starts like a path is left whole.
  const typed = typeof copy.command === 'string' ? copy.command.trim() : '';
  if (/\s/.test(typed) && !(Array.isArray(copy.args) && copy.args.length > 0) && !/^([/~.]|[A-Za-z]:\\)/.test(typed)) {
    [copy.command, ...copy.args] = words(typed);
  }
  return copy;
}

/** Splits a line the way a shell does: on spaces, with quotes holding words together. */
function words(line: string): string[] {
  return (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
}

/** Programs that start other things. A line that begins with one is a command, whatever follows; a word before one is a name for the server. */
const PROGRAM = /^(npx|bunx|pnpx|uvx|pipx|npm|pnpm|yarn|node|bun|deno|tsx|python3?|uv|docker|podman|go|cargo|dotnet|java|ruby|php|env|sh|bash|zsh|cmd|powershell|pwsh)(\.exe)?$/i;

/** An http(s) URL, or an address written without its scheme: `mcp.linear.app/mcp`, `localhost:8787/mcp`. A bare `server.py` is a file, so a port or a path is what makes it an address. */
function address(word: string): string | undefined {
  if (/^https?:\/\//i.test(word)) return word;
  const bare = word.match(/^((?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(:\d{2,5})?(\/\S*)?$/i);
  if (!bare || (!bare[2] && !bare[3])) return undefined;
  return `${/^(localhost|\d)/i.test(bare[1]!) ? 'http' : 'https'}://${word}`;
}

const URL_LINE = 'A line for a server reached by URL is the URL alone, or a name and the URL. To send a header with it, paste the JSON form: {"name": {"url": "https://…", "headers": {"Authorization": "Bearer …"}}}.';

/**
 * One line as one server. In the order they are tried:
 *
 *   claude mcp add …                 a line copied from another client's instructions, read for the server in it
 *   name=https://…  name: …          a name of your own, then a URL or a command
 *   KEY=value … command              variables set before a command, as a shell reads them
 *   https://…  mcp.linear.app/mcp    a URL, with or without its scheme
 *   linear https://…  pw npx …       a name, then a URL or a command that begins with a well-known program
 *   github-mcp-server stdio          anything else is a command and its arguments, exactly as typed
 */
function fromLine(line: string): [string, Json] {
  const all = words(line);
  const piece = /^[[\]{}]/.test(line) || /^"[^"]*"\s*:/.test(line) || all[1] === '=' || /^[\w.-]+=$/.test(all[0] ?? '');
  if (piece || all.length === 0) throw new BoardError('invalid', `One of these lines is a piece of a config file, not a server. ${ONE_PER_LINE}`);
  if (all[1] === 'mcp' && (all[2] === 'add' || all[2] === 'add-json')) return fromAddCommand(all);

  const pair = all[0]!.match(/^([A-Za-z0-9_-]{1,40})[=:](https?:\/\/\S+)$/i);
  if (pair) {
    if (all.length > 1) throw new BoardError('invalid', URL_LINE);
    return [pair[1]!, { url: pair[2] }];
  }
  let name: string | undefined;
  let rest = all;
  if (rest.length > 1 && /^[A-Za-z0-9_-]{1,40}:$/.test(rest[0]!)) [name, rest] = [rest[0]!.slice(0, -1), rest.slice(1)];

  const env: Record<string, string> = {};
  while (rest.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]!)) {
    const at = rest[0]!.indexOf('=');
    env[rest[0]!.slice(0, at)] = rest[0]!.slice(at + 1);
    rest = rest.slice(1);
  }
  const hasEnv = Object.keys(env).length > 0;
  if (rest.length === 0) throw new BoardError('invalid', 'One of these lines sets a variable but names no command to start.');

  // A name before the server itself: only when what follows is plainly a server, so that `github-mcp-server stdio`
  // stays the command it is. For any other command, name it with a colon: `files: my-server /some/folder`.
  const plain = (word: string) => PROGRAM.test(word.split(/[\\/]/).pop()!);
  if (name === undefined && !hasEnv && rest.length > 1 && NAME.test(rest[0]!) && !plain(rest[0]!) && (address(rest[1]!) || plain(rest[1]!))) {
    [name, rest] = [rest[0]!, rest.slice(1)];
  }

  const url = address(rest[0]!);
  if (url) {
    if (rest.length > 1 || hasEnv) throw new BoardError('invalid', URL_LINE);
    return [name ?? suggestName({ url }), { url }];
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rest[0]!)) throw new BoardError('invalid', 'A server reached by URL starts with http:// or https://.');
  if (rest.some((word) => /^(&&|\|\||[|;<>]|>>)$/.test(word))) {
    throw new BoardError('invalid', 'A server is one command with its arguments. This line strings several together (&&, |, ;), which only a shell can run.');
  }
  // Run to check it, this would change another app's settings.
  if (rest.slice(0, 6).some((word) => word === 'install' || word === 'add-mcp' || word === '--add-mcp')) {
    throw new BoardError('invalid', 'That is a command that installs a server into another app, and checking it would run it. Paste the command that starts the server instead, or its URL.');
  }
  const config: Json = { command: rest[0], args: rest.slice(1), ...(hasEnv ? { env } : {}) };
  return [name ?? suggestName(config), config];
}

/**
 * A line copied from another client's instructions: `claude mcp add …`, and the `codex` and `gemini` commands of the
 * same shape. It is read for the server it describes and never run: running it would add the server to that client.
 */
function fromAddCommand(all: string[]): [string, Json] {
  const refuse = (why: string) => new BoardError('invalid', `${why} Paste the server by itself instead: its URL, or the command that starts it.`);
  const rest = all.slice(3);
  const positional: string[] = [];
  const headers: Record<string, string> = {};
  const env: Record<string, string> = {};
  let transport: string | undefined;
  let url: string | undefined;
  let command: string[] | undefined;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (word === '--') {
      command = rest.slice(i + 1);
      break;
    }
    if (!word.startsWith('-')) {
      positional.push(word);
      // After the name and a command, the rest is that command's own arguments.
      if (positional.length === 2 && all[2] === 'add' && !address(word)) {
        command = rest.slice(i);
        break;
      }
      continue;
    }
    const cut = word.startsWith('--') ? word.indexOf('=') : -1;
    const flag = cut === -1 ? word : word.slice(0, cut);
    const value = () => (cut === -1 ? rest[++i] : word.slice(cut + 1)) ?? '';
    if (flag === '-t' || flag === '--transport') transport = value();
    else if (flag === '-s' || flag === '--scope') value();
    else if (flag === '--url') url = value();
    else if (flag === '--bearer-token-env-var') headers.Authorization = `Bearer \${${value()}}`;
    else if (flag === '-H' || flag === '--header') {
      const header = value();
      const at = header.indexOf(':');
      if (at > 0) headers[header.slice(0, at).trim()] = header.slice(at + 1).trim();
    } else if (flag === '-e' || flag === '--env') {
      const pair = value();
      const at = pair.indexOf('=');
      if (at > 0) env[pair.slice(0, at)] = pair.slice(at + 1);
    } else throw refuse(`A “${all[0]} mcp ${all[2]}” line is read for its server, but its ${flag} option is not one this knows.`);
  }
  const name = positional[0];
  if (!name) throw refuse('That line does not name its server.');
  if (all[2] === 'add-json') {
    const entry = parseJson(positional[1] ?? '');
    if (!isEntry(entry)) throw refuse('The JSON in that line has neither a url nor a command.');
    return [name, entry];
  }
  url ??= command ? undefined : address(positional[1] ?? '');
  if (url) return [name, { url, ...(Object.keys(headers).length > 0 ? { headers } : {}), ...(transport === 'sse' ? { type: 'sse' } : {}) }];
  if (!command || command.length === 0) throw refuse('That line names a server but gives no URL or command for it.');
  return [name, { command: command[0], args: command.slice(1), ...(Object.keys(env).length > 0 ? { env } : {}) }];
}

/** A name for a server nobody named: the service in its URL, or the package its command runs, or else the program. Never anything from its other arguments. */
function suggestName(config: Json): string {
  let base: string;
  if (typeof config.url === 'string') {
    // An address that cannot be read is refused by name further on; it needs one to be refused by.
    if (!URL.canParse(config.url)) return 'server';
    const host = new URL(config.url).hostname.replace(/^(www|mcp|api)\./, '');
    base = host === '127.0.0.1' || host === 'localhost' ? `local-${new URL(config.url).port || 'server'}` : host.split('.').slice(0, -1).join('-') || host;
  } else {
    // The package or image it runs, e.g. @scope/server-x, mcp-server-x, ghcr.io/org/x-mcp-server. Otherwise the program itself.
    const segments = (packageOf(config) ?? programOf(config.command)).replace(/(?<=.)[@:][\w.^~-]+$/, '').split('/');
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
