// src/lib/workQuick.test.ts — the stored choice, the layout mode and the show rules of the quick view.
import { describe, expect, it } from "vitest";
import type { WorkView } from "../../server/chief/work/types";
import { CHAT_MIN_PX, hasOpenWork, QUICK_PX, quickControl, quickKey, quickMode, quickOpen, quickPanel, readQuickChoice, seenWork, writeQuickOpen } from "./workQuick";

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
  it("has no choice before the first press", () => {
    expect(readQuickChoice(mem(), "a")).toBeNull();
  });
  it("round trips open and closed", () => {
    const st = mem();
    writeQuickOpen(st, "a", true);
    expect(st.m.get("work.quick.a")).toBe("1");
    expect(readQuickChoice(st, "a")).toBe(true);
    writeQuickOpen(st, "a", false);
    expect(st.m.get("work.quick.a")).toBe("0");
    expect(readQuickChoice(st, "a")).toBe(false);
  });
  it("keeps the choice of each lead apart", () => {
    const st = mem();
    writeQuickOpen(st, "a", true);
    expect(readQuickChoice(st, "b")).toBeNull();
  });
  it("reads any other value as no choice", () => {
    const st = mem();
    st.m.set("work.quick.a", "true");
    expect(readQuickChoice(st, "a")).toBeNull();
  });
  it("survives a storage that throws", () => {
    expect(readQuickChoice(boom, "a")).toBeNull();
    expect(() => writeQuickOpen(boom, "a", true)).not.toThrow();
  });
  it("survives no storage", () => {
    expect(readQuickChoice(null, "a")).toBeNull();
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

describe("the panel opens by itself", () => {
  const view = (o: Partial<WorkView> = {}): WorkView => ({ area: "a", count: 0, waits: [], sort: [], work: [], next: [], done: [], notWork: [], goalDone: {}, ...o });
  const row = {} as WorkView["next"][number];
  it("has work with one item that waits, is in work or is next", () => {
    expect(hasOpenWork(view({ waits: [row] }))).toBe(true);
    expect(hasOpenWork(view({ work: [row] }))).toBe(true);
    expect(hasOpenWork(view({ next: [row] }))).toBe(true);
  });
  it("has no work with no list, an empty list, or only done and dropped items, answers to sort and not-work rows", () => {
    expect(hasOpenWork(null)).toBe(false);
    expect(hasOpenWork(view())).toBe(false);
    expect(hasOpenWork(view({ done: [row] }))).toBe(false);
    expect(hasOpenWork(view({ count: 1, sort: [{} as WorkView["sort"][number]], notWork: [{} as WorkView["notWork"][number]] }))).toBe(false);
  });
  it("with no choice: open with work beside the chat, else closed", () => {
    expect(quickOpen({ choice: null, work: true, width: 840 })).toBe(true);
    expect(quickOpen({ choice: null, work: false, width: 840 })).toBe(false);
  });
  it("with no choice: closed where the panel covers the chat, and before the width is known", () => {
    expect(quickOpen({ choice: null, work: true, width: 839 })).toBe(false);
    expect(quickOpen({ choice: null, work: true, width: null })).toBe(false);
  });
  it("stays open when the last item ends while the person looks", () => {
    const own = seenWork(null, { work: true, remembered: false });
    expect(own).toBe("own");
    expect(seenWork(own, { work: false, remembered: false })).toBe("own");
  });
  it("a remembered list opens it, and the first answer with no work takes that back", () => {
    const old = seenWork(null, { work: true, remembered: true });
    expect(old).toBe("old");
    expect(seenWork(old, { work: false, remembered: false })).toBeNull();
    expect(seenWork(old, { work: true, remembered: false })).toBe("own");
  });
  it("has seen nothing before a list with work comes", () => {
    expect(seenWork(null, { work: false, remembered: false })).toBeNull();
    expect(seenWork(null, { work: false, remembered: true })).toBeNull();
  });
  it("the person's choice wins, with and without work, at each width", () => {
    for (const work of [true, false]) for (const width of [1200, 400, null]) {
      expect(quickOpen({ choice: false, work, width })).toBe(false);
      expect(quickOpen({ choice: true, work, width })).toBe(true);
    }
  });
});
