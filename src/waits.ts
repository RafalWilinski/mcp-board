/**
 * Waits held inside a request, known by the id of that request.
 *
 * A client without MCP Tasks waits for a task inside its `task_claim` call. A 2026-07-28 client gives up on such a
 * wait by closing the request, which the server sees. A 2025-era client leaves the request open and says so in a
 * separate `notifications/cancelled`, and the board keeps no session to tie that message to the request it means:
 * all it carries is the request's id.
 *
 * So a cancellation ends every wait of a 2025-era request with that id. Should two clients be using the same id,
 * the one that did not ask gets the answer its wait would have ended with anyway: nothing yet, ask again. Leaving
 * the wait in place is worse. The next task goes to a client that has stopped listening, and sits claimed until its
 * lease runs out.
 */
export class InlineWaits {
  private readonly held = new Map<string, Set<AbortController>>();

  /** A signal that fires when the request ends or a cancellation names it. Call `release` once the wait is over. */
  hold(id: string | number, request: AbortSignal): { signal: AbortSignal; release: () => void } {
    const key = `${typeof id}:${id}`;
    const abort = new AbortController();
    const waits = this.held.get(key) ?? new Set();
    this.held.set(key, waits.add(abort));
    return {
      signal: AbortSignal.any([request, abort.signal]),
      release: () => {
        waits.delete(abort);
        if (waits.size === 0 && this.held.get(key) === waits) this.held.delete(key);
      },
    };
  }

  /** Ends the waits of the requests with this id, and says how many there were. */
  cancel(id: unknown): number {
    if (typeof id !== 'string' && typeof id !== 'number') return 0;
    const waits = this.held.get(`${typeof id}:${id}`);
    for (const abort of waits ?? []) abort.abort();
    return waits?.size ?? 0;
  }
}
