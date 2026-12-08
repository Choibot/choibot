// server/chief/work/sweep.ts — the late line: every 30 minutes, one line to each lead whose list has an
// item with no step for a day, or an answered ticket not sorted for a day. An id is named once in 24 h
// (`marked`); an item that waits for the user, for another open item or on a ticket on hold is never
// late (view.ts). And the one order to label the open items: once for each lead, ever (`labelAsk`).
import type { SessionStore } from "../../agents/store.js";
import { leadId } from "../leads/areas.js";
import type { QueueStore } from "../queue/store.js";
import { factsFor, liveArea } from "./api.js";
import type { GoalStore } from "./goals.js";
import type { WorkStore } from "./store.js";
import { DAY_MS, lines } from "./text.js";
import type { WorkFile, WorkItem } from "./types.js";
import { agentOpen, deriveView } from "./view.js";

export const SWEEP_MS = 30 * 60_000;
const FIRST_MS = 60_000;

export type SweepDeps = {
  store: WorkStore; agents: Pick<SessionStore, "load" | "list">; queue: Pick<QueueStore, "list" | "get">;
  areas: () => Promise<string[]>; // live lead areas (api.ts liveArea): a removed lead gets no line
  notify: (area: string, line: string) => void; cli: string; now: () => number; log?: (s: string) => void;
  goals?: Pick<GoalStore, "list">; // the goals of the user, for the view (api.ts factsFor)
};

const noKind = (f: WorkFile): WorkItem[] => f.items.filter((i) => !i.done && !i.dropped && i.kind === undefined);

// The one order "label your open items": only to a lead whose record is open (not closed, not
// removed) and whose list has an open item with no kind. labelAsk is set first, in the same file
// change that counts the items: a failed write sends no line, and a sent line is never sent again
// (a second sweep, a restart).
async function askLabels(area: string, file: WorkFile, d: SweepDeps, now: number): Promise<void> {
  if (file.labelAsk !== undefined || noKind(file).length === 0) return;
  const rec = await d.agents.load(leadId(area));
  if (!rec || !agentOpen(rec) || rec.removedAt !== undefined) return;
  let n = 0;
  const out = await d.store.update(area, (f) => {
    n = noKind(f).length;
    if (f.labelAsk !== undefined || n === 0) return { error: "no order to send" };
    return { ...f, labelAsk: now };
  }, { existing: true });
  if ("error" in out) return;
  d.notify(area, lines.labelAsk(n, d.cli));
}

export async function sweepOnce(d: SweepDeps): Promise<void> {
  const log = d.log ?? ((s: string): void => console.warn(s));
  let areas: string[];
  try { areas = await d.store.areas(); } catch (err) { log(`[work] sweep: ${(err as Error).message}`); return; }
  for (const area of areas) {
    try {
      const now = d.now();
      if (!(await liveArea(area, d))) continue;
      // No write here: an area removed since areas() stays removed.
      const file = await d.store.peek(area);
      if (!file) continue;
      const view = deriveView(area, file, await factsFor(area, { agents: d.agents, queue: d.queue, now: () => now, ...(d.goals ? { goals: d.goals } : {}) }));
      // Its own try: a failed order does not stop the late line.
      try { await askLabels(area, file, d, now); } catch (err) { log(`[work] label order to ${area}: ${(err as Error).message}`); }
      const fresh = (id: string): boolean => file.marked[id] === undefined || now - file.marked[id]! > DAY_MS;
      const itemIds = [...view.work, ...view.next].filter((r) => r.lateDays >= 1 && fresh(r.id)).map((r) => r.id);
      const ticketIds = view.sort.filter((r) => r.lateDays >= 1 && fresh(r.ticket)).map((r) => r.ticket);
      if (itemIds.length === 0 && ticketIds.length === 0) continue;
      // The mark first: a failed write must not make a line every 30 minutes.
      const out = await d.store.update(area, (f) => {
        const marked = { ...f.marked };
        for (const id of [...itemIds, ...ticketIds]) marked[id] = now;
        return { ...f, marked };
      }, { existing: true });
      if ("error" in out) continue;
      try { d.notify(area, lines.late(itemIds, ticketIds, d.cli)); } catch (err) { log(`[work] no late line to ${area}: ${(err as Error).message}`); }
    } catch (err) {
      log(`[work] sweep of ${area}: ${(err as Error).message}`);
    }
  }
}

export function startWorkSweep(d: SweepDeps, everyMs: number = SWEEP_MS): () => void {
  let busy = false;
  const run = (): void => {
    if (busy) return;
    busy = true;
    void sweepOnce(d).finally(() => { busy = false; });
  };
  const first = setTimeout(run, Math.min(FIRST_MS, everyMs));
  const timer = setInterval(run, everyMs);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
