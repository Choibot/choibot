// src/lib/useSubAgents.test.ts — the pure parts of the sub-agents panel's state.
import { describe, expect, it } from "vitest";
import { SUBS_PAGE } from "./subAgents";
import { applyAnswer, earlierLeft, groupRows, needsPoll, type SubsAnswerOk } from "./useSubAgents";
import type { SubagentState } from "./thread";

const sub = (id: string, over: Partial<SubagentState> = {}): SubagentState => ({ id, description: id, agentType: "t", state: "done", last: 1, ...over });
const ans = (rows: SubagentState[], over: Partial<SubsAnswerOk> = {}): SubsAnswerOk =>
  ({ ok: true, now: 1, session: "s", total: rows.length, running: 0, from: 0, rows, later: false, ...over });

describe("applyAnswer", () => {
  it("first page: rows, total, the next page starts after this one", () => {
    const h = applyAnswer(null, ans([sub("a"), sub("b")], { total: 30 }));
    expect(h.rows.map((r) => r.id)).toEqual(["a", "b"]);
    expect(h.total).toBe(30);
    expect(h.next).toBe(SUBS_PAGE);
  });
  it("a refresh keeps the old rows and takes the newer state of an id", () => {
    const first = applyAnswer(null, ans([sub("a", { state: "running", last: 5 }), sub("b")], { total: 2 }));
    const again = applyAnswer(first, ans([sub("a", { state: "done", last: 9 })], { total: 2 }));
    expect(again.rows.map((r) => [r.id, r.state])).toEqual([["a", "done"], ["b", "done"]]);
  });
  it("a later page adds rows, moves next, and keeps one row for an id seen twice", () => {
    const first = applyAnswer(null, ans([sub("a"), sub("b")], { total: 4 }));
    const more = applyAnswer(first, ans([sub("b"), sub("c")], { total: 4, from: SUBS_PAGE }));
    expect(more.rows.map((r) => r.id).sort()).toEqual(["a", "b", "c"]);
    expect(more.next).toBe(2 * SUBS_PAGE);
  });
  it("the first page (it holds every open row) ends a held running row it does not name", () => {
    const run = ["a", "b", "c"].map((id) => sub(id, { state: "running", last: 10 }));
    const held = applyAnswer(null, ans(run, { total: 3, running: 3 }));
    const done = Array.from({ length: SUBS_PAGE }, (_, i) => sub(`d${i}`));
    const h = applyAnswer(held, ans(done, { total: 27, running: 0 }));
    expect(h.rows.filter((r) => ["a", "b", "c"].includes(r.id)).map((r) => [r.state, r.end])).toEqual([["done", 10], ["done", 10], ["done", 10]]);
    expect(needsPoll(h)).toBe(false);
    // a later answer of the server for that id wins over the end made here
    const back = applyAnswer(h, ans([sub("a", { state: "running", last: 10 })], { total: 27, running: 1 }));
    expect(back.rows.find((r) => r.id === "a")?.state).toBe("running");
  });
  it("a later page does not end a held running row", () => {
    const held = applyAnswer(null, ans([sub("a", { state: "running", last: 10 })], { total: 1, running: 1 }));
    const later = applyAnswer(held, ans([sub("d")], { total: 2, running: 0, from: SUBS_PAGE }));
    expect(later.rows.find((r) => r.id === "a")?.state).toBe("running");
  });
  it("another session (after /clear) starts new: no old rows, next from this answer", () => {
    const held = applyAnswer(null, ans([sub("a", { state: "running" })], { session: "s1", total: 40 }));
    const h = applyAnswer({ ...held, next: 2 * SUBS_PAGE }, ans([sub("n")], { session: "s2", total: 1 }));
    expect(h.rows.map((r) => r.id)).toEqual(["n"]);
    expect(h.next).toBe(SUBS_PAGE);
    expect(h.session).toBe("s2");
    expect(applyAnswer(h, ans([sub("m")], { session: "s2", total: 2 })).rows.map((r) => r.id).sort()).toEqual(["m", "n"]);
  });
  it("later: true is kept from the first page only", () => {
    const first = applyAnswer(null, ans([sub("a")], { later: true }));
    expect(first.later).toBe(true);
    expect(applyAnswer(first, ans([], { from: SUBS_PAGE, later: false })).later).toBe(true);
    expect(applyAnswer(first, ans([sub("a")], { later: false })).later).toBe(false);
  });
});

describe("earlierLeft", () => {
  it("shows while the ids given are fewer than the total", () => {
    expect(earlierLeft(null)).toBe(false);
    expect(earlierLeft(applyAnswer(null, ans([sub("a")], { total: 2 })))).toBe(true);
    expect(earlierLeft(applyAnswer(null, ans([sub("a")], { total: 1 })))).toBe(false);
  });
});

describe("needsPoll", () => {
  it("polls with no answer yet, with a running row, or when the server said later", () => {
    expect(needsPoll(null)).toBe(true);
    expect(needsPoll(applyAnswer(null, ans([sub("a", { state: "running" })])))).toBe(true);
    expect(needsPoll(applyAnswer(null, ans([sub("a")], { later: true })))).toBe(true);
    expect(needsPoll(applyAnswer(null, ans([sub("a")])))).toBe(false);
  });
});

describe("groupRows", () => {
  it("splits running and ended, keeps the order, leaves out an empty group", () => {
    const rows = [sub("r", { state: "running" }), sub("d"), sub("s", { state: "stopped" })];
    const g = groupRows(rows);
    expect(g.working.map((r) => r.id)).toEqual(["r"]);
    expect(g.done.map((r) => r.id)).toEqual(["d", "s"]);
    expect(groupRows([sub("d")]).working).toEqual([]);
  });
});
