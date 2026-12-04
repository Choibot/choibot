// The run passes of the secrets (pass.ts): in memory, one owner each, a time limit, an end, a maximum.
import { describe, expect, it } from "vitest";
import { PASS_LIMITS, RunPassFull, RunPassStore, WIDGET_PASSES_PER_AGENT, parsePassOwner } from "./pass.js";

const TASK = "task:price-check";
const WIDGET = "widget:a1/prices";
const MIN = 60_000;

const clock = (start = 5_000_000) => {
  const c = { t: start, now: () => c.t };
  return c;
};

describe("RunPassStore", () => {
  it("makes a pass of 32 random bytes (base64url) that gives its owner", () => {
    const s = new RunPassStore();
    const a = s.make(TASK, MIN);
    const b = s.make(WIDGET, MIN);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b).not.toBe(a);
    expect(s.ownerOf(a)).toBe(TASK);
    expect(s.ownerOf(b)).toBe(WIDGET);
  });

  it("an unknown pass, a near miss, an empty text or no text gives no owner", () => {
    const s = new RunPassStore();
    const a = s.make(TASK, MIN);
    expect(s.ownerOf(`${a.slice(0, -1)}${a.endsWith("A") ? "B" : "A"}`)).toBeNull();
    expect(s.ownerOf(a.slice(0, 20))).toBeNull();
    expect(s.ownerOf("")).toBeNull();
    expect(s.ownerOf(`${a} `)).toBeNull();
    expect(s.ownerOf(undefined as unknown as string)).toBeNull();
    expect(s.ownerOf(["x"] as unknown as string)).toBeNull();
  });

  it("lives until its limit and dies at it (fake clock)", () => {
    const c = clock();
    const s = new RunPassStore({ now: c.now });
    const p = s.make(TASK, 5 * MIN);
    c.t += 5 * MIN - 1;
    expect(s.ownerOf(p)).toBe(TASK);
    c.t += 1;
    expect(s.ownerOf(p)).toBeNull();
    // A dead pass stays dead, and its end finds nothing.
    c.t -= 10;
    expect(s.ownerOf(p)).toBeNull();
    expect(s.end(p)).toBe(false);
  });

  it("cuts the time to the limit of the longest job (721 min)", () => {
    expect(PASS_LIMITS).toEqual({ maxMs: 721 * MIN, max: 200 });
    const c = clock();
    const s = new RunPassStore({ now: c.now });
    const p = s.make(TASK, 100 * PASS_LIMITS.maxMs);
    c.t += PASS_LIMITS.maxMs - 1;
    expect(s.ownerOf(p)).toBe(TASK);
    c.t += 1;
    expect(s.ownerOf(p)).toBeNull();
  });

  it("ends a pass: no owner after it; a second end and an unknown end give false", () => {
    const s = new RunPassStore();
    const p = s.make(TASK, MIN);
    const q = s.make(TASK, MIN);
    expect(s.end(p)).toBe(true);
    expect(s.ownerOf(p)).toBeNull();
    expect(s.end(p)).toBe(false);
    expect(s.end("x".repeat(43))).toBe(false);
    expect(s.end(42 as unknown as string)).toBe(false);
    // The other pass of the same owner lives on.
    expect(s.ownerOf(q)).toBe(TASK);
  });

  it("holds at most `max` live passes of the tasks; a dead one or an ended one makes room", () => {
    const c = clock();
    const s = new RunPassStore({ now: c.now });
    const first = s.make(TASK, MIN);
    for (let i = 1; i < PASS_LIMITS.max; i++) s.make(`task:job-${i}`, 10 * MIN);
    expect(() => s.make(TASK, MIN)).toThrow(RunPassFull);
    expect(s.end(first)).toBe(true);
    const again = s.make(TASK, MIN);
    expect(() => s.make(TASK, MIN)).toThrow(RunPassFull);
    // The dead ones go first: after 10 min every pass is dead, so there is room for a full set.
    c.t += 10 * MIN;
    expect(s.ownerOf(again)).toBeNull();
    for (let i = 0; i < PASS_LIMITS.max; i++) s.make(TASK, MIN);
    expect(() => s.make(TASK, MIN)).toThrow(RunPassFull);
  });

  it("the widgets have a budget of their own: 200 live widget passes do not stop a task, and 200 task passes do not stop a widget", () => {
    expect(WIDGET_PASSES_PER_AGENT).toBe(20);
    const s = new RunPassStore();
    for (let a = 0; a < PASS_LIMITS.max / WIDGET_PASSES_PER_AGENT; a++) {
      for (let i = 0; i < WIDGET_PASSES_PER_AGENT; i++) s.make(`widget:a${a}/w${i}`, MIN);
    }
    expect(() => s.make("widget:a-new/prices", MIN)).toThrow(RunPassFull);
    for (let i = 0; i < PASS_LIMITS.max; i++) expect(s.ownerOf(s.make(TASK, MIN))).toBe(TASK);
    expect(() => s.make(TASK, MIN)).toThrow(RunPassFull);
    expect(() => s.make(WIDGET, MIN)).toThrow(RunPassFull);
  });

  it("at most 20 live widget passes for one agent; another agent still gets one; an ended or a dead pass frees its place", () => {
    const c = clock();
    const s = new RunPassStore({ now: c.now });
    const mine: string[] = [];
    for (let i = 0; i < WIDGET_PASSES_PER_AGENT; i++) mine.push(s.make(`widget:a1/w${i % 3}`, i === 0 ? MIN : 10 * MIN));
    expect(() => s.make("widget:a1/prices", MIN)).toThrow(RunPassFull);
    expect(s.ownerOf(s.make("widget:a2/prices", MIN))).toBe("widget:a2/prices");
    expect(s.ownerOf(s.make(TASK, MIN))).toBe(TASK);
    // An end frees one place.
    expect(s.end(mine[1])).toBe(true);
    s.make("widget:a1/prices", 10 * MIN);
    expect(() => s.make("widget:a1/prices", MIN)).toThrow(RunPassFull);
    // A death frees one place (the first pass lived 1 min).
    c.t += MIN;
    expect(s.ownerOf(mine[0])).toBeNull();
    s.make("widget:a1/prices", MIN);
    expect(() => s.make("widget:a1/prices", MIN)).toThrow(RunPassFull);
  });

  it("parses an owner in one place: its parts, or null", () => {
    expect(parsePassOwner(TASK)).toEqual({ kind: "task", job: "price-check" });
    expect(parsePassOwner(WIDGET)).toEqual({ kind: "widget", agentId: "a1", widgetId: "prices" });
    for (const owner of ["", "task:", "widget:a1", "widget:/prices", "widget:a1/Prices", "agent:a1", 7, null]) expect(parsePassOwner(owner), String(owner)).toBeNull();
  });

  it("refuses an owner that is not a task's or a widget's, and a time that is not more than 0", () => {
    const s = new RunPassStore();
    for (const owner of ["", "task:", "task:Bad Name", "task:a/b", "widget:a1", "widget:a1/", "widget:../x/y", "widget:a1/Prices", "agent:a1", "device:desk", `task:${"a".repeat(42)}`, "task:x\n"]) {
      expect(() => s.make(owner, MIN), owner).toThrow();
    }
    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => s.make(TASK, ttl), String(ttl)).toThrow();
    expect(s.make("task:a", MIN)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.make(`task:${"a".repeat(41)}`, MIN)).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("keeps a hash of each pass, never the pass itself", () => {
    const s = new RunPassStore();
    const p = s.make(TASK, MIN);
    const seen = JSON.stringify(s, (_k, v: unknown) => (Buffer.isBuffer(v) ? v.toString("base64url") : v));
    expect(seen).not.toContain(p);
    expect(seen).toContain(TASK);
  });
});
