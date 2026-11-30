import { describe, expect, it } from "vitest";
import { USER_DROPPED_ERR, USER_TITLE_ERR, addItem, backItem, dismissTicket, doneItem, dropItem, emptyFile, linkRef, moveToTop, orderIds, prune, setItem, touchItem } from "./ops.js";
import type { WorkFile } from "./types.js";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ok = (r: ReturnType<typeof addItem>): WorkFile => { if ("error" in r) throw new Error(r.error); return r.file; };
const add = (f: WorkFile, title = "T"): WorkFile => ok(addItem(f, { title, origin: "lead", now: NOW }));

describe("addItem", () => {
  it("gives w1, w2 and never reuses an id after a drop", () => {
    let f = add(add(emptyFile(NOW)));
    expect(f.items.map((i) => i.id)).toEqual(["w1", "w2"]);
    f = { ...f, items: f.items.filter((i) => i.id !== "w2") };
    expect(add(f).items.map((i) => i.id)).toEqual(["w1", "w3"]);
  });
  it("makes a title one line", () => {
    expect(add(emptyFile(NOW), "a\nb").items[0]!.title).toBe("a b");
  });
  it("checks the limits", () => {
    expect(addItem(emptyFile(NOW), { title: "x".repeat(121), origin: "lead", now: NOW })).toEqual({ error: "title must be 1 to 120 characters" });
    expect(addItem(emptyFile(NOW), { title: "", origin: "lead", now: NOW })).toEqual({ error: "title must be 1 to 120 characters" });
    expect(addItem(emptyFile(NOW), { title: "t", note: "x".repeat(161), origin: "lead", now: NOW })).toEqual({ error: "note must be 0 to 160 characters" });
  });
  it("refuses an unknown after", () => {
    expect(addItem(emptyFile(NOW), { title: "t", after: "w9", origin: "lead", now: NOW })).toEqual({ error: "no item w9" });
  });
  it("marks the source ticket as sorted", () => {
    const f = ok(addItem(emptyFile(NOW), { title: "t", from: "q1a2b3c4d", origin: "ticket", now: NOW }));
    expect(f.sorted["q1a2b3c4d"]).toEqual({ item: "w1" });
  });
});

describe("linkRef", () => {
  const f = add(emptyFile(NOW));
  it("sorts a ref by its shape", () => {
    let g = ok(linkRef(f, "w1", "q1a2b3c4d", NOW));
    g = ok(linkRef(g, "w1", "agent-5b006ad8", NOW));
    g = ok(linkRef(g, "w1", "https://github.com/o/r/pull/7", NOW));
    expect(g.items[0]!.links).toEqual({ tickets: ["q1a2b3c4d"], agents: ["agent-5b006ad8"], prs: ["https://github.com/o/r/pull/7"] });
  });
  it("refuses other text", () => {
    const err = { error: "ref must be a ticket id, an agent id or a pull request address" };
    expect(linkRef(f, "w1", "#7", NOW)).toEqual(err);
    expect(linkRef(f, "w1", "some text", NOW)).toEqual(err);
  });
  it("keeps one of a ref linked twice", () => {
    const g = ok(linkRef(ok(linkRef(f, "w1", "q1a2b3c4d", NOW)), "w1", "q1a2b3c4d", NOW));
    expect(g.items[0]!.links.tickets).toEqual(["q1a2b3c4d"]);
  });
});

describe("done, drop, back, set", () => {
  const f = add(emptyFile(NOW));
  it("drop by the user needs no line; by the lead it does", () => {
    expect("error" in dropItem(f, "w1", { by: "user", now: NOW })).toBe(false);
    expect(dropItem(f, "w1", { by: "lead", now: NOW })).toEqual({ error: "a drop needs a line" });
  });
  it("back clears done and dropped", () => {
    const d = ok(dropItem(f, "w1", { by: "user", now: NOW }));
    expect(ok(backItem(d, "w1", NOW)).items[0]).not.toHaveProperty("dropped");
    const n = ok(doneItem(f, "w1", { by: "lead", line: "ok", now: NOW }));
    expect(n.items[0]!.done?.line).toBe("ok");
    expect(ok(backItem(n, "w1", NOW)).items[0]).not.toHaveProperty("done");
  });
  it("set changes the title, clears a note, refuses an unknown item", () => {
    const g = ok(setItem(add(emptyFile(NOW)), "w1", { title: "N", note: "n", by: "user", now: NOW }));
    expect(g.items[0]).toMatchObject({ title: "N", note: "n" });
    expect(ok(setItem(g, "w1", { note: null, by: "user", now: NOW })).items[0]).not.toHaveProperty("note");
    expect(setItem(g, "w5", { by: "user", now: NOW })).toEqual({ error: "no item w5" });
  });
  it("an item of the user: the lead cannot change its title; a note and the same title are fine", () => {
    const f = ok(addItem(emptyFile(NOW), { title: "Fix the login", origin: "user", now: NOW }));
    expect(setItem(f, "w1", { title: "Something else", by: "lead", now: NOW })).toEqual({ error: USER_TITLE_ERR });
    expect(ok(setItem(f, "w1", { title: "Fix the login", note: "on it", by: "lead", now: NOW })).items[0]).toMatchObject({ title: "Fix the login", note: "on it" });
    expect(ok(setItem(f, "w1", { title: "Fix the login page", by: "user", now: NOW })).items[0]!.title).toBe("Fix the login page");
    // The lead's own item: the lead changes the title.
    const g = ok(addItem(f, { title: "Lead's", origin: "lead", now: NOW }));
    expect(ok(setItem(g, "w2", { title: "Lead's, new", by: "lead", now: NOW })).items[1]!.title).toBe("Lead's, new");
  });
  it("an item the user dropped: the lead cannot bring it back; the user can; a lead's own drop the lead can", () => {
    const f = add(add(emptyFile(NOW)));
    const byUser = ok(dropItem(f, "w1", { by: "user", now: NOW }));
    expect(setItem(byUser, "w1", { open: true, by: "lead", now: NOW })).toEqual({ error: USER_DROPPED_ERR });
    expect(ok(setItem(byUser, "w1", { open: true, by: "user", now: NOW })).items[0]).not.toHaveProperty("dropped");
    const byLead = ok(dropItem(f, "w2", { by: "lead", line: "not needed", now: NOW }));
    expect(ok(setItem(byLead, "w2", { open: true, by: "lead", now: NOW })).items[1]).not.toHaveProperty("dropped");
  });
});

describe("order", () => {
  const f = add(add(add(emptyFile(NOW))));
  it("orderIds changes only the named ids", () => {
    const g = ok(orderIds(f, ["w3", "w1"]));
    const o = Object.fromEntries(g.items.map((i) => [i.id, i.order]));
    expect(o["w2"]).toBe(2);
    expect(o["w3"]).toBe(1);
    expect(o["w1"]).toBe(3);
  });
  it("moveToTop puts an item first", () => {
    const g = ok(moveToTop(f, "w3"));
    expect([...g.items].sort((a, b) => a.order - b.order)[0]!.id).toBe("w3");
  });
});

describe("dismissTicket and prune", () => {
  it("stores the line", () => {
    const f = ok(dismissTicket(emptyFile(NOW), "q1a2b3c4d", "not work", NOW));
    expect(f.sorted["q1a2b3c4d"]).toEqual({ dismissed: { line: "not work", at: NOW } });
  });
  it("refuses a dismiss of a ticket that is already an item; the entry stays", () => {
    const f = ok(addItem(emptyFile(NOW), { title: "From the answer", origin: "user", from: "q1a2b3c4d", now: NOW }));
    expect(dismissTicket(f, "q1a2b3c4d", "not work", NOW)).toEqual({ error: "ticket q1a2b3c4d is in item w1" });
    expect(f.sorted["q1a2b3c4d"]).toEqual({ item: "w1" });
  });
  it("prunes done 61 days old and keeps 59", () => {
    let f = add(add(emptyFile(NOW)));
    f = ok(doneItem(f, "w1", { by: "user", now: NOW - 61 * DAY }));
    f = ok(doneItem(f, "w2", { by: "user", now: NOW - 59 * DAY }));
    expect(prune(f, NOW).items.map((i) => i.id)).toEqual(["w2"]);
  });
  it("prunes a dismissed entry after 30 days", () => {
    const f = ok(dismissTicket(emptyFile(NOW), "q1a2b3c4d", "x", NOW - 31 * DAY));
    expect(prune(f, NOW).sorted).toEqual({});
  });
  it("refuses a new item when 300 open items fill the list", () => {
    let f = emptyFile(NOW);
    for (let i = 0; i < 300; i++) f = add(f);
    expect(addItem(f, { title: "x", origin: "lead", now: NOW })).toEqual({ error: "the list is full (300 items)" });
    f = ok(doneItem(f, "w1", { by: "user", now: NOW }));
    expect("error" in addItem(f, { title: "x", origin: "lead", now: NOW })).toBe(false);
  });
  it("caps at 300 items, the oldest done first", () => {
    let f = emptyFile(NOW);
    for (let i = 0; i < 299; i++) f = add(f);
    for (const [k, ago] of [[1, 3], [2, 2], [3, 1]] as const) {
      f = add(f);
      f = ok(doneItem(f, `w${299 + k}`, { by: "user", now: NOW - ago * DAY }));
    }
    f = add(f);
    const ids = prune(f, NOW).items.map((i) => i.id);
    expect(ids).toHaveLength(300);
    expect(ids).not.toContain("w300");
    expect(ids).not.toContain("w301");
    expect(ids).not.toContain("w302");
    expect(ids).toContain("w303");
  });
});

describe("touchItem", () => {
  it("sets only the step", () => {
    const f = add(emptyFile(NOW));
    const r = touchItem(f, "w1", NOW + 5);
    expect("error" in r ? null : r.item).toEqual({ ...f.items[0]!, stepAt: NOW + 5 });
  });
  it("refuses an unknown item", () => {
    expect(touchItem(emptyFile(NOW), "w4", NOW)).toEqual({ error: "no item w4" });
  });
});

describe("prune keeps the mark of a ticket for 30 days", () => {
  it("drops an old ticket mark and a mark of a gone item", () => {
    const f = { ...add(emptyFile(NOW)), marked: { w1: NOW, w9: NOW, q1a2b3c4d: NOW, q2a2b3c4d: NOW - 31 * DAY } };
    expect(prune(f, NOW).marked).toEqual({ w1: NOW, q1a2b3c4d: NOW });
  });
});
