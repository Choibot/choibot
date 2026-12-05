// server/sites/ticket.ts — the end of a site ticket. Keep and Replace act on the copy before the
// person's answer is committed (queue/actions.ts). Any other end of the ticket (No, a withdraw by
// the agent, the agent gone) deletes the offered copy. A kept site never goes here.
import type { ConsoleEvent } from "../events.js";
import type { QueueItem } from "../chief/queue/types.js";
import type { SiteStore } from "./store.js";

const isOpen = (i: QueueItem): boolean => i.status === "open" || i.status === "snoozed";

// Why the offered copy of this ticket goes, or null while the ticket is open or kept its site.
export function siteDropReason(item: QueueItem): string | null {
  if (item.kind !== "site" || !item.site || isOpen(item)) return null;
  const v = item.answer?.value;
  if (v === "keep" || v === "replace") return null;
  if (v === "no") return "no";
  return item.status === "withdrawn" ? (item.lastError ? `withdrawn: ${item.lastError}` : "withdrawn") : item.status;
}

// A hub listener (index.ts): each write of a site ticket that ended with no Keep or Replace.
export function watchSiteTickets(sites: Pick<SiteStore, "drop">, log: (s: string) => void = (s) => console.warn(s)): (e: ConsoleEvent) => void {
  return (e) => {
    if (e.type !== "queue") return;
    const why = siteDropReason(e.item);
    if (why === null) return;
    const id = e.item.site!.id;
    void sites.drop(id, why).catch((err: unknown) => {
      log(`[sites] ${id}: the offered copy was not removed: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
}

// The site ids of the open site tickets (the sweep at start keeps their copies).
export function openSiteIds(items: readonly QueueItem[]): Set<string> {
  return new Set(items.flatMap((i) => (i.kind === "site" && i.site && isOpen(i) ? [i.site.id] : [])));
}
