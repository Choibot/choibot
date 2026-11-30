import { beforeEach, describe, expect, it } from "vitest";
import { pickFresh, readSeen, resetSeenMemory, SEEN_KEY, writeSeen } from "./helperSeen";
import type { NextLine } from "../../server/setup/next";

const mem = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
const line = (o: Partial<NextLine>): NextLine => ({ step: "agent", phase: "helper-works", text: "x", target: { kind: "agent", id: "a1" }, repo: null, ...o } as NextLine);
const throwing = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };

beforeEach(() => resetSeenMemory());

describe("readSeen / writeSeen", () => {
  it("round-trips a list of ids", () => {
    const s = mem();
    writeSeen(s, ["a", "b"]);
    expect(readSeen(s)).toEqual(["a", "b"]);
  });
  it("reads an empty list from no store, bad JSON, or a non-list", () => {
    expect(readSeen(null)).toEqual([]);
    const s = mem();
    s.setItem(SEEN_KEY, "{oops");
    expect(readSeen(s)).toEqual([]);
    s.setItem(SEEN_KEY, JSON.stringify({ a: 1 }));
    expect(readSeen(s)).toEqual([]);
    s.setItem(SEEN_KEY, JSON.stringify(["a", 3, null]));
    expect(readSeen(s)).toEqual(["a"]);
  });
  it("does not throw when the store throws", () => {
    expect(readSeen(throwing)).toEqual([]);
    expect(() => writeSeen(throwing, ["a"])).not.toThrow();
  });
});

describe("pickFresh", () => {
  it("returns the helper id in phase helper-works", () => {
    expect(pickFresh(line({}), new Set())).toBe("a1");
  });
  it("returns null when seen, in another phase, for another target, or with no line", () => {
    expect(pickFresh(line({}), new Set(["a1"]))).toBeNull();
    expect(pickFresh(line({ phase: "first-task" }), new Set())).toBeNull();
    expect(pickFresh(line({ target: { kind: "ticket", id: "t" } }), new Set())).toBeNull();
    expect(pickFresh(null, new Set())).toBeNull();
  });
});
