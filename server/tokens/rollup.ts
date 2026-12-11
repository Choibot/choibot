// server/tokens/rollup.ts — the day roll-up of the Usage page: per record file, its token
// numbers per UTC day and model, its read position and its owner. One JSON file in the console's
// own data folder (0600 in a 0700 folder), written after a pass that changed something, and
// every 200 files read in a long pass (a console that stops goes on from there).
//
// A pass reads only what is new: a file whose size and time did not change is not opened again
// (basic mode) or costs one helper call that also gives its first new bytes (strong protection,
// sessionread.ts read-thread). The key of a file is device:inode, so a hard-linked copy counts one
// time. A file that shrank, or a new file at the same path, is counted again from zero; a file
// that is gone keeps its days (a closed or deleted agent stays in the past days). An inode that a
// file of another name takes (the old file is gone) is a new file: the old entry keeps its days
// under another key.
import { constants } from "node:fs";
import { open, readFile, type FileHandle } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { AgentRecord } from "../agents/store.js";
import { isSessionId } from "../agents/hooks.js";
import { atomicWrite } from "../chief/files.js";
import type { Transcript } from "../agents/sessionread.js";
import { folderCtx, folderOwner, listProjects, projectDirName, subFile, subFiles, type AgentInfo, type Kind, type Match, type Owner } from "./finder.js";
import { newCursor, PIECE, readFrom, type Cursor, type FileDays, type Source } from "./reader.js";

export const KEEP_DAYS = 62;
const DAY_MS = 86_400_000;
const SAVE_EVERY = 200;
const FIRST_DELAY_MS = 30_000;
const EVERY_MS = 5 * 60_000;
const POKE_AFTER_MS = 60_000;
// Strong protection: a file of an agent that does not run is checked when it grew in one of the
// last passes, or one time an hour.
const GREW_PASSES = 3;
const CHECK_MS = 3_600_000;

export type FileEntry = {
  p: string;          // the path where it was last found; "" when the file is gone and another file has its inode
  sz: number;         // size and mtime (ms) at the last read
  mt: number;
  c: Cursor;
  d: FileDays;
  s?: string;         // its session id (a sub-agent file: the session of its parent)
  sub?: 1;            // a sub-agent's own file
  cx?: 1;             // a Codex thread file
  o: Owner;
  r: number;          // the rank of the owner's match (finder.ts)
  ck: number;         // the last check (ms)
  gr: number;         // the pass of the last growth
  bt?: number;        // its birth time (ms), when the file system gives one (basic mode)
};

// v 2 (2026-12-10): a Part has the long cache write, and a model key can end in HIGH (reader.ts).
// A file of v 1 is a new start: its parts count again from zero.
export type RollupState = {
  v: 2;
  firstDone: boolean;
  passes: number;
  // The first day with all records (UTC): basic mode lists the old files of the folders too;
  // strong protection sees only the files of the agents of today.
  from?: string;
  files: Record<string, FileEntry>;     // device:inode → entry
  sessions: Record<string, string>;     // session id → agent id
  agents: Record<string, AgentInfo>;    // agent id → what the page needs, also after a delete
};

export type WorkList = { area: string; items: { id: string; title: string; agents: string[] }[] }[];

export type Opened = { facts: { size: number; mtimeMs: number; dev: string; ino: string; bt?: number }; src: Source; close(): Promise<void> };

export type RollupDeps = {
  file: string;
  records(): Promise<AgentRecord[]>;
  work(): Promise<WorkList>;
  areas(): Promise<string[]>;
  sessionFile(rec: AgentRecord): Promise<string | null>;
  isCodex(path: string): boolean;
  workspaceDir: string;
  worktreeRoot: string;
  strong: boolean;
  // Basic mode: the projects folders to list (finder.ts projectRoots).
  roots(): Promise<string[]>;
  // Strong protection: the sub-agent ids of one session (the console's own list).
  subs?(agentId: string, session: string): Promise<string[]>;
  // Strong protection: a record file through the helper (sessionread.ts openTranscript).
  helperOpen?(path: string, first: { pos: number; len: number }): Promise<Transcript | null>;
  now?(): number;
  log?(line: string): void;
  saveEvery?: number;
};

type Cand = { path: string; session?: string; sub: boolean; codex: boolean; dir?: string; mtime: number; match?: Match };

// The console's own open: never through a link, a regular file only; reads into the reader's
// work buffer.
async function ownOpen(path: string): Promise<Opened | null> {
  let fh: FileHandle;
  try { fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error("not a file");
    const readInto = async (dst: Buffer, off: number, pos: number, len: number): Promise<number> => {
      let got = 0;
      while (got < len) {
        const { bytesRead } = await fh.read(dst, off + got, len - got, pos + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      return got;
    };
    return {
      facts: { size: st.size, mtimeMs: st.mtimeMs, dev: String(st.dev), ino: String(st.ino), ...(st.birthtimeMs > 0 ? { bt: Math.round(st.birthtimeMs) } : {}) },
      src: {
        readInto,
        async read(pos, len) { const b = Buffer.allocUnsafe(len); return b.subarray(0, await readInto(b, 0, pos, len)); },
      },
      close: () => fh.close().catch(() => {}),
    };
  } catch {
    await fh.close().catch(() => {});
    return null;
  }
}

// A free key for the entry of a gone file, next to the key of its inode.
function retiredKey(st: RollupState, key: string): string {
  let n = 1;
  while (st.files[`${key}~${n}`]) n++;
  return `${key}~${n}`;
}

const kindOf = (rec: AgentRecord): Kind =>
  rec.kind === "lead" ? "lead" : rec.kind === "fleet-master" ? "master" : rec.kind === "coordinator" ? "coordinator" : "worker";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
export const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function emptyState(): RollupState {
  return { v: 2, firstDone: false, passes: 0, files: {}, sessions: {}, agents: {} };
}

// A saved file of another shape, or a broken one, is a new start.
function parseState(raw: string): RollupState {
  try {
    const v = JSON.parse(raw) as RollupState;
    if (!v || v.v !== 2 || typeof v.files !== "object" || typeof v.sessions !== "object" || typeof v.agents !== "object") return emptyState();
    const files: Record<string, FileEntry> = {};
    for (const [k, e] of Object.entries(v.files ?? {})) {
      if (e && typeof e.p === "string" && num(e.sz) && num(e.mt) && e.c && num(e.c.pos) && Array.isArray(e.c.open) && e.d && typeof e.d === "object" && e.o && typeof e.o.kind === "string") files[k] = e;
    }
    const out: RollupState = { v: 2, firstDone: v.firstDone === true, passes: num(v.passes) ? v.passes : 0, files, sessions: v.sessions ?? {}, agents: v.agents ?? {} };
    if (typeof v.from === "string" && DAY_RE.test(v.from)) out.from = v.from;
    return out;
  } catch {
    return emptyState();
  }
}

export class TokenRollup {
  private state: RollupState | null = null;
  private running: Promise<void> | null = null;
  private lastEnd = 0;
  private timers: NodeJS.Timeout[] = [];
  private readonly now: () => number;

  constructor(private d: RollupDeps) {
    this.now = d.now ?? Date.now;
  }

  start(): void {
    void this.load();
    const first = setTimeout(() => {
      void this.pass();
      const every = setInterval(() => void this.pass(), EVERY_MS);
      every.unref?.();
      this.timers.push(every);
    }, FIRST_DELAY_MS);
    first.unref?.();
    this.timers.push(first);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  // A page view: a pass when the last one ended more than a minute ago (it does not wait).
  poke(): void {
    if (this.running || this.now() - this.lastEnd < POKE_AFTER_MS) return;
    void this.pass();
  }

  snapshot(): RollupState | null { return this.state; }

  async load(): Promise<RollupState> {
    if (this.state) return this.state;
    let raw = "";
    try { raw = await readFile(this.d.file, "utf8"); } catch { /* the first start */ }
    this.state ??= raw ? parseState(raw) : emptyState();
    return this.state;
  }

  pass(): Promise<void> {
    this.running ??= this.passNow()
      .catch((err) => this.d.log?.(`usage roll-up: the pass stopped (${err instanceof Error ? err.message.split("\n")[0] : "error"})`))
      .finally(() => { this.running = null; this.lastEnd = this.now(); });
    return this.running;
  }

  private async save(st: RollupState): Promise<void> {
    await atomicWrite(this.d.file, JSON.stringify(st));
  }

  private async passNow(): Promise<void> {
    const st = await this.load();
    const now = this.now();
    const recs = await this.d.records();
    const work = await this.d.work().catch(() => [] as WorkList);
    const areas = await this.d.areas().catch(() => [] as string[]);
    this.refreshAgents(st, recs, work);

    const cands = await this.candidates(st, recs, now);
    const ctx = folderCtx(st.agents, { workspaceDir: this.d.workspaceDir, worktreeRoot: this.d.worktreeRoot, areas });
    const byPath = new Map<string, string>();
    for (const [k, e] of Object.entries(st.files)) if (e.p) byPath.set(e.p, k);

    let changed = false;
    let read = 0;
    let missed = 0;
    for (const c of cands) {
      const m = this.matchOf(st, c, ctx);
      if (!m) continue;
      const f = await this.openOne(c, st.files[byPath.get(c.path) ?? ""]?.c.pos ?? 0);
      if (!f) continue;
      try {
        const key = `${f.facts.dev}:${f.facts.ino}`;
        const old = byPath.get(c.path);
        if (old !== undefined && old !== key) { delete st.files[old]; changed = true; } // a new file at the path
        let e: FileEntry | undefined = st.files[key];
        if (e && basename(e.p) !== basename(c.path) && !(await this.stillAt(e, key))) { // the inode of a gone file: a new file
          st.files[retiredKey(st, key)] = { ...e, p: "" };
          e = undefined;
          changed = true;
        }
        const born = f.facts.bt;
        if (e && (f.facts.size < e.sz || (born && e.bt && born !== e.bt))) { e.c = newCursor(); e.d = {}; e.sz = 0; e.mt = 0; } // it shrank, or a new file of the same name
        if (!e) {
          e = { p: c.path, sz: 0, mt: 0, c: newCursor(), d: {}, o: m.owner, r: m.rank, ck: now, gr: st.passes };
          if (c.sub) e.sub = 1;
          if (c.codex) e.cx = 1;
          st.files[key] = e;
        }
        byPath.set(c.path, key);
        if (born) e.bt = born;
        if (c.session) e.s = c.session;
        e.p = c.path;
        e.ck = now;
        if (m.rank <= e.r && JSON.stringify(m.owner) !== JSON.stringify(e.o)) { e.o = m.owner; e.r = m.rank; changed = true; }
        const mtime = Math.round(f.facts.mtimeMs);
        if (f.facts.size !== e.sz || mtime !== e.mt) {
          if (f.facts.size > e.c.pos) await readFrom(f.src, f.facts.size, e.c, e.d, { sub: c.sub, codex: c.codex });
          if (f.facts.size > e.sz) e.gr = st.passes;
          e.sz = f.facts.size;
          e.mt = mtime;
          changed = true;
          if (++read % (this.d.saveEvery ?? SAVE_EVERY) === 0) await this.save(st);
        }
      } catch {
        missed++; // a file replaced or cut while it was read: the next pass reads it again
      } finally {
        await f.close();
      }
      if (c.session && m.owner.agent && !c.sub) st.sessions[c.session] ??= m.owner.agent;
    }

    if (missed) this.d.log?.(`usage roll-up: ${missed} files changed while they were read; the next pass reads them`);
    if (this.prune(st, recs, now)) changed = true;
    if (!st.firstDone) {
      st.firstDone = true;
      st.from = dayOf(this.d.strong ? now : now - KEEP_DAYS * DAY_MS);
      changed = true;
    }
    st.passes++;
    if (changed) await this.save(st);
  }

  // What the page needs of each agent: kind, area (a worker: the area of the lead that started
  // it), folder and work item. An agent whose record is gone keeps what was known.
  private refreshAgents(st: RollupState, recs: AgentRecord[], work: WorkList): void {
    const byId = new Map(recs.map((r) => [r.id, r]));
    const areaOf = (rec: AgentRecord): string | undefined => {
      let at: AgentRecord | undefined = rec;
      for (let i = 0; at && i < 6; i++) {
        if (at.kind === "lead") return at.area;
        const up: string | undefined = at.spawnedBy;
        if (!up) return undefined;
        const next = byId.get(up);
        if (!next) return st.agents[up]?.ar;
        at = next;
      }
      return undefined;
    };
    const items = new Map<string, { it: string; ti: string }>();
    for (const w of work) for (const it of w.items) for (const a of it.agents) items.set(a, { it: `${w.area}/${it.id}`, ti: it.title });
    for (const rec of recs) {
      const k = kindOf(rec);
      const ar = k === "master" || k === "coordinator" ? undefined : areaOf(rec);
      const cwd = rec.cwd ?? (rec.repo ? rec.worktree : this.d.workspaceDir);
      const a: AgentInfo = { k };
      if (ar) a.ar = ar;
      if (cwd) a.f = projectDirName(cwd);
      const was = st.agents[rec.id];
      if (k === "worker" && was?.it) { a.it = was.it; a.ti = was.ti; } // the item can leave the work list
      st.agents[rec.id] = a;
      if (isSessionId(rec.sessionId)) st.sessions[rec.sessionId] = rec.id;
    }
    for (const [id, a] of Object.entries(st.agents)) {
      const it = items.get(id);
      if (it && a.k === "worker") { a.it = it.it; a.ti = it.ti; }
    }
  }

  // The files to look at in this pass, newest first.
  private async candidates(st: RollupState, recs: AgentRecord[], now: number): Promise<Cand[]> {
    const out = new Map<string, Cand>();
    const add = (c: Cand) => { if (!out.has(c.path)) out.set(c.path, c); };
    const known: Cand[] = [];
    for (const rec of recs) {
      const path = await this.d.sessionFile(rec).catch(() => null);
      if (!path) continue;
      const codex = this.d.isCodex(path);
      const session = codex ? rec.id : rec.sessionId ?? undefined;
      known.push({ path, session, sub: false, codex, mtime: Number.MAX_SAFE_INTEGER, match: { owner: this.ownerOf(st, rec.id), rank: 1 } });
      if (codex || !session) continue;
      const subs = this.d.strong
        ? ((await this.d.subs?.(rec.id, session).catch(() => [])) ?? []).map((id) => subFile(path, id)).filter((p): p is string => !!p)
        : await subFiles(path.slice(0, -".jsonl".length));
      for (const s of subs) known.push({ path: s, session, sub: true, codex: false, mtime: Number.MAX_SAFE_INTEGER - 1 });
    }
    if (this.d.strong) {
      const running = new Set(recs.filter((r) => r.status === "running").map((r) => r.id));
      const due = (e: FileEntry) => (e.o.agent !== undefined && running.has(e.o.agent)) || st.passes - e.gr < GREW_PASSES || now - e.ck >= CHECK_MS;
      const byPath = new Map(Object.values(st.files).filter((e) => e.p).map((e) => [e.p, e]));
      for (const c of known) {
        const e = byPath.get(c.path);
        if (!e || due(e)) add(e ? { ...c, mtime: e.mt } : c);
      }
      for (const e of Object.values(st.files)) if (e.p && due(e)) add({ path: e.p, session: e.s, sub: e.sub === 1, codex: e.cx === 1, mtime: e.mt });
    } else {
      for (const c of known) add(c);
      for (const l of await listProjects(await this.d.roots(), now - KEEP_DAYS * DAY_MS)) {
        const k = out.get(l.path);
        if (k) { k.dir = l.dir; k.mtime = l.mtime; } else add({ path: l.path, session: l.session, sub: l.sub, codex: false, dir: l.dir, mtime: l.mtime });
      }
    }
    return [...out.values()].sort((a, b) => b.mtime - a.mtime);
  }

  private ownerOf(st: RollupState, agent: string): Owner {
    const a = st.agents[agent];
    return a ? { agent, kind: a.k, ...(a.ar ? { area: a.ar } : {}) } : { agent, kind: "worker" };
  }

  // The best match of a file: its session's agent, else its folder (finder.ts).
  private matchOf(st: RollupState, c: Cand, ctx: ReturnType<typeof folderCtx>): Match | null {
    if (c.match) return c.match;
    const agent = c.session ? st.sessions[c.session] : undefined;
    if (agent) return { owner: this.ownerOf(st, agent), rank: 1 };
    if (c.codex) return null;
    const dir = c.dir ?? basename(c.sub ? dirname(dirname(dirname(c.path))) : dirname(c.path));
    return folderOwner(dir, ctx);
  }

  private async openOne(c: Cand, pos: number, len = PIECE): Promise<Opened | null> {
    if (!this.d.strong || c.codex) return ownOpen(c.path);
    const t = await this.d.helperOpen?.(c.path, { pos, len }).catch(() => null);
    if (!t) return null;
    return { facts: t.facts, src: { read: (p, l) => t.read(p, l) }, close: () => t.close() };
  }

  // Whether the file of an entry is still at its last path: then the path of this pass is a
  // second name of the same file (a hard link), not a new file on the inode of a gone one.
  private async stillAt(e: FileEntry, key: string): Promise<boolean> {
    const f = await this.openOne({ path: e.p, sub: e.sub === 1, codex: e.cx === 1, mtime: 0 }, 0, 1).catch(() => null);
    if (!f) return false;
    try { return `${f.facts.dev}:${f.facts.ino}` === key; } finally { await f.close(); }
  }

  // Days older than KEEP_DAYS go; a file with no day left and no change in that time goes; an
  // agent or a session that no file and no record names goes.
  private prune(st: RollupState, recs: AgentRecord[], now: number): boolean {
    const cut = new Date(now - KEEP_DAYS * DAY_MS).toISOString().slice(0, 10);
    let changed = false;
    const agents = new Set(recs.map((r) => r.id));
    const sessions = new Set<string>();
    for (const r of recs) if (r.sessionId) sessions.add(r.sessionId);
    for (const [k, e] of Object.entries(st.files)) {
      for (const day of Object.keys(e.d)) if (day < cut) { delete e.d[day]; changed = true; }
      // An answer's lines come within seconds: a file still for a day needs no list of its last ids.
      if (e.c.open.length && e.mt < now - DAY_MS) { e.c.open = []; changed = true; }
      if (Object.keys(e.d).length === 0 && e.mt < now - KEEP_DAYS * DAY_MS) { delete st.files[k]; changed = true; continue; }
      if (e.o.agent) agents.add(e.o.agent);
      if (e.s) sessions.add(e.s);
    }
    for (const id of Object.keys(st.agents)) if (!agents.has(id)) { delete st.agents[id]; changed = true; }
    for (const s of Object.keys(st.sessions)) if (!sessions.has(s)) { delete st.sessions[s]; changed = true; }
    return changed;
  }
}
