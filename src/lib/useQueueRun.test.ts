import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import type { QueueResult } from "./queue";
import type { TabEvent, TabState } from "./queueState";
import type { UseQueue } from "./useQueue";
import { makeQueueRun, pinAnswerState, prCheckSource } from "./useQueueRun";
import type { SecretSave } from "./secretAsk";

const NOW = 5_000_000;
const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: "q1", kind: "pr", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app-shop", area: "app-shop",
  title: "PR #7", body: "", blocking: false, status: "open", answerSeq: 0, history: [], createdAt: NOW - 1000, updatedAt: NOW - 1000,
  pr: { url: "https://github.com/o/app-shop/pull/7", number: 7 }, ...o,
} as QueueItem);
const merged = (i: QueueItem): QueueItem => ({ ...i, status: "withdrawn", lastError: "merged", closedAt: NOW, updatedAt: NOW });
const refusal = (i: QueueItem): QueueResult => ({ ok: false, status: 409, item: i, error: "PR #7 is not merged (open). Merge it first: this item then closes on its own." });

function setup(results: QueueResult[]) {
  const events: TabEvent[] = [];
  const posts: { id: string; body: unknown }[] = [];
  const stamps: string[] = [];
  let refreshes = 0;
  let reloads = 0;
  let gate: Promise<void> = Promise.resolve();
  const live = { current: { dispatch: (e: TabEvent) => { events.push(e); }, now: () => NOW, refresh: () => { refreshes++; } } };
  const run = makeQueueRun(live, {
    answer: async (id, body) => { posts.push({ id, body }); await gate; return results.shift()!; },
    stamp: (id) => { stamps.push(id); },
    reload: () => { reloads++; },
  });
  return { run, events, posts, stamps, refreshes: () => refreshes, reloads: () => reloads, hold: () => { let open!: () => void; gate = new Promise((r) => { open = r; }); return open; } };
}

describe("checkPr: the press (\"I merged it\", the `a` key)", () => {
  it("merged: one POST approve, the closed item is applied, the 15 s gap starts", async () => {
    const i = item();
    const f = setup([{ ok: true, item: merged(i) }]);
    expect(await f.run.checkPr(i)).toBe(true);
    expect(f.posts).toEqual([{ id: "q1", body: { value: "approve" } }]);
    expect(f.events).toEqual([{ t: "confirmed", item: merged(i), now: NOW }]);
    expect(f.stamps).toEqual(["q1"]);
  });
  it("not merged: the server's reason becomes the ticket's error line; no optimistic change", async () => {
    const i = item();
    const f = setup([refusal(i)]);
    expect(await f.run.checkPr(i)).toBe(false);
    expect(f.events).toEqual([{ t: "failed", id: "q1", current: i, error: "PR #7 is not merged (open). Merge it first: this item then closes on its own.", now: NOW }]);
  });
  it("a second press while the first check runs makes no second POST", async () => {
    const i = item();
    const f = setup([refusal(i)]);
    const open = f.hold();
    const a = f.run.checkPr(i);
    expect(await f.run.checkPr(i)).toBe(false);
    open();
    await a;
    expect(f.posts).toHaveLength(1);
  });
});

describe("checkPr: the quiet check (nobody pressed)", () => {
  it("not merged: nothing is shown and nothing changes", async () => {
    const i = item({ id: "q2" });
    const f = setup([refusal(i)]);
    expect(await f.run.checkPr(i, { quiet: true })).toBe(false);
    expect(f.posts).toEqual([{ id: "q2", body: { value: "approve" } }]);
    expect(f.events).toEqual([]);
    expect(f.refreshes()).toBe(0);
    expect(f.stamps).toEqual([]); // lib/prAutoCheck counts its own checks
  });
  it("merged: the close is left to the server change (one refetch), never applied as the user's own action", async () => {
    const i = item({ id: "q3" });
    const f = setup([{ ok: true, item: merged(i) }]);
    expect(await f.run.checkPr(i, { quiet: true })).toBe(true);
    expect(f.events).toEqual([]);
    expect(f.refreshes()).toBe(1);
  });
  it("a press while a quiet check runs waits for it, then gives the reason (the press never fails in silence)", async () => {
    const i = item({ id: "q4" });
    const f = setup([refusal(i), refusal(i)]);
    const open = f.hold();
    const quiet = f.run.checkPr(i, { quiet: true });
    const press = f.run.checkPr(i);
    open();
    expect(await quiet).toBe(false);
    expect(await press).toBe(false);
    expect(f.posts).toHaveLength(2);
    expect(f.events.map((e) => e.t)).toEqual(["failed"]);
  });
  it("a press while a quiet check runs that finds the merge: no second POST", async () => {
    const i = item({ id: "q5" });
    const f = setup([{ ok: true, item: merged(i) }]);
    const open = f.hold();
    const quiet = f.run.checkPr(i, { quiet: true });
    const press = f.run.checkPr(i);
    open();
    expect(await quiet).toBe(true);
    expect(await press).toBe(true);
    expect(f.posts).toHaveLength(1);
  });
  it("a quiet check while any check of the ticket runs is dropped", async () => {
    const i = item({ id: "q6" });
    const f = setup([refusal(i)]);
    const open = f.hold();
    const press = f.run.checkPr(i);
    expect(await f.run.checkPr(i, { quiet: true })).toBe(false);
    open();
    await press;
    expect(f.posts).toHaveLength(1);
  });
});

describe("prCheckSource: what a view gives to the automatic check", () => {
  const state = (items: QueueItem[], o: Partial<TabState> = {}): TabState => ({ items, focusId: null, pending: {}, error: null, readOnly: false, arrived: {}, jumps: 0, ...o });
  const q = (s: TabState, view: UseQueue["view"] = "on"): { current: UseQueue } => ({
    current: { view, state: s, dispatch: () => {}, now: () => NOW, refresh: () => {}, seenJumps: { current: 0 } },
  });
  const api = () => { const calls: [string, unknown][] = []; return { calls, checkPr: async (i: QueueItem, o?: { quiet?: boolean }) => { calls.push([i.id, o]); return false; } }; };

  it("an open pr ticket: selected, and checked quietly", () => {
    const a = api();
    const src = prCheckSource(q(state([item()])), a, () => "q1");
    expect(src.selected?.()).toBe("q1");
    expect(src.check("q1")).toBe(true);
    expect(a.calls).toEqual([["q1", { quiet: true }]]);
  });
  it("not a pr ticket, a closed one, a snoozed one, an unknown id: not selected, not checked", () => {
    const a = api();
    const items = [
      item({ id: "c1", kind: "choice", pr: undefined }), item({ id: "w1", status: "withdrawn", lastError: "merged" }),
      item({ id: "s1", status: "snoozed", snoozedUntil: NOW + 60_000 }),
    ];
    for (const id of ["c1", "w1", "s1", "nope"]) {
      const src = prCheckSource(q(state(items)), a, () => id);
      expect(src.selected?.()).toBeNull();
      expect(src.check(id)).toBe(false);
    }
    expect(a.calls).toEqual([]);
  });
  it("a read-only device, or a queue that is off: no check (the POST would be refused)", () => {
    const a = api();
    expect(prCheckSource(q(state([item()], { readOnly: true })), a, () => "q1").check("q1")).toBe(false);
    expect(prCheckSource(q(state([item()])), a, () => "q1").selected?.()).toBe("q1");
    expect(prCheckSource(q(state([item()]), "off"), a).check("q1")).toBe(false);
    expect(a.calls).toEqual([]);
  });
  it("a view with no selected ticket (a thread) gives none, and still checks a ticket by id", () => {
    const a = api();
    const src = prCheckSource(q(state([item()])), a);
    expect(src.selected?.()).toBeNull();
    expect(src.check("q1")).toBe(true);
  });
});

describe("pin: the person's answer to a site ticket (Keep, Replace, No)", () => {
  const facts = { id: "s00000001", files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
  const siteItem = (id: string): QueueItem => item({ id, kind: "site", title: "Landing page", pr: undefined, site: facts });
  const answered = (i: QueueItem, value: string): QueueItem => ({ ...i, status: "answered", answer: { value, by: "user", via: "tab", at: NOW }, updatedAt: NOW });
  it("Keep: one POST {value: keep}, no optimistic change, the answered item; the pages list does not reload", async () => {
    const i = siteItem("s1");
    const f = setup([{ ok: true, item: answered(i, "keep") }]);
    expect(await f.run.pin(i, "keep")).toBe(true);
    expect(f.posts).toEqual([{ id: "s1", body: { value: "keep" } }]);
    expect(f.events).toEqual([{ t: "confirmed", item: answered(i, "keep"), now: NOW }]);
    expect(f.reloads()).toBe(0);
  });
  it("a refusal (the copy is gone): the text shows at the buttons, the ticket stays open", async () => {
    const i = siteItem("s2");
    const f = setup([{ ok: false, status: 409, error: "This site is no longer there." }]);
    expect(await f.run.pin(i, "replace")).toBe(false);
    expect(f.events).toEqual([]);
    expect(pinAnswerState("s2")).toEqual({ busy: false, error: "This site is no longer there." });
  });
});

describe("pin: the person's answer to a pin ticket", () => {
  const pinItem = (o: Partial<QueueItem> = {}): QueueItem => item({ kind: "question", title: "Keep Shop numbers?", pr: undefined, pin: { widget: "w1" }, ...o });
  const answered = (i: QueueItem, value: string): QueueItem => ({ ...i, status: "answered", answer: { value, by: "user", via: "tab", at: NOW }, updatedAt: NOW });

  it("Pin: one POST {value: pin}, no optimistic change, the answered item, then the pages list reloads", async () => {
    const i = pinItem({ id: "p1" });
    const f = setup([{ ok: true, item: answered(i, "pin") }]);
    expect(await f.run.pin(i, "pin")).toBe(true);
    expect(f.posts).toEqual([{ id: "p1", body: { value: "pin" } }]);
    expect(f.events).toEqual([{ t: "confirmed", item: answered(i, "pin"), now: NOW }]);
    expect(f.reloads()).toBe(1);
    expect(pinAnswerState("p1")).toEqual({ busy: false, error: null });
  });
  it("No: one POST {value: no}; the pages list does not change", async () => {
    const i = pinItem({ id: "p2" });
    const f = setup([{ ok: true, item: answered(i, "no") }]);
    expect(await f.run.pin(i, "no")).toBe(true);
    expect(f.posts).toEqual([{ id: "p2", body: { value: "no" } }]);
    expect(f.reloads()).toBe(0);
  });
  it("a refusal (a full list): the text shows at the buttons, the ticket stays open, no queue error line", async () => {
    const i = pinItem({ id: "p3" });
    const f = setup([{ ok: false, status: 409, error: "You have 12 pages. Unpin one first." }]);
    expect(await f.run.pin(i, "pin")).toBe(false);
    expect(f.events).toEqual([]);
    expect(f.reloads()).toBe(0);
    expect(pinAnswerState("p3")).toEqual({ busy: false, error: "You have 12 pages. Unpin one first." });
  });
  it("a refusal with no text gives the HTTP status; the next press clears the old text", async () => {
    const i = pinItem({ id: "p4" });
    const f = setup([{ ok: false, status: 500 }, { ok: true, item: answered(i, "no") }]);
    expect(await f.run.pin(i, "pin")).toBe(false);
    expect(pinAnswerState("p4").error).toBe("HTTP 500");
    expect(await f.run.pin(i, "no")).toBe(true);
    expect(pinAnswerState("p4").error).toBeNull();
  });
  it("a 409 with the current item (answered elsewhere): that item is applied", async () => {
    const i = pinItem({ id: "p5" });
    const cur = answered(i, "no");
    const f = setup([{ ok: false, status: 409, item: cur, error: "already answered" }]);
    expect(await f.run.pin(i, "pin")).toBe(false);
    expect(f.events).toEqual([{ t: "confirmed", item: cur, now: NOW }]);
    expect(f.reloads()).toBe(0);
  });
  it("a second press while the first answer runs makes no second POST; busy shows meanwhile", async () => {
    const i = pinItem({ id: "p6" });
    const f = setup([{ ok: true, item: answered(i, "pin") }]);
    const open = f.hold();
    const a = f.run.pin(i, "pin");
    expect(pinAnswerState("p6").busy).toBe(true);
    expect(await f.run.pin(i, "no")).toBe(false);
    open();
    expect(await a).toBe(true);
    expect(f.posts).toHaveLength(1);
    expect(pinAnswerState("p6").busy).toBe(false);
  });
  it("a network error (a throw) is a refusal, never a pin", async () => {
    const i = pinItem({ id: "p7" });
    const events: TabEvent[] = [];
    let reloads = 0;
    const live = { current: { dispatch: (e: TabEvent) => { events.push(e); }, now: () => NOW, refresh: () => {} } };
    const run = makeQueueRun(live, { answer: async () => { throw new Error("offline"); }, stamp: () => {}, reload: () => { reloads++; } });
    expect(await run.pin(i, "pin")).toBe(false);
    expect(events).toEqual([]);
    expect(reloads).toBe(0);
    expect(pinAnswerState("p7")).toEqual({ busy: false, error: "offline" });
  });
});

describe("secret: Save secret on a secret ticket", () => {
  const VALUE = "example-value";
  const secItem = (id: string): QueueItem => item({ id, kind: "question", title: "Weather key", pr: undefined, secret: { name: "WEATHER_API_KEY" } });
  const saved = (i: QueueItem): QueueItem => ({ ...i, status: "answered", answer: { value: "saved", text: "Saved WEATHER_API_KEY", by: "user", via: "tab", at: NOW }, updatedAt: NOW });
  function make(results: SecretSave[]) {
    const events: TabEvent[] = [];
    const posts: unknown[][] = [];
    const live = { current: { dispatch: (e: TabEvent) => { events.push(e); }, now: () => NOW, refresh: () => {} } };
    const run = makeQueueRun(live, {
      answer: async () => { throw new Error("no answer route for a save"); }, stamp: () => {},
      postSecret: async (...a) => { posts.push(a); return results.shift()!; },
    });
    return { run, events, posts };
  }
  it("one POST to its own route, not optimistic; the answered item; no event holds the value", async () => {
    const i = secItem("v1");
    const f = make([{ ok: true, item: saved(i) }]);
    expect(await f.run.secret(i, VALUE, false)).toEqual({ ok: true, item: saved(i) });
    expect(f.posts).toEqual([["v1", VALUE, false]]);
    expect(f.events).toEqual([{ t: "confirmed", item: saved(i), now: NOW }]);
    expect(JSON.stringify(f.events)).not.toContain(VALUE);
    expect(pinAnswerState("v1")).toEqual({ busy: false, error: null });
  });
  it("a refusal: the text at the buttons, the ticket stays open; answered elsewhere: the list takes the item", async () => {
    const i = secItem("v2");
    const f = make([{ ok: false, status: 409, error: "nameInUse" }, { ok: false, status: 409, error: "already answered", item: saved(i) }]);
    expect(await f.run.secret(i, VALUE, false)).toMatchObject({ ok: false, error: "nameInUse" });
    expect(f.events).toEqual([]);
    expect(pinAnswerState("v2")).toEqual({ busy: false, error: "nameInUse" });
    expect(await f.run.secret(i, VALUE, true)).toMatchObject({ ok: false, item: saved(i) });
    expect(f.posts).toEqual([["v2", VALUE, false], ["v2", VALUE, true]]);
    expect(f.events).toEqual([{ t: "confirmed", item: saved(i), now: NOW }]);
    expect(JSON.stringify(pinAnswerState("v2"))).not.toContain(VALUE);
  });
});
