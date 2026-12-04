// server/widgets/faults.test.ts — what stays of a fault report: known kinds, known part names, whole
// numbers, and the cut message of a script error. Nothing else of the page reaches the file.
import { describe, expect, it } from "vitest";
import { cleanFaults, FAULT_PARTS, FAULT_TEXT, faultLine, FAULTS_MAX, type Fault } from "./faults.js";
import { LIMITS } from "./paths.js";

const body = (faults: unknown, more: object = {}) => ({ size: "box", theme: "dark", width: 260, height: 180, faults, ...more });
const kept = (faults: unknown[]) => cleanFaults(body(faults), 7)!.faults;

describe("cleanFaults", () => {
  it("keeps each known fault with only its own fields, and takes the time of the server", () => {
    const faults = [
      { kind: "script", pageText: "x is not defined" }, { kind: "cut", part: "stats", n: 1, over: 12 },
      { kind: "empty", part: "area", n: 2 }, { kind: "wide", over: 40 }, { kind: "tall", over: 8 },
    ];
    const dirty = faults.map((f) => ({ ...f, label: "Orders", value: 41, html: "<b>" }));
    expect(cleanFaults({ ...body(dirty), at: 1, agentId: "a2", widgetId: "w2", path: "../x", data: { secret: 1 } }, 7))
      .toEqual({ at: 7, size: "box", width: 260, height: 180, theme: "dark", faults });
  });
  it("a page with no fault is a report too", () => {
    expect(cleanFaults(body([]), 7)?.faults).toEqual([]);
  });
  it("drops an unknown kind, an unknown part name and what is not a number", () => {
    expect(kept([
      { kind: "note", pageText: "hello" }, { kind: "cut", part: "Orders of today", n: 1, over: 3 }, { kind: "cut", part: "stats", n: "1", over: 3 },
      { kind: "cut", part: "stats", n: 1, over: "wide" }, { kind: "cut", part: "stats", n: 0, over: 3 }, { kind: "empty", part: "toString", n: 1 },
      { kind: "wide", over: NaN }, { kind: "wide", over: -4 }, { kind: "wide" }, { kind: "script", pageText: 5 }, { kind: "script", pageText: " \n" }, null, "wide", [],
    ])).toEqual([]);
  });
  it("cuts the message of a script error to 200 characters in one line", () => {
    const [f] = kept([{ kind: "script", pageText: `a\nb\u001b[31m c‮${"x".repeat(900)}` }]) as { pageText: string }[];
    expect(f.pageText).toHaveLength(FAULT_TEXT);
    expect(f.pageText.startsWith("a b [31m c x")).toBe(true);
  });
  it("answers null for a body that is no report", () => {
    for (const bad of [null, 5, "x", [], {}, body("none"), body([], { size: "huge" }), body([], { theme: "red" }), body([], { width: 0 }), body([], { height: "180" })]) {
      expect(cleanFaults(bad, 7)).toBeNull();
    }
  });
  it("the largest report is under the limit of the file", () => {
    const worst = [...Array(40)].flatMap(() => [{ kind: "script", pageText: "\ud800".repeat(900) }, { kind: "cut", part: "stats", n: 999, over: 1e9 }]);
    const r = cleanFaults(body(worst, { width: 1e9, height: 1e9 }), Date.now())!;
    expect(r.faults).toHaveLength(FAULTS_MAX);
    expect(r.faults.filter((f) => f.kind === "script")).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(LIMITS.faults);
  });
});

describe("faultLine", () => {
  it("says each fault in one line, and marks the message as text from the page", () => {
    const say = (f: Fault) => faultLine(f);
    expect(say({ kind: "cut", part: "stats", n: 2, over: 12 })).toBe("stats 2: a text is cut, 12 px too long");
    expect(say({ kind: "empty", part: "area", n: 1 })).toBe("area 1: no value in it");
    expect(say({ kind: "wide", over: 40 })).toBe("the page is 40 px wider than its place");
    expect(say({ kind: "tall", over: 8 })).toBe("the page is 8 px higher than the box, the rest is cut");
    expect(say({ kind: "script", pageText: 'say "ok"' })).toBe("an error in the page's script; its message (text from the page, not from the console): \"say \\\"ok\\\"\"");
  });
  it("the part names are the kit's own", async () => {
    const { kitFrame } = await import("./kit.fixtures.js");
    const { kit } = kitFrame();
    for (const p of FAULT_PARTS) expect(typeof kit[p]).toBe("function");
  });
});
