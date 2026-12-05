// server/wake.ts — a local edition (server/edition.ts) runs on a computer that sleeps. At wake a
// turn that was in the middle of an answer can end with a network error. The console sees the
// sleep as a jump of the wall clock between two ticks and marks each agent that was at work:
// its pane says "This computer slept", and the person sends "go on". First version: only the
// mark and the line; no message goes to the agent by itself.
//
// The mark is `slept` (the time of the wake) in the agent's record. It goes at the agent's next
// turn start (the UserPromptSubmit hook, agents/api.ts), with an event of `at: null`.
//
// The rule: a tick every 10 s; the wall clock moved more than 10 s + 60 s since the tick before.
// The guest clock can stay behind until its time service steps it after the wake: that step is
// the same jump. A jump back (the clock set back) is not a sleep.
import type { AgentRecord } from "./agents/store.js";

export const TICK_MS = 10_000;
export const SLEEP_MS = 60_000;

// The time lost between two ticks, when it is more than SLEEP_MS; else 0.
export function sleptFor(prev: number, now: number, tickMs = TICK_MS): number {
  const lost = now - prev - tickMs;
  return lost > SLEEP_MS ? lost : 0;
}

export type WakeAgent = Pick<AgentRecord, "id" | "status" | "closedAt">;
export type SleptEvent = { type: "agent-slept"; agentId: string; at: number | null };

type Timer = { every: (fn: () => void, ms: number) => unknown; clear: (handle: unknown) => void };

export type WakeDeps = {
  now?: () => number;
  list: () => Promise<WakeAgent[]>;
  // Sets the mark if the agent is still at work and open (checked again in the record's chain).
  // True: marked.
  mark: (id: string, at: number) => Promise<boolean>;
  emit: (e: SleptEvent) => void;
  // false: no timer (a test calls tick() by hand).
  timer?: Timer | false;
};

const realTimer: Timer = {
  every: (fn, ms) => { const h = setInterval(fn, ms); h.unref(); return h; },
  clear: (h) => clearInterval(h as NodeJS.Timeout),
};

export const atWork = (a: WakeAgent): boolean => a.status === "running" && a.closedAt === undefined;

export function watchWake(deps: WakeDeps): { tick: () => Promise<number>; stop: () => void } {
  const now = deps.now ?? Date.now;
  let prev: number | null = null;

  // Gives the count of agents marked.
  const tick = async (): Promise<number> => {
    const t = now();
    const lost = prev === null ? 0 : sleptFor(prev, t);
    prev = t;
    if (!lost) return 0;
    let count = 0;
    try {
      for (const a of (await deps.list()).filter(atWork)) {
        if (await deps.mark(a.id, t)) {
          count++;
          deps.emit({ type: "agent-slept", agentId: a.id, at: t });
        }
      }
    } catch (e) {
      console.warn("[wake] could not mark the agents:", e instanceof Error ? e.message : e);
    }
    if (count) console.log(`[wake] the computer slept about ${Math.round(lost / 60_000)} min; ${count} agent(s) marked`);
    return count;
  };

  const timer = deps.timer === undefined ? realTimer : deps.timer;
  const handle = timer ? timer.every(() => { void tick(); }, TICK_MS) : null;
  if (timer) void tick();
  return { tick, stop: () => { if (timer) timer.clear(handle); } };
}
