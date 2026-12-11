// server/chief/queue/pageTabAddress.ts — the address of a ticket's page in a tab of its own
// (pageTab.ts). Apart, with no import: server/frontproxy.ts reads it, and must not load the queue.
export const PAGE_TAB_ROUTE = "/page-tab/:key";
export const PAGE_TAB_PREFIX = "/page-tab/";
// The address as it came: /page-tab/<64 lower-case hex>, nothing after it (no query either).
export const PAGE_TAB_URL = /^\/page-tab\/([0-9a-f]{64})$/;

/** A GET of a tab's address: the one request under /page-tab/ that needs no device. */
export function isPageTabRequest(method: string, url: string): boolean {
  return method === "GET" && PAGE_TAB_URL.test(url);
}
