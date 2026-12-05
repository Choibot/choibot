import { describe, it, expect } from "vitest";
import { sleptFor, watchWake, TICK_MS, type WakeAgent } from "./wake.js";

describe("sleptFor", () => {
  it("is 0 for a normal tick and for a small delay", () => {
    expect(sleptFor(0, TICK_MS)).toBe(0);
    expect(sleptFor(0, TICK_MS + 5_000)).toBe(0);
    // Exactly 60 s more than the tick: not more than 60 s.
    expect(sleptFor(0, TICK_MS + 60_000)).toBe(0);
  });
  it("gives the lost time when the wall clock jumps more than 60 s", () => {
    expect(sleptFor(0, TICK_MS + 60_001)).toBe(60_001);
    expect(sleptFor(1_000, 1_000 + TICK_MS + 600_000)).toBe(600_000);
  });
  it("ignores a jump back of the clock", () => {
    expect(sleptFor(1_000_000, 0)).toBe(0);
  });
});

// A made-up clock and a made-up store: tick() is called by hand.
function setup(agents: WakeAgent[]) {
  let t = 1_700_000_000_000;
  const marked: { id: string; at: number }[] = [];
  const events: { type: "agent-slept"; agentId: string; at: number | null }[] = [];
  const watch = watchWake({
    now: () => t,
    list: async () => agents,
    mark: async (id, at) => {
      const a = agents.find((x) => x.id === id);
      if (!a || a.status !== "running" || a.closedAt !== undefined) return false;
      marked.push({ id, at });
      return true;
    },
    emit: (e) => events.push(e),
    timer: false,
  });
  return { watch, marked, events, step: (ms: number) => { t += ms; }, now: () => t };
}

describe("watchWake", () => {
  const agents = (): WakeAgent[] => [
    { id: "a1", status: "running" },
    { id: "a2", status: "idle" },
    { id: "a3", status: "running", closedAt: 1 },
    { id: "a4", status: "done" },
    { id: "a5", status: "running" },
  ];

  it("marks nothing while the clock moves with the ticks", async () => {
    const s = setup(agents());
    expect(await s.watch.tick()).toBe(0); // the first tick only keeps the time
    for (let i = 0; i < 10; i++) {
      s.step(TICK_MS + 2_000);
      expect(await s.watch.tick()).toBe(0);
    }
    expect(s.marked).toEqual([]);
    expect(s.events).toEqual([]);
  });

  it("after a sleep marks only the open agents that were at work, at the time of the wake", async () => {
    const s = setup(agents());
    await s.watch.tick();
    s.step(TICK_MS + 15 * 60_000);
    expect(await s.watch.tick()).toBe(2);
    expect(s.marked).toEqual([{ id: "a1", at: s.now() }, { id: "a5", at: s.now() }]);
    expect(s.events).toEqual([
      { type: "agent-slept", agentId: "a1", at: s.now() },
      { type: "agent-slept", agentId: "a5", at: s.now() },
    ]);
  });

  it("one sleep gives one mark: the next normal tick marks nothing", async () => {
    const s = setup(agents());
    await s.watch.tick();
    s.step(TICK_MS + 120_000);
    expect(await s.watch.tick()).toBe(2);
    s.step(TICK_MS);
    expect(await s.watch.tick()).toBe(0);
    expect(s.events).toHaveLength(2);
  });

  it("a jump back of the clock marks nothing", async () => {
    const s = setup(agents());
    await s.watch.tick();
    s.step(-3_600_000);
    expect(await s.watch.tick()).toBe(0);
    s.step(TICK_MS);
    expect(await s.watch.tick()).toBe(0);
  });

  it("a store that fails does not stop the watch", async () => {
    let t = 0;
    let fail = true;
    const watch = watchWake({
      now: () => t,
      list: async () => { if (fail) throw new Error("no folder"); return [{ id: "a1", status: "running" }]; },
      mark: async () => true,
      emit: () => {},
      timer: false,
    });
    await watch.tick();
    t += TICK_MS + 90_000;
    expect(await watch.tick()).toBe(0);
    fail = false;
    t += TICK_MS + 90_000;
    expect(await watch.tick()).toBe(1);
  });

  it("with a timer: ticks every 10 s and stops", async () => {
    const calls: number[] = [];
    let cleared = false;
    const watch = watchWake({
      now: () => 0, list: async () => [], mark: async () => false, emit: () => {},
      timer: {
        every: (fn, ms) => { calls.push(ms); void fn; return 7; },
        clear: (h) => { if (h === 7) cleared = true; },
      },
    });
    expect(calls).toEqual([TICK_MS]);
    watch.stop();
    expect(cleared).toBe(true);
  });
});
