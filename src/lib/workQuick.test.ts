// src/lib/workQuick.test.ts — the stored choice, the layout mode and the show rules of the quick view.
import { describe, expect, it } from "vitest";
import { CHAT_MIN_PX, QUICK_PX, quickControl, quickKey, quickMode, quickPanel, readQuickOpen, writeQuickOpen } from "./workQuick";

const mem = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
};
const boom = { getItem: (): string | null => { throw new Error("blocked"); }, setItem: (): void => { throw new Error("blocked"); } };

describe("quick view storage", () => {
  it("has one key for each lead", () => {
    expect(quickKey("agent-1")).toBe("work.quick.agent-1");
    expect(quickKey("agent-2")).not.toBe(quickKey("agent-1"));
  });
  it("defaults to closed", () => {
    expect(readQuickOpen(mem(), "a")).toBe(false);
  });
  it("round trips open and closed", () => {
    const st = mem();
    writeQuickOpen(st, "a", true);
    expect(st.m.get("work.quick.a")).toBe("1");
    expect(readQuickOpen(st, "a")).toBe(true);
    writeQuickOpen(st, "a", false);
    expect(st.m.get("work.quick.a")).toBe("0");
    expect(readQuickOpen(st, "a")).toBe(false);
  });
  it("keeps the choice of each lead apart", () => {
    const st = mem();
    writeQuickOpen(st, "a", true);
    expect(readQuickOpen(st, "b")).toBe(false);
  });
  it("reads only \"1\" as open", () => {
    const st = mem();
    st.m.set("work.quick.a", "true");
    expect(readQuickOpen(st, "a")).toBe(false);
  });
  it("survives a storage that throws", () => {
    expect(readQuickOpen(boom, "a")).toBe(false);
    expect(() => writeQuickOpen(boom, "a", true)).not.toThrow();
  });
  it("survives no storage", () => {
    expect(readQuickOpen(null, "a")).toBe(false);
    expect(() => writeQuickOpen(null, "a", true)).not.toThrow();
  });
});

describe("quick view layout and rules", () => {
  it("uses the side mode from 840 px and the sheet below", () => {
    expect(QUICK_PX + CHAT_MIN_PX).toBe(840);
    expect(quickMode(840)).toBe("side");
    expect(quickMode(1200)).toBe("side");
    expect(quickMode(839)).toBe("sheet");
    expect(quickMode(0)).toBe("sheet");
  });
  it("has no control on a phone or for a pane without a work list", () => {
    expect(quickControl({ work: true, phone: false })).toBe(true);
    expect(quickControl({ work: true, phone: true })).toBe(false);
    expect(quickControl({ work: false, phone: false })).toBe(false);
  });
  it("shows the panel on the Chat tab only, when open", () => {
    expect(quickPanel({ work: true, phone: false, tab: "chat", open: true })).toBe(true);
    expect(quickPanel({ work: true, phone: false, tab: "work", open: true })).toBe(false);
    expect(quickPanel({ work: true, phone: false, tab: "chat", open: false })).toBe(false);
    expect(quickPanel({ work: true, phone: true, tab: "chat", open: true })).toBe(false);
    expect(quickPanel({ work: false, phone: false, tab: "chat", open: true })).toBe(false);
  });
});
