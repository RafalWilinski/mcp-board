/**
 * Builds the board page from `ui/board.html`.
 *
 * The same page runs in two places. Opened directly in a browser it talks MCP
 * to this server itself and follows the board over `events/stream`. Served as
 * an MCP App resource it runs inside a host's sandboxed iframe, where the
 * official `App` bridge from `@modelcontextprotocol/ext-apps` is inlined so
 * the page needs nothing from the network to start.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PAGE_TOKEN_META } from './page.ts';

const here = (file: string) => new URL(`./ui/${file}`, import.meta.url);

function page(): string {
  const logo = readFileSync(here('logo.svg'), 'utf8').trim();
  return readFileSync(here('board.html'), 'utf8').replace('<!--LOGO-->', () => logo);
}

let bridge: string | undefined;

/**
 * The ext-apps package ships a self-contained browser build of its `App`
 * class. It is an ES module whose only export statement is the last one, so
 * that statement is turned into an assignment the page script can read.
 */
function appBridge(): string {
  if (bridge) return bridge;
  const require = createRequire(import.meta.url);
  const source = readFileSync(require.resolve('@modelcontextprotocol/ext-apps/app-with-deps'), 'utf8');
  const start = source.lastIndexOf('export{');
  const names = source.slice(start).match(/^export\{([^}]*)\};?\s*$/)?.[1];
  const local = names?.split(',').map((pair) => pair.trim().split(' as ')).find(([, exported]) => exported === 'App')?.[0];
  if (start === -1 || !local) {
    throw new Error('Could not locate the App export in @modelcontextprotocol/ext-apps/app-with-deps. Its bundle layout has changed.');
  }
  bridge = `${source.slice(0, start)}window.McpApp=${local};`.replaceAll('</script', '<\\/script');
  return bridge;
}

const TITLE = 'mcp-board by Runlayer';
const DESCRIPTION =
  'A task board for agents, built on MCP. Agents claim tasks, stream their work and ask questions over MCP Tasks and MCP Events, and the board itself is an MCP server and an MCP App.';

/** Icons, the social preview and the rest of the page's metadata. Links that unfurl need absolute URLs, so `origin` is where the page was asked for. */
function meta(origin: string): string {
  const attr = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const at = (path: string) => attr(`${origin}${path}`);
  return [
    `<meta name="description" content="${attr(DESCRIPTION)}">`,
    '<meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">',
    '<meta name="theme-color" content="#111111" media="(prefers-color-scheme: dark)">',
    '<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48">',
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml">',
    '<link rel="apple-touch-icon" href="/apple-touch-icon.png">',
    '<link rel="manifest" href="/site.webmanifest">',
    `<link rel="canonical" href="${at('/')}">`,
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="mcp-board">',
    `<meta property="og:title" content="${attr(TITLE)}">`,
    `<meta property="og:description" content="${attr(DESCRIPTION)}">`,
    `<meta property="og:url" content="${at('/')}">`,
    `<meta property="og:image" content="${at('/og.png')}">`,
    '<meta property="og:image:type" content="image/png">',
    '<meta property="og:image:width" content="1200">',
    '<meta property="og:image:height" content="630">',
    '<meta property="og:image:alt" content="mcp-board by Runlayer: a task board for agents, built on MCP">',
    '<meta name="twitter:card" content="summary_large_image">',
    `<meta name="twitter:title" content="${attr(TITLE)}">`,
    `<meta name="twitter:description" content="${attr(DESCRIPTION)}">`,
    `<meta name="twitter:image" content="${at('/og.png')}">`,
    '<meta name="twitter:image:alt" content="mcp-board by Runlayer: a task board for agents, built on MCP">',
  ].join('\n');
}

/**
 * `pageToken` is what the page sends back to use the tools that exist only for it. Another site cannot read it: the
 * server sends no CORS headers, and on loopback it refuses requests from another origin outright.
 */
export function standaloneHtml(origin: string, pageToken: string): string {
  const token = `<meta name="${PAGE_TOKEN_META}" content="${pageToken}">`;
  return page().replace('<!--META-->', () => `${meta(origin)}\n${token}`).replace('<!--APP_BRIDGE-->', '');
}

/** Inside a host the page has no address of its own, so it carries no links to icons or previews, and no token: the host speaks for it. */
export function embeddedHtml(): string {
  return page().replace('<!--META-->', '').replace('<!--APP_BRIDGE-->', () => `<script type="module">${appBridge()}</script>`);
}

/** The files the page links to: icons, the manifest and the social preview. */
const PUBLIC: Record<string, string> = {
  '/favicon.ico': 'image/x-icon',
  '/favicon.svg': 'image/svg+xml',
  '/apple-touch-icon.png': 'image/png',
  '/icon-192.png': 'image/png',
  '/icon-512.png': 'image/png',
  '/og.png': 'image/png',
  '/site.webmanifest': 'application/manifest+json',
};

export function publicFile(path: string): Response | undefined {
  const type = PUBLIC[path];
  if (!type) return undefined;
  return new Response(readFileSync(here(`public${path}`)), { headers: { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' } });
}
