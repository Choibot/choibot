import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import type { Transcript } from "../agents/sessionread.js";
import { projectDirName } from "./finder.js";
import { TokenRollup, type FileEntry, type RollupDeps, type WorkList } from "./rollup.js";
import { answer, MARK, prompt } from "./testkit.js";

const writes: string[] = [];
vi.mock("../chief/files.js", async (orig) => {
  const real = await orig<typeof import("../chief/files.js")>();
  return { ...real, atomicWrite: async (p: string, data: string) => { writes.push(data); await real.atomicWrite(p, data); } };
});

const LEAD = "aaaaaaaa-0000-0000-0000-000000000001";
const WORKER = "bbbbbbbb-0000-0000-0000-000000000002";
const S_LEAD = "11111111-0000-0000-0000-000000000001";
const S_WORK = "22222222-0000-0000-0000-000000000002";
const S_OLD = "33333333-0000-0000-0000-000000000003";
const S_X = "44444444-0000-0000-0000-000000000004";
const WS = "/srv/ws";
const LEAD_CWD = "/srv/homes/leads/web/agent";
const WORK_CWD = `${WS}/app/.agent-worktrees/agent-bbbbbbbb`;
const NOW = Date.parse("2026-12-10T12:00:00Z");

let tmp: string[] = [];
afterEach(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); tmp = []; writes.length = 0; });

function rec(o: Partial<AgentRecord> & { id: string }): AgentRecord {
  return { label: "x", repo: "", worktree: "", sessionId: null, hookToken: "t", status: "idle", createdAt: 0, ...o } as AgentRecord;
}

function setup(o: { strong?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), "usage-roll-"));
  tmp.push(d);
  const root = join(d, "projects");
  const file = join(d, "data", "usage", "rollup.json");
  const at = (cwd: string, session: string) => join(root, projectDirName(cwd), `${session}.jsonl`);
  let recs: AgentRecord[] = [
    rec({ id: LEAD, kind: "lead", area: "web", cwd: LEAD_CWD, sessionId: S_LEAD }),
    rec({ id: WORKER, spawnedBy: LEAD, cwd: WORK_CWD, sessionId: S_WORK, status: "running" }),
  ];
  let work: WorkList = [{ area: "web", items: [{ id: "i1", title: "Fix the page", agents: [WORKER] }] }];
  const write = (path: string, lines: string[]) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, lines.map((l) => `${l}\n`).join("")); };
  const deps: RollupDeps = {
    file, records: async () => recs, work: async () => work, areas: async () => ["web"],
    sessionFile: async (r) => (r.sessionId ? at(r.cwd ?? WS, r.sessionId) : null),
    isCodex: () => false, workspaceDir: WS, worktreeRoot: ".agent-worktrees", strong: o.strong ?? false,
    roots: async () => [root], now: () => NOW,
  };
  return { d, root, file, at, deps, write, setRecs: (r: AgentRecord[]) => { recs = r; }, setWork: (w: WorkList) => { work = w; } };
}

const entries = (r: TokenRollup): FileEntry[] => Object.values(r.snapshot()!.files);
const entryOf = (r: TokenRollup, path: string): FileEntry | undefined => entries(r).find((e) => e.p === path);

describe("TokenRollup (basic mode)", () => {
  it("counts each file one time, reads only new bytes, and keeps the owner of each file", async () => {
    const t = setup();
    const lead = t.at(LEAD_CWD, S_LEAD);
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(lead, [prompt(), answer({ id: "l1", i: 10, out: 5 })]);
    t.write(worker, [answer({ id: "w1", i: 20, cr: 100 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    expect(r.snapshot()!.firstDone).toBe(true);
    expect(r.snapshot()!.from).toBe("2026-10-09");
    expect(entryOf(r, lead)!.o).toEqual({ agent: LEAD, kind: "lead", area: "web" });
    expect(entryOf(r, worker)!.o).toEqual({ agent: WORKER, kind: "worker", area: "web" });
    expect(r.snapshot()!.agents[WORKER]).toMatchObject({ k: "worker", ar: "web", it: "web/i1", ti: "Fix the page" });
    expect(entryOf(r, lead)!.d["2026-12-09"]).toEqual({ p: [0, 0, 0, 0, 0, 1, 0], "m|claude-opus-5-5": [10, 0, 0, 5, 1, 0, 0] });

    // No change: no read and no write of the state file.
    const saved = writes.length;
    await r.pass();
    expect(writes.length).toBe(saved);

    appendFileSync(worker, `${answer({ id: "w2", i: 1 })}\n`);
    await r.pass();
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([21, 0, 100, 0, 2, 0, 0]);
    expect(entryOf(r, worker)!.c.pos).toBe(statSync(worker).size);
  });

  it("keeps the days of a closed or deleted agent, under the same owner", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w1", i: 20 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    t.setRecs([rec({ id: LEAD, kind: "lead", area: "web", cwd: LEAD_CWD, sessionId: S_LEAD })]);
    appendFileSync(worker, `${answer({ id: "w2", i: 1 })}\n`);
    await r.pass();
    expect(entryOf(r, worker)!.o.agent).toBe(WORKER);
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(21);
    expect(r.snapshot()!.agents[WORKER]).toMatchObject({ k: "worker", ar: "web" });
    expect(r.snapshot()!.sessions[S_WORK]).toBe(WORKER);
  });

  it("finds past sessions by their folder, sub-agent files, and leaves a person's own folder out", async () => {
    const t = setup();
    const past = t.at(LEAD_CWD, S_OLD);
    const other = t.at(`${WS}/notes`, S_X);
    const own = t.at("/home/person/project", "55555555-0000-0000-0000-000000000005");
    const sub = join(t.root, projectDirName(WORK_CWD), S_WORK, "subagents", "agent-a1.jsonl");
    t.write(t.at(WORK_CWD, S_WORK), [answer({ id: "w1", i: 1 })]);
    t.write(past, [answer({ id: "o1", i: 3 })]);
    t.write(other, [answer({ id: "x1", i: 4 })]);
    t.write(own, [answer({ id: "y1", i: 5 })]);
    t.write(sub, [answer({ id: "s1", i: 6 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    expect(entryOf(r, past)!.o).toEqual({ agent: LEAD, kind: "lead", area: "web" });
    expect(entryOf(r, past)!.r).toBe(2);
    expect(entryOf(r, other)!.o).toEqual({ kind: "other" });
    expect(entryOf(r, own)).toBeUndefined();
    expect(entryOf(r, sub)!.o.agent).toBe(WORKER);
    expect(entryOf(r, sub)!.d["2026-12-09"]).toEqual({ "s|claude-opus-5-5": [6, 0, 0, 0, 1, 0, 0] });
    // The past session is now known by its id.
    expect(r.snapshot()!.sessions[S_OLD]).toBe(LEAD);
  });

  it("counts a hard-linked copy one time", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w1", i: 20 })]);
    const copy = t.at(`${WS}/copy`, S_WORK);
    mkdirSync(join(copy, ".."), { recursive: true });
    linkSync(worker, copy);
    const r = new TokenRollup(t.deps);
    await r.pass();
    await r.pass();
    expect(entries(r)).toHaveLength(1);
    expect(entries(r)[0].d["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(20);
  });

  it("counts a hard link under another name one time", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w1", i: 20 })]);
    const copy = t.at(WORK_CWD, S_X);
    linkSync(worker, copy);
    const r = new TokenRollup(t.deps);
    await r.pass();
    appendFileSync(worker, `${answer({ id: "w2", i: 1 })}\n`);
    await r.pass();
    await r.pass();
    expect(Object.keys(r.snapshot()!.files)).toHaveLength(1);
    expect(entries(r)[0].d["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(21);
  });

  it("counts again from zero a file that shrank, and a new file at the same path", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w1", i: 20 }), answer({ id: "w2", i: 30 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    writeFileSync(worker, `${answer({ id: "w3", i: 7 })}\n`); // same inode, fewer bytes
    await r.pass();
    expect(entries(r)).toHaveLength(1);
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([7, 0, 0, 0, 1, 0, 0]);
    t.write(`${worker}.new`, [answer({ id: "w4", i: 9 }), answer({ id: "w5", i: 1 })]);
    renameSync(`${worker}.new`, worker); // a new inode at the path
    await r.pass();
    expect(entries(r)).toHaveLength(1);
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([10, 0, 0, 0, 2, 0, 0]);
  });

  it("takes the inode of a gone file as a new file, and keeps the old file's days", async () => {
    const t = setup();
    const gone = t.at(LEAD_CWD, S_OLD);
    const next = t.at(LEAD_CWD, S_X);
    t.write(gone, [answer({ id: "o1", i: 20 }), answer({ id: "o2", i: 30 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    // The same inode under another name, with fewer bytes and then with more: the file system
    // gives the inode of the gone file to the next one.
    renameSync(gone, next);
    writeFileSync(next, `${answer({ id: "n1", i: 7 })}\n`);
    await r.pass();
    const keys = Object.keys(r.snapshot()!.files);
    expect(keys).toHaveLength(2);
    expect(keys.filter((k) => k.endsWith("~1"))).toHaveLength(1);
    const old = entries(r).find((e) => e.p === "")!;
    expect(old.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([50, 0, 0, 0, 2, 0, 0]);
    expect(entryOf(r, next)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([7, 0, 0, 0, 1, 0, 0]);

    const big = t.at(LEAD_CWD, "77777777-0000-0000-0000-000000000007");
    renameSync(next, big);
    writeFileSync(big, [answer({ id: "b1", i: 1 }), answer({ id: "b2", i: 2 }), answer({ id: "b3", i: 4 })].map((l) => `${l}\n`).join(""));
    await r.pass();
    expect(entries(r)).toHaveLength(3);
    expect(entryOf(r, big)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([7, 0, 0, 0, 3, 0, 0]);
    expect(entryOf(r, big)!.c.pos).toBe(statSync(big).size);
    // A retired entry is never opened again, and it goes when its days go.
    await r.pass();
    expect(entries(r).filter((e) => e.p === "")).toHaveLength(2);
  });

  it("counts again from zero a new file of the same name on the same inode (birth time)", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w1", i: 20 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    const e = entryOf(r, worker)!;
    if (e.bt === undefined) return; // this file system gives no birth time
    e.bt -= 1000; // as if the file of the last pass was born before
    appendFileSync(worker, `${answer({ id: "w2", i: 3 })}\n`);
    await r.pass();
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"]).toEqual([23, 0, 0, 0, 2, 0, 0]);
    expect(entryOf(r, worker)!.bt).toBe(Math.round(statSync(worker).birthtimeMs));
  });

  it("keeps the work item of a worker when the item leaves the work list", async () => {
    const t = setup();
    const r = new TokenRollup(t.deps);
    await r.pass();
    expect(r.snapshot()!.agents[WORKER]).toMatchObject({ it: "web/i1", ti: "Fix the page" });
    t.setWork([{ area: "web", items: [{ id: "i2", title: "Other", agents: [LEAD] }] }]);
    await r.pass();
    expect(r.snapshot()!.agents[WORKER]).toMatchObject({ it: "web/i1", ti: "Fix the page" });
    expect(r.snapshot()!.agents[LEAD].it).toBeUndefined();
  });

  it("drops days older than 62 days", async () => {
    const t = setup();
    const worker = t.at(WORK_CWD, S_WORK);
    t.write(worker, [answer({ id: "w0", i: 50, ts: "2026-09-01T10:00:00Z" }), answer({ id: "w1", i: 2 })]);
    const r = new TokenRollup(t.deps);
    await r.pass();
    expect(Object.keys(entryOf(r, worker)!.d)).toEqual(["2026-12-09"]);
  });

  it("saves during a long pass, goes on after a restart, and keeps no text (0600 file)", async () => {
    const t = setup();
    for (let i = 0; i < 5; i++) t.write(t.at(`${WS}/f${i}`, `6666666${i}-0000-0000-0000-000000000000`), [answer({ id: `m${i}`, i: 1 })]);
    const r = new TokenRollup({ ...t.deps, saveEvery: 2 });
    await r.pass();
    expect(writes).toHaveLength(3); // after 2 files, after 4 files, at the end
    expect(JSON.parse(writes[0]).firstDone).toBe(false);
    expect(Object.keys(JSON.parse(writes[0]).files)).toHaveLength(2);
    const raw = readFileSync(t.file, "utf8");
    expect(raw).not.toContain(MARK);
    expect(statSync(t.file).mode & 0o777).toBe(0o600);
    expect(statSync(join(t.file, "..")).mode & 0o777).toBe(0o700);

    // A new start from the saved file: nothing is read or counted again.
    writeFileSync(t.file, writes[1]);
    const again = new TokenRollup(t.deps);
    await again.pass();
    expect(again.snapshot()!.firstDone).toBe(true);
    const sum = entries(again).reduce((n, e) => n + (e.d["2026-12-09"]?.["m|claude-opus-5-5"]?.[0] ?? 0), 0);
    expect(sum).toBe(5);
  });

  it("starts fresh from a broken state file", async () => {
    const t = setup();
    mkdirSync(join(t.file, ".."), { recursive: true });
    writeFileSync(t.file, "{not json");
    const r = new TokenRollup(t.deps);
    expect((await r.load()).files).toEqual({});
  });
});

describe("TokenRollup (strong protection)", () => {
  // The helper's read over a real file: one call gives the facts and the first range.
  function helper(calls: { path: string; pos: number }[]) {
    return async (path: string, first: { pos: number; len: number }): Promise<Transcript | null> => {
      calls.push({ path, pos: first.pos });
      let st;
      try { st = statSync(path); } catch { return null; }
      const bytes = readFileSync(path);
      return {
        facts: { size: st.size, mtimeMs: st.mtimeMs, dev: String(st.dev), ino: String(st.ino) },
        read: async (pos, len) => bytes.subarray(pos, Math.min(pos + len, st.size)),
        close: async () => {},
      };
    };
  }

  it("reads the files of the records and their sub-agent ids, and an idle agent's quiet file once an hour", async () => {
    const t = setup({ strong: true });
    const lead = t.at(LEAD_CWD, S_LEAD);
    const worker = t.at(WORK_CWD, S_WORK);
    const sub = join(t.root, projectDirName(WORK_CWD), S_WORK, "subagents", "agent-a1.jsonl");
    t.write(lead, [answer({ id: "l1", i: 10 })]);
    t.write(worker, [answer({ id: "w1", i: 20 })]);
    t.write(sub, [answer({ id: "s1", i: 6 })]);
    // Not found in strong mode: the console cannot list the folders.
    t.write(t.at(`${WS}/notes`, S_X), [answer({ id: "x1", i: 4 })]);
    const calls: { path: string; pos: number }[] = [];
    let now = NOW;
    const r = new TokenRollup({
      ...t.deps, now: () => now, helperOpen: helper(calls),
      subs: async (id, session) => (id === WORKER && session === S_WORK ? ["a1", "../x"] : []),
    });
    await r.pass();
    expect(calls.map((c) => c.path).sort()).toEqual([lead, sub, worker].sort());
    expect(entries(r)).toHaveLength(3);
    // Strong protection sees only the files of today's agents: the page has all records from today.
    expect(r.snapshot()!.from).toBe("2026-12-10");

    // The next passes: the running worker's files each time; the idle lead's file stops after
    // 3 passes with no growth, until an hour went by.
    const before = statSync(worker).size;
    appendFileSync(worker, `${answer({ id: "w2", i: 1 })}\n`);
    calls.length = 0;
    await r.pass();
    // One call at the saved position gives the facts and the new bytes.
    expect(calls.filter((c) => c.path === worker)).toEqual([{ path: worker, pos: before }]);
    expect(entryOf(r, worker)!.d["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(21);
    for (let i = 0; i < 3; i++) await r.pass();
    calls.length = 0;
    await r.pass();
    expect(calls.map((c) => c.path)).not.toContain(lead);
    now += 3_600_000;
    await r.pass();
    expect(calls.map((c) => c.path)).toContain(lead);
  });
});
