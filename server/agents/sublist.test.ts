import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SubList, SUB_LIST_CAP, settleBg, subRowsOf } from "./sublist.js";
import type { SubagentState } from "./subagents.js";
import type { BgTask } from "../../src/lib/bgWork.js";

const A = "a521e7a16e68e274c";
const B = "a60f72618901508d2";
const S = "sess-1";
let dir: string;
let list: SubList;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "sublist-")); list = new SubList(dir); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

const start = (id: string, session = S, type = "general-purpose") => ({ hook_event_name: "SubagentStart", agent_id: id, agent_type: type, session_id: session });
const stop = (id: string, session = S) => ({ hook_event_name: "SubagentStop", agent_id: id, session_id: session });
const stopTurn = (tasks: unknown, session = S) => ({ hook_event_name: "Stop", session_id: session, ...(tasks === undefined ? {} : { background_tasks: tasks }) });

describe("SubList", () => {
  it("adds a start, ends it on a stop, and reads open first (newest start), then ended (newest end)", async () => {
    await list.note("ag1", start(A), 100);
    await list.note("ag1", start(B), 200);
    expect((await list.read("ag1", S)).map((e) => e.id)).toEqual([B, A]);
    await list.note("ag1", stop(A), 300);
    expect(await list.read("ag1", S)).toEqual([
      { id: B, s: S, type: "general-purpose", at: 200 },
      { id: A, s: S, type: "general-purpose", at: 100, end: 300 },
    ]);
    await list.note("ag1", stop(B), 250);
    expect((await list.read("ag1", S)).map((e) => e.id)).toEqual([A, B]);
  });

  it("a start of a known id drops its end: the sub-agent goes on", async () => {
    await list.note("ag1", start(A), 100);
    await list.note("ag1", stop(A), 200);
    await list.note("ag1", start(A), 300);
    const [e] = await list.read("ag1", S);
    expect(e).toMatchObject({ id: A, at: 100 });
    expect(e).not.toHaveProperty("end");
  });

  it("a Stop with a list ends each open entry the list does not hold, and adds unknown running sub-agents", async () => {
    await list.note("ag1", start(A), 100);
    await list.note("ag1", start(B), 110);
    await list.note("ag1", stopTurn([{ id: B, type: "subagent", status: "running" }, { id: "c1", type: "shell", status: "running" }, { id: "a999999", type: "subagent", status: "running" }]), 500);
    const rows = await list.read("ag1", S);
    expect(rows.map((e) => [e.id, e.end])).toEqual([["a999999", undefined], [B, undefined], [A, 500]]);
  });

  it("a Stop with no background_tasks array changes nothing", async () => {
    await list.note("ag1", start(A), 100);
    await list.note("ag1", stopTurn(undefined), 500);
    await list.note("ag1", stopTurn("junk"), 600);
    expect((await list.read("ag1", S))[0]).not.toHaveProperty("end");
  });

  it("gives only the entries of the asked session", async () => {
    await list.note("ag1", start(A, "old"), 100);
    await list.note("ag1", start(B), 200);
    expect((await list.read("ag1", S)).map((e) => e.id)).toEqual([B]);
    expect((await list.read("ag1", "old")).map((e) => e.id)).toEqual([A]);
  });

  it("ignores junk ids, junk agent ids and a missing session", async () => {
    for (const bad of ["../x", "a/b", "", "x".repeat(65), "ab"]) await list.note("ag1", start(bad), 1);
    await list.note("ag1", { hook_event_name: "SubagentStart", agent_id: A, agent_type: "x" }, 1);
    await list.note("../evil", start(A), 1);
    expect(await list.read("ag1", S)).toEqual([]);
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  });

  it("keeps 1000: the oldest ended ones go first", async () => {
    const ids = Array.from({ length: SUB_LIST_CAP + 5 }, (_, i) => `a${String(i).padStart(7, "0")}`);
    await list.note("ag1", start(ids[0]!), 1); // stays open and is the oldest
    for (let i = 1; i < ids.length; i++) {
      await list.note("ag1", start(ids[i]!), 10 + i);
      await list.note("ag1", stop(ids[i]!), 10 + i);
    }
    const rows = await list.read("ag1", S);
    expect(rows).toHaveLength(SUB_LIST_CAP);
    expect(rows[0]!.id).toBe(ids[0]);
    expect(rows.some((e) => e.id === ids[1])).toBe(false);
    expect(rows.some((e) => e.id === ids[ids.length - 1])).toBe(true);
  }, 60_000);

  it("survives a new object over the same folder, writes no temp file left, and drop removes the file", async () => {
    await list.note("ag1", start(A), 100);
    expect((await new SubList(dir).read("ag1", S)).map((e) => e.id)).toEqual([A]);
    expect(await readdir(dir)).toEqual(["ag1.json"]);
    await list.drop("ag1");
    expect(await readdir(dir)).toEqual([]);
    expect(await list.read("ag1", S)).toEqual([]);
  });

  it("reads an unreadable file as empty and then writes it new", async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "ag1.json"), "{not json");
    expect(await list.read("ag1", S)).toEqual([]);
    await list.note("ag1", start(A), 1);
    expect(JSON.parse(await readFile(join(dir, "ag1.json"), "utf8"))).toHaveLength(1);
  });

  it("many hooks at once all land (one chain for each file)", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `b${String(i).padStart(7, "0")}`);
    await Promise.all(ids.map((id, i) => list.note("ag1", start(id), i)));
    expect(await list.read("ag1", S)).toHaveLength(20);
  });

  it("keeps a read row of an ended one by agent, session, id and end; a new start drops it", async () => {
    const row = { id: A, description: "d", agentType: "t", state: "done", last: 1 } as SubagentState;
    list.keepRow("ag1", S, A, 300, row);
    expect(list.keptRow("ag1", S, A, 300)).toBe(row);
    expect(list.keptRow("ag1", S, A, 301)).toBeUndefined();
    await list.note("ag1", start(A), 400);
    expect(list.keptRow("ag1", S, A, 300)).toBeUndefined();
  });
});

describe("settleBg", () => {
  type Rec = { id: string; status: string; bg?: BgTask[] };
  const rec = (id: string, bg: BgTask[], status = "idle"): Rec => ({ id, status, bg });
  const sub = (id: string): BgTask => ({ id, kind: "sub", at: 1 });
  const cmd: BgTask = { id: "c1", kind: "cmd", at: 1 };
  const st = (id: string, state: SubagentState["state"]): SubagentState => ({ id, description: "", agentType: "", state, last: 1 });

  function rig(recs: Rec[], alive: Record<string, boolean>, states: (id: string, ids: string[]) => Promise<Record<string, SubagentState>>) {
    const set: Record<string, BgTask[]> = {};
    const asked: string[][] = [];
    return {
      set, asked,
      run: () => settleBg({
        list: async () => recs, alive: async (id) => alive[id] ?? false,
        states: async (r, ids) => { asked.push(ids); return states(r.id, ids); },
        setBg: async (id, bg) => { set[id] = bg; },
      }),
    };
  }

  it("clears the list of an idle agent whose session is gone", async () => {
    const r = rig([rec("x", [sub(A), cmd])], { x: false }, async () => ({}));
    await r.run();
    expect(r.set).toEqual({ x: [] });
    expect(r.asked).toEqual([]);
  });

  it("for a live idle agent drops the sub entries whose file says done, keeps the rest", async () => {
    const r = rig([rec("x", [sub(A), sub(B), cmd])], { x: true }, async () => ({ [A]: st(A, "done"), [B]: st(B, "running") }));
    await r.run();
    expect(r.set).toEqual({ x: [sub(B), cmd] });
    expect(r.asked).toEqual([[A, B]]);
  });

  it("keeps everything on a read error, and a sub with no file", async () => {
    const bad = rig([rec("x", [sub(A)])], { x: true }, async () => { throw new Error("read"); });
    await bad.run();
    expect(bad.set).toEqual({});
    const none = rig([rec("x", [sub(A)])], { x: true }, async () => ({}));
    await none.run();
    expect(none.set).toEqual({});
  });

  it("leaves running agents, agents with no bg and an empty bg alone", async () => {
    const r = rig([rec("a", [sub(A)], "running"), { id: "b", status: "idle" }, rec("c", [])], { a: true, b: true, c: true }, async () => ({}));
    await r.run();
    expect(r.set).toEqual({});
    expect(r.asked).toEqual([]);
  });
});

describe("subRowsOf", () => {
  const entry = { id: A, s: S, type: "general-purpose", at: 1000, end: 90_000 };
  const row = async (f: Partial<SubagentState>) => {
    const file = { id: A, description: "Read the store", agentType: "general-purpose", state: "done", start: 1000, last: 5000, ...f } as SubagentState;
    return (await subRowsOf(list, { agentId: "ag1", session: S, atWork: () => false, read: async () => ({ [A]: file }) }, [entry]))[0];
  };
  it("the end in the file wins over a late hook", async () => {
    expect(await row({ end: 5000 })).toMatchObject({ state: "done", start: 1000, end: 5000 });
  });
  it("a file with no closing message has the end of the hook", async () => {
    expect(await row({ state: "stopped", end: 5000 })).toMatchObject({ state: "done", start: 1000, end: 90_000 });
  });
});
