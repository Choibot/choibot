// server/chief/work/goals.test.ts — the store of the user's goals: one JSON file in a temp dir.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOAL_ERR, GOAL_NAME_MAX, GOALS_FILE, GOALS_MAX, GoalStore, goalRefusal } from "./goals.js";
import type { Goal } from "./types.js";

let dir: string;
let file: string;
let clock: number;
let onChange: ReturnType<typeof vi.fn>;
let logs: string[];
let store: GoalStore;
const onDisk = (): { v: number; nextId: number; goals: Goal[] } => JSON.parse(readFileSync(file, "utf8"));
const isGoal = (r: Goal | { error: string }): Goal => {
  if ("error" in r) throw new Error(r.error);
  return r;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "goals-"));
  file = join(dir, GOALS_FILE);
  clock = 1_000;
  onChange = vi.fn();
  logs = [];
  store = new GoalStore({ file, onChange, now: () => clock, log: (s) => { logs.push(s); } });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("GoalStore", () => {
  it("the file name is work-goals.json", () => {
    expect(GOALS_FILE).toBe("work-goals.json");
  });

  it("a missing file reads as no goals, and a read writes nothing", async () => {
    expect(await store.list()).toEqual([]);
    expect(() => statSync(file)).toThrow();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("add: ids g1, g2 in the order made, madeAt = now; the file holds them", async () => {
    const a = isGoal(await store.add("Sign-up in one minute"));
    clock = 2_000;
    const b = isGoal(await store.add("  Fewer\nbugs  "));
    expect(a).toEqual({ id: "g1", name: "Sign-up in one minute", madeAt: 1_000 });
    expect(b).toEqual({ id: "g2", name: "Fewer bugs", madeAt: 2_000 });
    expect(await store.list()).toEqual([a, b]);
    expect(onDisk()).toEqual({ v: 1, nextId: 3, goals: [a, b] });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("the name rules: 1 to 60 characters on one line; no second goal with the same name in any case", async () => {
    expect(await store.add("")).toEqual({ error: GOAL_ERR.name });
    expect(await store.add(" \n ")).toEqual({ error: GOAL_ERR.name });
    expect(await store.add("x".repeat(GOAL_NAME_MAX + 1))).toEqual({ error: GOAL_ERR.name });
    isGoal(await store.add("x".repeat(GOAL_NAME_MAX)));
    isGoal(await store.add("Fewer bugs"));
    expect(await store.add("FEWER BUGS")).toEqual({ error: GOAL_ERR.taken });
    expect((await store.list()).length).toBe(2);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("at most 30 goals", async () => {
    for (let k = 1; k <= GOALS_MAX; k++) isGoal(await store.add(`Goal ${k}`));
    onChange.mockClear();
    expect(await store.add("One more")).toEqual({ error: GOAL_ERR.full });
    expect(onChange).not.toHaveBeenCalled();
    expect(await store.remove("g4")).toBe(true);
    expect(isGoal(await store.add("One more")).id).toBe(`g${GOALS_MAX + 1}`);
  });

  it("rename: a new name keeps the id and madeAt; its own name in another case is fine; the same name writes nothing", async () => {
    isGoal(await store.add("Fewer bugs"));
    isGoal(await store.add("Sign-up"));
    clock = 5_000;
    expect(await store.rename("g1", "No bugs")).toEqual({ id: "g1", name: "No bugs", madeAt: 1_000 });
    expect(await store.rename("g1", "NO BUGS")).toEqual({ id: "g1", name: "NO BUGS", madeAt: 1_000 });
    onChange.mockClear();
    const before = readFileSync(file, "utf8");
    expect(await store.rename("g1", "NO BUGS")).toEqual({ id: "g1", name: "NO BUGS", madeAt: 1_000 });
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("rename refusals: no goal, a bad name, the name of another goal", async () => {
    isGoal(await store.add("Fewer bugs"));
    isGoal(await store.add("Sign-up"));
    onChange.mockClear();
    expect(await store.rename("g9", "New")).toEqual({ error: GOAL_ERR.none });
    expect(await store.rename("g9", "")).toEqual({ error: GOAL_ERR.none });
    expect(await store.rename("g1", "")).toEqual({ error: GOAL_ERR.name });
    expect(await store.rename("g1", "sign-UP")).toEqual({ error: GOAL_ERR.taken });
    expect((await store.list()).map((g) => g.name)).toEqual(["Fewer bugs", "Sign-up"]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("remove: true once, then false; the id is never used again", async () => {
    isGoal(await store.add("A"));
    isGoal(await store.add("B"));
    expect(await store.remove("g2")).toBe(true);
    expect(await store.remove("g2")).toBe(false);
    expect(await store.remove("g7")).toBe(false);
    expect(isGoal(await store.add("C")).id).toBe("g3");
    expect(isGoal(await store.add("B")).id).toBe("g4");
    expect((await store.list()).map((g) => g.id)).toEqual(["g1", "g3", "g4"]);
    expect(onChange).toHaveBeenCalledTimes(5);
  });

  it("the next id is above each id in the file: a hand edit cannot make an id come back", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, nextId: 2, goals: [{ id: "g8", name: "A", madeAt: 1 }] }));
    expect(isGoal(await store.add("B")).id).toBe("g9");
  });

  it("a bad entry is left out; the others read; a duplicate id reads once", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, nextId: 5, goals: [
      { id: "g1", name: "Good", madeAt: 1 },
      { id: "x2", name: "Bad id", madeAt: 1 },
      { id: "g3", name: "Two\nlines", madeAt: 1 },
      { id: "g4", name: "No time" },
      { id: "g1", name: "Again", madeAt: 2 },
    ] }));
    expect(await store.list()).toEqual([{ id: "g1", name: "Good", madeAt: 1 }]);
    expect(logs).toEqual([]);
    expect(isGoal(await store.add("New")).id).toBe("g5");
  });

  it("a torn file reads as no goals, is logged once, and is kept as .bad on a write; its ids do not come back", async () => {
    const torn = '{"v":1,"nextId":4,"goals":[{"id":"g6","name":"A"';
    writeFileSync(file, torn);
    expect(await store.list()).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(logs).toEqual(["[work] the goals file work-goals.json did not read: it reads as no goals"]);
    expect(existsSync(`${file}.bad`)).toBe(false);
    const g = isGoal(await store.add("New"));
    expect(g.id).toBe("g7");
    expect(readFileSync(`${file}.bad`, "utf8")).toBe(torn);
    expect(onDisk().goals).toEqual([g]);
    expect(logs.at(-1)).toBe("[work] the old goals file did not read: it is kept as work-goals.json.bad");
  });

  it("a file that is not { goals: [...] } reads as no goals", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, goals: "no" }));
    expect(await store.list()).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("a refusal on a torn file writes nothing: the file stays as it is", async () => {
    writeFileSync(file, "{");
    expect(await store.rename("g1", "New")).toEqual({ error: GOAL_ERR.none });
    expect(await store.remove("g1")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{");
    expect(existsSync(`${file}.bad`)).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("changes at the same time all go in, each with its own id", async () => {
    const out = await Promise.all(["A", "B", "C", "D"].map((n) => store.add(n)));
    expect(out.map((g) => isGoal(g).id).sort()).toEqual(["g1", "g2", "g3", "g4"]);
    expect(onDisk().goals).toHaveLength(4);
  });
});

describe("goalRefusal", () => {
  it("with no goal: only the user makes one", () => {
    expect(goalRefusal([])).toBe("there is no goal yet: only the user makes one");
  });
  it("with goals: each id and name", () => {
    expect(goalRefusal([{ id: "g1", name: "Sign-up", madeAt: 1 }, { id: "g3", name: "Fewer bugs", madeAt: 2 }]))
      .toBe('goal must be one of: g1 "Sign-up", g3 "Fewer bugs"');
  });
});
