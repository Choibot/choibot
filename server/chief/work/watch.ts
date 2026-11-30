// server/chief/work/watch.ts — the work list moves by itself: a worker or a ticket that a lead makes
// for an item is linked at once; a step is written when a linked ticket changes its status or a linked
// worker changes its state; a merged pull request ticket closes its item.
import type { SessionStore } from "../../agents/store.js";
import type { ConsoleEvent, EventHub } from "../../events.js";
import { leadId } from "../leads/areas.js";
import type { QueueStore } from "../queue/store.js";
import type { QueueItem } from "../queue/types.js";
import { LEAD_GONE, factsFor, liveArea } from "./api.js";
import { ITEM_RE, doneItem, linkRef, touchItem, type Res } from "./ops.js";
import type { WorkStore } from "./store.js";
import { lines } from "./text.js";
import type { Facts, WorkFile, WorkItem } from "./types.js";
import { linkedTickets, mergeTargets } from "./view.js";

export const SEEN_MERGED_MAX = 500;
const STATUS_MEMORY_MAX = 5000;
// A worker that flips between working and idle is one step in 5 minutes, not one write on each flip.
export const AGENT_STEP_MIN_MS = 5 * 60_000;
const ITEM_SHAPE_ERR = "item must look like w3";

type Heads = { store: WorkStore; agents: Pick<SessionStore, "load"> };

const isOpen = (i: WorkItem): boolean => !i.done && !i.dropped;
export const isMergedPr = (t: QueueItem): boolean => t.kind === "pr" && t.status === "withdrawn" && t.lastError === "merged";

function prNumber(t: QueueItem): number | null {
  const url = t.pr && "url" in t.pr ? t.pr.url : "";
  const m = /\/pull\/(\d+)$/.exec(url);
  if (m) return Number(m[1]);
  return t.pr && "number" in t.pr && typeof t.pr.number === "number" ? t.pr.number : null;
}

// The check before a spawn or a ticket names an item: only a lead, and only an item that is open
// in the list of its own area.
export async function checkItemOfLead(d: Heads, callerId: string, item: string): Promise<{ area: string } | { error: string; code: 400 | 403 }> {
  if (typeof item !== "string" || !ITEM_RE.test(item)) return { error: ITEM_SHAPE_ERR, code: 400 };
  const rec = await d.agents.load(callerId);
  if (!rec || rec.kind !== "lead" || !rec.area) return { error: "item is for leads only", code: 400 };
  if (rec.removedAt !== undefined) return { error: LEAD_GONE, code: 403 };
  const f = await d.store.peek(rec.area);
  if (!f?.items.some((i) => i.id === item && isOpen(i))) return { error: `no open item ${item} in your list`, code: 400 };
  return { area: rec.area };
}

// After the spawn or the add: the new worker or ticket joins the item. A failure is logged only: the
// worker exists, and the lead can link it by hand.
export async function linkOnCreate(d: Heads, leadRecId: string, item: string, ref: string, log: (s: string) => void = console.warn): Promise<void> {
  try {
    const rec = await d.agents.load(leadRecId);
    if (!rec || rec.kind !== "lead" || !rec.area || rec.removedAt !== undefined) return;
    const at = Date.now();
    await d.store.update(rec.area, (f) => {
      const r = linkRef(f, item, ref, at);
      return "error" in r ? r : r.file;
    }, { existing: true });
  } catch (err) {
    log(`[work] could not link ${ref} to ${item}: ${(err as Error).message}`);
  }
}

export type WatchDeps = {
  hub: EventHub; store: WorkStore; agents: Pick<SessionStore, "load" | "list">; queue: Pick<QueueStore, "list" | "get">;
  areas: () => Promise<string[]>; // live lead areas (api.ts liveArea): a removed lead is skipped
  notify: (area: string, line: string) => void; now?: () => number; log?: (s: string) => void;
};

export function startWorkWatch(d: WatchDeps): () => void {
  const now = (): number => (d.now ?? Date.now)();
  const log = d.log ?? ((s: string): void => console.warn(s));
  // The last status seen of each ticket. A ticket with no entry (first sight after a start) counts
  // as a step only when its status is not "open": a new ticket is not a step of its item.
  const seen = new Map<string, QueueItem["status"]>();

  // The lead area of a record: a lead's own, or the area of the lead that spawned it.
  async function areaOf(agentId: string): Promise<string | null> {
    const rec = await d.agents.load(agentId);
    if (!rec) return null;
    if (rec.kind === "lead") return rec.area ?? null;
    if (!rec.spawnedBy) return null;
    const lead = await d.agents.load(rec.spawnedBy);
    return lead?.kind === "lead" && lead.area && leadId(lead.area) === rec.spawnedBy ? lead.area : null;
  }

  async function areaByTicket(ticketId: string): Promise<string | null> {
    for (const area of await d.store.areas()) {
      const f = await d.store.peek(area);
      if (f?.items.some((i) => isOpen(i) && i.links.tickets.includes(ticketId))) return area;
    }
    return null;
  }

  const factsOf = (area: string, t: QueueItem | null): Promise<Facts> =>
    factsFor(area, { agents: d.agents, queue: d.queue, ...(d.now ? { now: d.now } : {}) }).then((f) =>
      t ? { ...f, tickets: [...f.tickets.filter((x) => x.id !== t.id), t] } : f);

  async function onQueue(t: QueueItem): Promise<void> {
    const prev = seen.get(t.id);
    seen.set(t.id, t.status);
    if (seen.size > STATUS_MEMORY_MAX) seen.delete(seen.keys().next().value as string);
    const stepped = prev === undefined ? t.status !== "open" : prev !== t.status;
    const merged = isMergedPr(t);
    if (!stepped && !merged) return;
    // A worker's record is purged 7 days after it closed: then the item that links the ticket says the area.
    const area = (await areaOf(t.agentId)) ?? (await areaByTicket(t.id));
    // A removed lead: its list does not change and it gets no [work] line.
    if (!area || !(await liveArea(area, d))) return;
    const facts = await factsOf(area, t);
    // A read and a change with no write of a missing file: a lead removed since keeps no folder.
    const f0 = await d.store.peek(area);
    if (!f0) return;
    const mine = (f: WorkFile): WorkItem[] => f.items.filter((i) => isOpen(i) && linkedTickets(i, facts).some((x) => x.id === t.id));
    if (mine(f0).length === 0) return;
    if (!stepped && f0.seenMerged.includes(t.id)) return; // a delivery write of a ticket seen as merged
    const num = prNumber(t);
    const out: string[] = [];
    await d.store.update(area, (f) => {
      out.length = 0;
      let cur: WorkFile = f;
      const items = mine(f);
      if (stepped) for (const i of items) cur = ok(touchItem(cur, i.id, now()), cur);
      if (merged && !f.seenMerged.includes(t.id)) {
        cur = { ...cur, seenMerged: [...cur.seenMerged, t.id].slice(-SEEN_MERGED_MAX) };
        // Only the items that name this pull request (view.ts mergeTargets), not every item of its worker.
        for (const i of mergeTargets(cur.items.filter(isOpen), t, facts)) {
          const text = num !== null ? `Pull request #${num} merged` : "Pull request merged";
          cur = ok(doneItem(cur, i.id, { line: text, by: "console", now: now() }), cur);
          if (num !== null) out.push(lines.merged(i.id, num));
        }
      }
      return cur;
    }, { existing: true });
    for (const line of out) d.notify(area, line);
  }

  async function onAgent(agentId: string): Promise<void> {
    const area = await areaOf(agentId);
    if (!area || !(await liveArea(area, d))) return;
    const f0 = await d.store.peek(area);
    if (!f0) return;
    const stale = (f: WorkFile): WorkItem[] =>
      f.items.filter((i) => isOpen(i) && i.links.agents.includes(agentId) && now() - i.stepAt >= AGENT_STEP_MIN_MS);
    if (stale(f0).length === 0) return;
    await d.store.update(area, (f) => {
      let cur = f;
      for (const i of stale(f)) cur = ok(touchItem(cur, i.id, now()), cur);
      return cur;
    }, { existing: true });
  }

  const unsub = d.hub.subscribe((e: ConsoleEvent) => {
    let job: Promise<void> | null = null;
    if (e.type === "queue") job = onQueue(e.item);
    else if (e.type === "agent-status") job = onAgent(e.agentId);
    job?.catch((err: unknown) => log(`[work] watch: ${(err as Error).message}`));
  });
  return unsub;
}

function ok(r: Res, keep: WorkFile): WorkFile {
  return "error" in r ? keep : r.file;
}
