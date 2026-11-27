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

export function standaloneHtml(): string {
  return page().replace('<!--APP_BRIDGE-->', '');
}

export function embeddedHtml(): string {
  return page().replace('<!--APP_BRIDGE-->', () => `<script type="module">${appBridge()}</script>`);
}
