// server/agents/sublist.ts — the sub-agents of an agent, from its hooks: one small file
// <dir>/<agentId>.json with an entry for each id (the harness's own sub-agent files are read by
// id only, subagents.ts; this list is where the ids come from). The writes of one file go one
// after the other and each is a temp file and a rename; a copy stays in memory.
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BG_CAP, type BgTask } from "../../src/lib/bgWork.js";
import { onChain } from "../chief/files.js";
import { isAgentId } from "../ids.js";
import type { HookPayload } from "./runtimes/types.js";
import { isSubagentId } from "./thread.js";
import type { SubagentState } from "./subagents.js";

export type SubEntry = { id: string; s: string; type: string; at: number; end?: number };

export const SUB_LIST_CAP = 1000;
// Row copies kept in memory (ended sub-agents that were read one time).
const KEPT_MAX = 2000;

const text = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
const sessionOf = (v: unknown): string => (typeof v === "string" && v.length > 0 && v.length <= 100 ? v : "");

// One entry too many: the oldest ended one goes; with none ended, the oldest open one.
function trim(list: SubEntry[]): SubEntry[] {
  if (list.length <= SUB_LIST_CAP) return list;
  const rank = (e: SubEntry): number => (e.end !== undefined ? e.end : Number.MAX_SAFE_INTEGER + e.at);
  return [...list].sort((a, b) => rank(b) - rank(a)).slice(0, SUB_LIST_CAP);
}

export class SubList {
  private mem = new Map<string, SubEntry[]>();
  private rows = new Map<string, { end: number | undefined; row: SubagentState }>();
  constructor(private dir: string) {}

  private file(agentId: string): string | null { return isAgentId(agentId) ? join(this.dir, `${agentId}.json`) : null; }

  // The file's entries; an unreadable file is an empty list. The caller holds the chain.
  private async load(agentId: string, path: string): Promise<SubEntry[]> {
    const held = this.mem.get(agentId);
    if (held) return held;
    let list: SubEntry[] = [];
    try {
      const o: unknown = JSON.parse(await readFile(path, "utf8"));
      if (Array.isArray(o)) {
        list = o.filter((e): e is SubEntry => !!e && isSubagentId(e.id) && typeof e.s === "string" && typeof e.type === "string" && Number.isFinite(e.at) && (e.end === undefined || Number.isFinite(e.end)));
      }
    } catch { /* none yet, or half written */ }
    this.mem.set(agentId, list);
    return list;
  }

  private async save(path: string, list: SubEntry[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(list));
      await rename(tmp, path);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }

  // SubagentStart: add, or a known id goes on (its `end` drops). SubagentStop: end. Stop: with the
  // list of background work, unknown sub-agents of it are added and each open entry it does not
  // hold ends. A Stop with no list says nothing about sub-agents.
  async note(agentId: string, body: HookPayload, now: number): Promise<void> {
    const path = this.file(agentId);
    const s = sessionOf(body.session_id);
    if (!path || !s) return;
    const ev = body.hook_event_name;
    const id = body.agent_id;
    if (ev === "SubagentStart" || ev === "SubagentStop") {
      if (!isSubagentId(id)) return;
    } else if (ev !== "Stop" || !Array.isArray(body.background_tasks)) return;
    await onChain(path, async () => {
      const list = [...(await this.load(agentId, path))];
      const at = list.findIndex((e) => e.id === id);
      if (ev === "SubagentStart") {
        if (at < 0) list.push({ id: id as string, s, type: text(body.agent_type, 60), at: now });
        else { const { end: _end, ...rest } = list[at]!; list[at] = { ...rest, s }; }
        for (const k of [...this.rows.keys()]) if (k.startsWith(`${agentId}\0`) && k.endsWith(`\0${id}`)) this.rows.delete(k);
      } else if (ev === "SubagentStop") {
        if (at < 0) list.push({ id: id as string, s, type: text(body.agent_type, 60), at: now, end: now });
        else if (list[at]!.end === undefined) list[at] = { ...list[at]!, end: now };
        else return;
      } else {
        const running = new Set<string>();
        for (const e of body.background_tasks as unknown[]) {
          const x = (e ?? {}) as { id?: unknown; type?: unknown; status?: unknown };
          if (x.type === "subagent" && x.status === "running" && isSubagentId(x.id) && running.size < BG_CAP) running.add(x.id);
        }
        for (const rid of running) if (!list.some((e) => e.id === rid)) list.push({ id: rid, s, type: "", at: now });
        for (let i = 0; i < list.length; i++) {
          const e = list[i]!;
          if (e.end === undefined && !running.has(e.id)) list[i] = { ...e, end: now };
        }
      }
      const next = trim(list);
      await this.save(path, next);
      this.mem.set(agentId, next);
    });
  }

  // Open ones first (newest start first), then ended ones (newest end first).
  async read(agentId: string, session: string): Promise<SubEntry[]> {
    const path = this.file(agentId);
    if (!path) return [];
    const list = await onChain(path, () => this.load(agentId, path));
    const mine = list.filter((e) => e.s === session);
    return [
      ...mine.filter((e) => e.end === undefined).sort((a, b) => b.at - a.at),
      ...mine.filter((e) => e.end !== undefined).sort((a, b) => b.end! - a.end!),
    ];
  }

  async drop(agentId: string): Promise<void> {
    const path = this.file(agentId);
    if (!path) return;
    await onChain(path, async () => {
      this.mem.delete(agentId);
      await unlink(path).catch(() => {});
    });
    for (const k of [...this.rows.keys()]) if (k.startsWith(`${agentId}\0`)) this.rows.delete(k);
  }

  // A row of a sub-agent that is not at work and was read one time: the next answer needs no read.
  keptRow(agentId: string, session: string, id: string, end: number | undefined): SubagentState | undefined {
    const k = this.rows.get(`${agentId}\0${session}\0${id}`);
    return k && k.end === end ? k.row : undefined;
  }
  keepRow(agentId: string, session: string, id: string, end: number | undefined, row: SubagentState): void {
    const key = `${agentId}\0${session}\0${id}`;
    this.rows.delete(key);
    this.rows.set(key, { end, row });
    while (this.rows.size > KEPT_MAX) this.rows.delete(this.rows.keys().next().value as string);
  }
}

// At boot, once the records are settled: an idle agent whose session is gone has no work (its
// Claude process is not there); one that lives and holds sub-agent entries whose file says done
// lost their hooks while the console was down. A read error keeps the entry.
type Settled = { id: string; status: string; bg?: BgTask[] };
export type SettleDeps<R extends Settled> = {
  list(): Promise<R[]>;
  alive(id: string): Promise<boolean>;
  states(rec: R, ids: string[]): Promise<Record<string, SubagentState>>;
  setBg(id: string, bg: BgTask[]): Promise<void>;
};

export async function settleBg<R extends Settled>(deps: SettleDeps<R>): Promise<void> {
  for (const rec of await deps.list()) {
    if (rec.status !== "idle" || !rec.bg?.length) continue;
    try {
      if (!(await deps.alive(rec.id))) { await deps.setBg(rec.id, []); continue; }
      const ids = rec.bg.filter((t) => t.kind === "sub" && isSubagentId(t.id)).map((t) => t.id);
      if (!ids.length) continue;
      const got = await deps.states(rec, ids);
      const gone = new Set(ids.filter((id) => got[id]?.state === "done"));
      if (gone.size) await deps.setBg(rec.id, rec.bg.filter((t) => !(t.kind === "sub" && gone.has(t.id))));
    } catch { /* this one stays as it is */ }
  }
}

// The rows of one page of entries. `atWork(id)`: the agent runs, or its work list holds the id.
// A sub-agent that is at work is done when its file says so, else it runs. One that is not at
// work is done when a hook ended it (or its file says so), else stopped. A row that is not at
// work and was read one time comes from memory, with no read.
export type RowCtx = {
  agentId: string;
  session: string;
  atWork(id: string): boolean;
  read(ids: string[]): Promise<Record<string, SubagentState>>;
};

function rowOf(e: SubEntry, f: SubagentState | undefined, work: boolean): SubagentState {
  const state: SubagentState["state"] = work ? (f?.state === "done" ? "done" : "running") : e.end !== undefined || f?.state === "done" ? "done" : "stopped";
  // The file knows the true end; a hook can come late (the console was down when it ended).
  const end = state === "running" ? undefined : (f?.state === "done" ? f.end : undefined) ?? e.end ?? f?.end ?? f?.last ?? e.at;
  const { end: _end, ...rest } = f ?? { id: e.id, description: "", agentType: e.type, state, last: e.end ?? e.at };
  return { ...rest, agentType: rest.agentType || e.type, state, start: rest.start ?? e.at, ...(end !== undefined ? { end } : {}) };
}

export async function subRowsOf(list: SubList, c: RowCtx, entries: SubEntry[]): Promise<SubagentState[]> {
  const kept = new Map<string, SubagentState>();
  const toRead: string[] = [];
  for (const e of entries) {
    const row = e.end === undefined && c.atWork(e.id) ? undefined : list.keptRow(c.agentId, c.session, e.id, e.end);
    if (row) kept.set(e.id, row);
    else toRead.push(e.id);
  }
  const got = toRead.length ? await c.read(toRead) : {};
  return entries.map((e) => {
    const old = kept.get(e.id);
    if (old) return old;
    // An entry that a hook ended is never at work.
    const work = e.end === undefined && c.atWork(e.id);
    const row = rowOf(e, got[e.id], work);
    // Kept only when it ended and its file was read with its meta (a row with no title is read again).
    if (e.end !== undefined && got[e.id]?.description) list.keepRow(c.agentId, c.session, e.id, e.end, row);
    return row;
  });
}
