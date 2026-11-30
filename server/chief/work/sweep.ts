// server/chief/work/sweep.ts — the late line: every 30 minutes, one line to each lead whose list has an
// item with no step for a day, or an answered ticket not sorted for a day. An id is named once in 24 h
// (`marked`); an item that waits for the user or for another open item is never late (view.ts).
import type { SessionStore } from "../../agents/store.js";
import type { QueueStore } from "../queue/store.js";
import { factsFor, liveArea } from "./api.js";
import type { WorkStore } from "./store.js";
import { DAY_MS, lines } from "./text.js";
import { deriveView } from "./view.js";

export const SWEEP_MS = 30 * 60_000;
const FIRST_MS = 60_000;

export type SweepDeps = {
  store: WorkStore; agents: Pick<SessionStore, "load" | "list">; queue: Pick<QueueStore, "list" | "get">;
  areas: () => Promise<string[]>; // live lead areas (api.ts liveArea): a removed lead gets no line
  notify: (area: string, line: string) => void; cli: string; now: () => number; log?: (s: string) => void;
};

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
      const view = deriveView(area, file, await factsFor(area, { agents: d.agents, queue: d.queue, now: () => now }));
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
