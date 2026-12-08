import { mkdtemp, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveView } from "./view.js";
import { addItem } from "./ops.js";
import { NO_FILE, WORK_FILE, WorkStore } from "./store.js";
import type { WorkFile } from "./types.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "work-store-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const add = (title: string) => (f: WorkFile) => {
  const r = addItem(f, { title, origin: "lead", now: 5 });
  return "error" in r ? r : r.file;
};

describe("WorkStore", () => {
  it("writes the file on the first read and keeps `since`", async () => {
    let t = 1000;
    const s = new WorkStore({ leadsDir: dir, now: () => t });
    expect((await s.read("console")).since).toBe(1000);
    expect(JSON.parse(await readFile(join(dir, "console", WORK_FILE), "utf8")).since).toBe(1000);
    t = 2000;
    expect((await s.read("console")).since).toBe(1000);
  });
  it("reads bad JSON as an empty file without throwing", async () => {
    await mkdir(join(dir, "console"));
    await writeFile(join(dir, "console", WORK_FILE), "{not json");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await new WorkStore({ leadsDir: dir, now: () => 7 }).read("console");
    expect(f).toMatchObject({ v: 1, since: 7, items: [] });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
  it("keeps a file that does not read as work.json.bad before the first write over it", async () => {
    await mkdir(join(dir, "console"));
    const file = join(dir, "console", WORK_FILE);
    await writeFile(`${file}.bad`, "older");
    await writeFile(file, "{not json");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = new WorkStore({ leadsDir: dir, now: () => 7 });
    await s.update("console", add("a"));
    await s.update("console", add("b"));
    expect(await readFile(`${file}.bad`, "utf8")).toBe("{not json");
    expect(JSON.parse(await readFile(file, "utf8")).items.map((i: { title: string }) => i.title)).toEqual(["a", "b"]);
    expect(spy.mock.calls.filter((c) => String(c[0]).includes(".bad"))).toHaveLength(1);
    spy.mockRestore();
  });
  it("lands two concurrent updates and tells onChange", async () => {
    const seen: string[] = [];
    const s = new WorkStore({ leadsDir: dir, now: () => 9, onChange: (a) => seen.push(a) });
    await Promise.all([s.update("console", add("a")), s.update("console", add("b"))]);
    const f = await s.read("console");
    expect(f.items.map((i) => i.title).sort()).toEqual(["a", "b"]);
    expect(seen).toEqual(["console", "console"]);
  });
  it("drops a bad item and keeps the good one", async () => {
    const good = { id: "w1", title: "ok", origin: "lead", madeAt: 1, stepAt: 1, order: 1, links: { tickets: [], agents: [], prs: [] } };
    const badItems = [{ id: "w2", title: "no links", madeAt: 1, stepAt: 1, order: 2 }, { id: "x", title: 5 }, null, { ...good, id: "w3", links: { tickets: [1], agents: [], prs: [] } }];
    await mkdir(join(dir, "console"));
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ v: 1, since: 1, nextId: 4, items: [good, ...badItems], sorted: {}, marked: {}, seenMerged: [] }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await new WorkStore({ leadsDir: dir }).read("console");
    expect(f.items.map((i) => i.id)).toEqual(["w1"]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(() => deriveView("console", f, { leadId: "lead-console", now: 5, tickets: [], agents: [] })).not.toThrow();
  });
  it("leaves out a bad entry of sorted, marked and seenMerged; the next update and the view do not throw", async () => {
    const sorted = { q1a2b3c4d: null, q2a2b3c4d: { item: "w1" }, q3a2b3c4d: { item: "../x" }, q4a2b3c4d: { dismissed: { line: "x", at: 3 } }, q5a2b3c4d: { dismissed: null }, q6a2b3c4d: [] };
    const marked = { w1: 4, w2: null, q7a2b3c4d: "5" };
    await mkdir(join(dir, "console"));
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ v: 1, since: 1, nextId: 1, items: [], sorted, marked, seenMerged: ["qpr000001", null, 7] }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = new WorkStore({ leadsDir: dir, now: () => 5 });
    const f = await s.read("console");
    expect(f.sorted).toEqual({ q2a2b3c4d: { item: "w1" }, q4a2b3c4d: { dismissed: { line: "x", at: 3 } } });
    expect(f.marked).toEqual({ w1: 4 });
    expect(f.seenMerged).toEqual(["qpr000001"]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(() => deriveView("console", f, { leadId: "lead-console", now: 5, tickets: [], agents: [] })).not.toThrow();
    const out = await s.update("console", add("New"));
    spy.mockRestore();
    expect("error" in out).toBe(false);
  });
  it("a bad kind or a bad goal is left out and the item stays; good labels and labelAsk read as they are", async () => {
    const base = { origin: "lead", madeAt: 1, stepAt: 1, links: { tickets: [], agents: [], prs: [] } };
    const items = [
      { ...base, id: "w1", title: "good", order: 1, kind: "bug", goal: "g2" },
      { ...base, id: "w2", title: "bad kind", order: 2, kind: "epic", goal: "g1" },
      { ...base, id: "w3", title: "bad goal", order: 3, kind: "chore", goal: "Fewer bugs" },
      { ...base, id: "w4", title: "both bad", order: 4, kind: 7, goal: null },
    ];
    await mkdir(join(dir, "console"));
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ v: 1, since: 1, nextId: 5, items, sorted: {}, marked: {}, seenMerged: [], labelAsk: 9 }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await new WorkStore({ leadsDir: dir }).read("console");
    expect(f.items.map((i) => [i.id, i.kind ?? "-", i.goal ?? "-"])).toEqual([["w1", "bug", "g2"], ["w2", "-", "g1"], ["w3", "chore", "-"], ["w4", "-", "-"]]);
    expect(f.labelAsk).toBe(9);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]![0])).toContain("3 bad entries left out");
    spy.mockRestore();
  });
  it("goalDone: a good count reads as it is; a bad key or a bad count is left out", async () => {
    await mkdir(join(dir, "console"));
    const base = { v: 1, since: 1, nextId: 1, items: [], sorted: {}, marked: {}, seenMerged: [] };
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ ...base, goalDone: { g1: 3, g2: 0, goal: 2, g4: "5", g5: 1.5 } }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await new WorkStore({ leadsDir: dir }).read("console")).goalDone).toEqual({ g1: 3 });
    expect(String(spy.mock.calls[0]![0])).toContain("4 bad entries left out");
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ ...base, goalDone: [1] }));
    expect("goalDone" in (await new WorkStore({ leadsDir: dir }).read("console"))).toBe(false);
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ ...base, goalDone: { g1: 2 } }));
    spy.mockClear();
    expect((await new WorkStore({ leadsDir: dir }).read("console")).goalDone).toEqual({ g1: 2 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it("a labelAsk that is not a number is left out", async () => {
    await mkdir(join(dir, "console"));
    await writeFile(join(dir, "console", WORK_FILE), JSON.stringify({ v: 1, since: 1, nextId: 1, items: [], sorted: {}, marked: {}, seenMerged: [], labelAsk: "soon" }));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await new WorkStore({ leadsDir: dir }).read("console");
    expect("labelAsk" in f).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  it("peek never writes; an update with `existing` makes no file for a missing area", async () => {
    const s = new WorkStore({ leadsDir: dir });
    expect(await s.peek("gone")).toBeNull();
    expect(await s.update("gone", add("X"), { existing: true })).toEqual({ error: NO_FILE });
    await expect(readFile(join(dir, "gone", WORK_FILE), "utf8")).rejects.toThrow();
    expect(await s.areas()).toEqual([]);
    await s.update("here", add("A"));
    expect((await s.peek("here"))!.items.map((i) => i.title)).toEqual(["A"]);
    expect("error" in (await s.update("here", add("B"), { existing: true }))).toBe(false);
  });
  it("passes an error through, writes nothing and does not tell onChange", async () => {
    const onChange = vi.fn();
    const s = new WorkStore({ leadsDir: dir, onChange });
    expect(await s.update("console", () => ({ error: "nope" }))).toEqual({ error: "nope" });
    expect(onChange).not.toHaveBeenCalled();
  });
  it("lists the areas with a work file", async () => {
    const s = new WorkStore({ leadsDir: dir });
    await s.read("beta");
    await s.read("alpha");
    await mkdir(join(dir, "empty"));
    expect(await s.areas()).toEqual(["alpha", "beta"]);
  });
  it("refuses a bad area name", async () => {
    await expect(new WorkStore({ leadsDir: dir }).read("../x")).rejects.toThrow();
  });
});
