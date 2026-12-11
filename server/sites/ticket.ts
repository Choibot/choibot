// server/sites/ticket.ts — the end of a site ticket. Keep and Replace act on the copy before the
// person's answer is committed (queue/actions.ts). Any other end of the ticket (No, a withdraw by
// the agent, the agent gone) deletes the offered copy. A kept site never goes here. The copy of a
// live example (a ticket of another kind) is never kept: every end of its ticket deletes it.
import type { ConsoleEvent } from "../events.js";
import type { QueueItem } from "../chief/queue/types.js";
import type { SiteStore } from "./store.js";

const isOpen = (i: QueueItem): boolean => i.status === "open" || i.status === "snoozed";
// The words of an end with no Keep or Replace: the reason in the sites log.
const endWords = (i: QueueItem): string =>
  i.status === "withdrawn" ? (i.lastError ? `withdrawn: ${i.lastError}` : "withdrawn") : i.status;

// Why the offered copy of this ticket goes, or null while the ticket is open or kept its site.
export function siteDropReason(item: QueueItem): string | null {
  if (item.kind !== "site" || !item.site || isOpen(item)) return null;
  const v = item.answer?.value;
  if (v === "keep" || v === "replace") return null;
  if (v === "no") return "no";
  return endWords(item);
}

// Why the copy of this ticket's live example goes, or null while the ticket is open. Any answer
// is an end: the answer never acts on the copy. An answer can still be undone until the scanner
// closes it (closedAt, queue/deliver.ts): the copy stays until then, so an undo finds it again.
export function liveDropReason(item: QueueItem): string | null {
  if (!item.live || isOpen(item) || item.closedAt === undefined) return null;
  return endWords(item);
}

// A hub listener (index.ts): each write of a site ticket that ended with no Keep or Replace, and
// of a ticket with a live example that ended.
export function watchSiteTickets(sites: Pick<SiteStore, "drop">, log: (s: string) => void = (s) => console.warn(s)): (e: ConsoleEvent) => void {
  const drop = (id: string, why: string): void => {
    void sites.drop(id, why).catch((err: unknown) => {
      log(`[sites] ${id}: the offered copy was not removed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  return (e) => {
    if (e.type !== "queue") return;
    const why = siteDropReason(e.item);
    if (why !== null) drop(e.item.site!.id, why);
    const live = liveDropReason(e.item);
    if (live !== null) drop(e.item.live!.id, live);
  };
}

// The site ids of the copies of the open tickets: a site ticket's, and a live example's, also of
// an answer not yet closed (an undo can open its ticket again). The sweep at start keeps them.
export function openSiteIds(items: readonly QueueItem[]): Set<string> {
  return new Set(items.flatMap((i) => [
    ...(isOpen(i) && i.kind === "site" && i.site ? [i.site.id] : []),
    ...(i.live && (isOpen(i) || i.closedAt === undefined) ? [i.live.id] : []),
  ]));
}
