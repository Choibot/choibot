// src/lib/widgetFaults.test.ts — the script in the frame of a page with the kit finds the faults of the
// drawn page and reports kinds, part names and numbers; the sender uses only the ids of the console.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAULT_GAP_MS } from "../../server/widgets/faults";
import { kitFrame } from "../../server/widgets/kit.fixtures";
import { FAULT_WAIT_MS, faultScript, faultSender, faultsSeen, type FaultsSeen } from "./widgetFaults";

// A page with the kit in its frame, drawn with `data`; gives the reports it posted.
function look(code: string, data: unknown, size: "box" | "large" = "large") {
  const f = kitFrame({ before: faultScript("n1") });
  f.run(code);
  f.send({ data, size });
  f.settle();
  f.timers();
  return f;
}
const faults = (f: ReturnType<typeof look>) => (f.posted.at(-1) as { faults: unknown[] }).faults;

describe("the script in the frame", () => {
  it("a page with no fault: one report with an empty list, the nonce and the size", () => {
    const f = look("kit.page(({ data }) => [kit.hero({ value: data.n }), kit.area({ name: 'Orders', points: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] })])", { n: 5 });
    expect(f.posted).toEqual([{ choibot: 1, nonce: "n1", type: "faults", size: "large", theme: "dark", width: 800, height: 600, faults: [] }]);
  });
  it("names a part with no value by its kind and its place", () => {
    const f = look(`kit.page(() => [kit.hero({ value: undefined }), kit.area({ name: "Secret name", points: [] }),
      kit.sheet(kit.list({ title: "A", rows: [{ label: "x", value: 1 }] }), kit.list({ title: "B", rows: [] }), kit.river({ steps: [] }), kit.stats([{ label: "c", value: "soon" }]))])`, {});
    expect(faults(f)).toEqual([{ kind: "empty", part: "hero", n: 1 }, { kind: "empty", part: "stats", n: 1 }, { kind: "empty", part: "area", n: 1 }, { kind: "empty", part: "river", n: 1 }, { kind: "empty", part: "list", n: 2 }]);
    expect(JSON.stringify(f.posted)).not.toContain("Secret");
  });
  it("names a text that is cut, with the pixels, and not the text", () => {
    const long = "A name that is much longer than its place on the page";
    const f = look("kit.page(({ data }) => [kit.hero({ value: 1 }), kit.sheet(kit.list({ rows: [{ label: data.name, value: 3 }] }))])", { name: long });
    expect(faults(f)).toEqual([{ kind: "cut", part: "list", n: 1, over: long.length * 20 - 800 }]);
    expect(JSON.stringify(f.posted)).not.toContain("name that");
  });
  it("names a page that is wider than its place, and a box that is too high (a page may scroll)", () => {
    for (const [size, want] of [["box", [{ kind: "wide", over: 40 }, { kind: "tall", over: 9 }]], ["large", [{ kind: "wide", over: 40 }]]] as const) {
      const f = kitFrame({ before: faultScript("n1") });
      f.run("kit.page(() => [kit.hero({ value: 1 })])");
      f.send({ data: {}, size });
      f.root.over = 40;
      f.root.querySelector(".k-page")!.over = 9;
      f.timers();
      expect(faults(f)).toEqual(want);
    }
  });
  it("the robot under the edge of the box is no fault", () => {
    const f = kitFrame({ before: faultScript("n1") });
    f.run("kit.page(() => [kit.hero({ value: 1 })])");
    f.send({ data: {}, size: "box" });
    f.root.querySelector(".k-page")!.over = 4;
    f.timers();
    expect(faults(f)).toEqual([]);
  });
  it("the state with no data is not a fault: the page waits, or the page itself says it", () => {
    expect(faults(look("kit.page(() => [])", null))).toEqual([]);
    expect(faults(look("kit.page(() => [kit.empty({ say: 'Nothing yet.' })])", { rows: [] }))).toEqual([]);
  });
  it("an error of the page's function, of its script and of a promise: the message, one time each, two at most", () => {
    const f = look("kit.page(({ data }) => [kit.hero({ value: data.a.b })])", {});
    expect(faults(f)).toEqual([{ kind: "script", pageText: "Cannot read properties of undefined (reading 'b')" }]);
    const g = kitFrame({ before: faultScript("n1") });
    g.emit("error", { error: new Error("boom") });
    g.emit("error", { message: "boom" });
    g.emit("unhandledrejection", { reason: new Error("x".repeat(500)) });
    g.emit("error", { message: "third" });
    expect(g.timers()).toEqual([FAULT_WAIT_MS]); // each new event starts the wait again
    const list = faults(g) as { pageText: string }[];
    expect(list.map((x) => x.pageText.length)).toEqual([4, 200]);
  });
  it("an error that the next data repairs is not in the next report", () => {
    const f = look("kit.page(({ data }) => [kit.hero({ value: data.a.b })])", {});
    expect(faults(f)).toHaveLength(1);
    f.send({ data: { a: { b: 3 } } });
    f.settle();
    f.timers();
    expect(faults(f)).toEqual([]);
  });
  it("calls nothing of the console but this one message", () => {
    const f = look("kit.page(() => [kit.hero({ value: 1 })])", {});
    expect(f.calls).toEqual([]);
    expect(faultScript("n")).not.toMatch(/fetch|XMLHttpRequest|innerHTML|\.(action|ask|refresh|setState)\b/);
  });
});

describe("faultSender", () => {
  const report = (over: number): FaultsSeen => ({ size: "box", theme: "dark", width: 260, height: 180, faults: [{ kind: "wide", over }] });
  let put: ReturnType<typeof vi.fn>;
  beforeEach(() => { vi.useFakeTimers(); put = vi.fn(async () => {}); });
  afterEach(() => { vi.useRealTimers(); });
  const sender = () => faultSender({ agentId: "a1", widgetId: "w1", put });

  it("sends with the ids of the console, whatever the message of the frame says", async () => {
    const said = faultsSeen({ ...report(4), agentId: "a2", widgetId: "w2" })!;
    sender().push("m", said);
    await vi.advanceTimersByTimeAsync(0);
    expect(put.mock.calls).toEqual([["a1", "w1", report(4)]]);
  });
  it("the same report is sent one time for each mount of the frame", async () => {
    const s = sender();
    for (const mount of ["m1", "m1", "m2"]) {
      s.push(mount, report(4));
      await vi.advanceTimersByTimeAsync(FAULT_GAP_MS);
    }
    expect(put).toHaveBeenCalledTimes(2);
  });
  it("sends one report in the gap of the server, the last one", async () => {
    const s = sender();
    s.push("m", report(1));
    await vi.advanceTimersByTimeAsync(0);
    for (const n of [2, 3, 4]) s.push("m", report(n));
    await vi.advanceTimersByTimeAsync(FAULT_GAP_MS - 1);
    expect(put).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(put.mock.calls.map((c) => c[2].faults[0].over)).toEqual([1, 4]);
  });
  it("a failure is quiet, and the same report can go again", async () => {
    put.mockRejectedValueOnce(new Error("429"));
    const s = sender();
    s.push("m", report(1));
    await vi.advanceTimersByTimeAsync(0);
    s.push("m", report(1));
    await vi.advanceTimersByTimeAsync(FAULT_GAP_MS);
    expect(put).toHaveBeenCalledTimes(2);
  });
  it("stops with its frame", async () => {
    const s = sender();
    s.push("m", report(1));
    s.stop();
    await vi.advanceTimersByTimeAsync(FAULT_GAP_MS);
    expect(put).not.toHaveBeenCalled();
  });
});
