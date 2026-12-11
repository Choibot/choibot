// server/chief/work/kinds.test.ts — the store of the added kinds: one JSON file in a temp dir.
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KIND_COLORS, KIND_ERRS, KIND_NAME_MAX, KINDS_FILE, KINDS_MAX, KindStore, kindName, kindRefusal, resolveKind } from "./kinds.js";
import type { OwnKind } from "./types.js";

let dir: string;
let file: string;
let clock: number;
let onChange: ReturnType<typeof vi.fn>;
let logs: string[];
let store: KindStore;
const onDisk = (): { v: number; nextId: number; kinds: OwnKind[] } => JSON.parse(readFileSync(file, "utf8"));
const isKind = (r: OwnKind | { error: string }): OwnKind => {
  if ("error" in r) throw new Error(r.error);
  return r;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kinds-"));
  file = join(dir, KINDS_FILE);
  clock = 1_000;
  onChange = vi.fn();
  logs = [];
  store = new KindStore({ file, onChange, now: () => clock, log: (s) => { logs.push(s); } });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("KindStore", () => {
  it("the file name is work-kinds.json; a missing file reads as no kinds and a read writes nothing", async () => {
    expect(KINDS_FILE).toBe("work-kinds.json");
    expect(await store.list()).toEqual([]);
    expect(() => statSync(file)).toThrow();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("add: ids k1, k2 in the order made, a colour slot each; the file holds them", async () => {
    const a = isKind(await store.add("Sales"));
    clock = 2_000;
    const b = isKind(await store.add("  Support  "));
    expect(a).toEqual({ id: "k1", name: "Sales", color: 1, madeAt: 1_000 });
    expect(b).toEqual({ id: "k2", name: "Support", color: 2, madeAt: 2_000 });
    expect(await store.list()).toEqual([a, b]);
    expect(onDisk()).toEqual({ v: 1, nextId: 3, kinds: [a, b] });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("the colours: slot 1 to 4, then they repeat; a free slot is used first", async () => {
    for (const n of ["A", "B", "C", "D", "E", "F"]) isKind(await store.add(n));
    expect((await store.list()).map((k) => k.color)).toEqual([1, 2, 3, 4, 1, 2]);
    expect(KIND_COLORS).toBe(4);
    await store.remove("k3");
    expect(isKind(await store.add("G")).color).toBe(3);
  });

  it("the name rules: 1 to 20 characters on one line, not an id, no second kind of the same name in any case", async () => {
    expect(await store.add("")).toEqual({ error: KIND_ERRS.name });
    expect(await store.add("   ")).toEqual({ error: KIND_ERRS.name });
    expect(await store.add("x".repeat(KIND_NAME_MAX + 1))).toEqual({ error: KIND_ERRS.name });
    expect(await store.add("Two\nlines")).toEqual({ error: KIND_ERRS.line });
    expect(await store.add("Two lines")).toEqual({ error: KIND_ERRS.line });
    expect(await store.add("k12")).toEqual({ error: KIND_ERRS.id });
    expect(await store.add("Bug")).toEqual({ error: KIND_ERRS.taken });
    expect(await store.add("ADMIN")).toEqual({ error: KIND_ERRS.taken });
    isKind(await store.add("x".repeat(KIND_NAME_MAX)));
    isKind(await store.add("Sales"));
    expect(await store.add("SALES")).toEqual({ error: KIND_ERRS.taken });
    expect((await store.list()).length).toBe(2);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("at most 24 kinds", async () => {
    for (let i = 1; i <= KINDS_MAX; i++) isKind(await store.add(`Kind ${i}`));
    expect(await store.add("One more")).toEqual({ error: KIND_ERRS.full });
    expect((await store.list()).length).toBe(24);
  });

  it("remove: the kind goes; an id is never given again; an unknown id is false and writes nothing", async () => {
    isKind(await store.add("Sales"));
    isKind(await store.add("Legal"));
    expect(await store.remove("k1")).toBe(true);
    expect(await store.remove("k1")).toBe(false);
    expect(await store.remove("k9")).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(3);
    expect(isKind(await store.add("Sales")).id).toBe("k3");
  });

  it("a torn file reads as no kinds, the log says it one time, and the next write keeps it as .bad above its ids", async () => {
    writeFileSync(file, '{"v":1,"nextId":4,"kinds":[{"id":"k3","name":"Sa');
    expect(await store.list()).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(logs).toEqual(["[work] the kinds file work-kinds.json did not read: it reads as no added kinds"]);
    expect(isKind(await store.add("New")).id).toBe("k4");
    expect(readFileSync(`${file}.bad`, "utf8")).toContain('"Sa');
    expect(logs.at(-1)).toBe("[work] the old kinds file did not read: it is kept as work-kinds.json.bad");
  });

  it("a bad entry is left out; the good ones stay", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, nextId: 5, kinds: [
      { id: "k1", name: "Sales", color: 1, madeAt: 1 },
      { id: "x2", name: "Bad id", color: 1, madeAt: 1 },
      { id: "k3", name: "sales", color: 2, madeAt: 1 }, // the same name
      { id: "k4", name: "Ops", color: 9, madeAt: 1 },   // no slot
    ] }));
    expect((await store.list()).map((k) => k.id)).toEqual(["k1"]);
    expect(isKind(await store.add("Ops")).id).toBe("k5");
  });
});

describe("kind names and refs", () => {
  const own: OwnKind[] = [{ id: "k2", name: "Sales", color: 1, madeAt: 1 }];
  it("kindName trims and keeps one line", () => {
    expect(kindName("  Sales  ")).toBe("Sales");
    expect(kindName("a\rb")).toEqual({ error: KIND_ERRS.line });
    expect(kindName("a\u0085b")).toEqual({ error: KIND_ERRS.line });
  });
  it("kindName drops a mark that does not show (zero-width, direction)", () => {
    expect(kindName("Sa\u200bles\u202e")).toBe("Sales");
    expect(kindName("\u200b\u2066")).toEqual({ error: KIND_ERRS.name });
    expect(kindName("\u200d")).toEqual({ error: KIND_ERRS.name });
    expect(kindName("Sa\u00adl\u061ces")).toBe("Sales");
    expect(resolveKind("Sa\u200bles", own)).toBe("k2");
    expect(kindName("Team \u{1F469}\u200d\u{1F4BB}")).toBe("Team \u{1F469}\u200d\u{1F4BB}"); // the joiner of an emoji stays
  });
  it("resolveKind: a built-in kind in any case, an added kind by its id or its name", () => {
    expect(resolveKind("bug", own)).toBe("bug");
    expect(resolveKind("Marketing", own)).toBe("marketing");
    expect(resolveKind("k2", own)).toBe("k2");
    expect(resolveKind("SALES", own)).toBe("k2");
    expect(resolveKind("k3", own)).toBeNull();
    expect(resolveKind("epic", own)).toBeNull();
  });
  it("the refusal names the built-in kinds and the command, never an added name", () => {
    expect(kindRefusal("tool")).toBe("kind must be one of: feature, bug, infra, chore, marketing, research, design, admin, or an added kind (`tool work kinds` lists them)");
  });
});
