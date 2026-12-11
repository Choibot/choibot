// server/chief/work/store.ts — one work.json for each lead area, at <leadsDir>/<area>/work.json.
// Every change is one read-modify-write on the file's chain (files.ts onChain).
import { readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, onChain } from "../files.js";
import { AREA_RE } from "../leads/areas.js";
import { GOAL_ID_RE, ITEM_RE, emptyFile, isKindRef, prune } from "./ops.js";
import type { WorkFile, WorkItem } from "./types.js";

export const WORK_FILE = "work.json";
export const NO_FILE = "this lead has no work list";

type Opts = { leadsDir: string; now?: () => number; onChange?: (area: string) => void };

function valid(v: unknown): v is WorkFile {
  const f = v as Partial<WorkFile> | null;
  return !!f && typeof f === "object" && f.v === 1 && typeof f.since === "number" && typeof f.nextId === "number"
    && Array.isArray(f.items) && !!f.sorted && typeof f.sorted === "object" && !Array.isArray(f.sorted)
    && !!f.marked && typeof f.marked === "object" && !Array.isArray(f.marked) && Array.isArray(f.seenMerged);
}

const strs = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string");
const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);

// An item that every reader can open: a hand-edited file with a bad item loses only that item.
function goodItem(v: unknown): boolean {
  const i = v as Partial<WorkItem> | null;
  if (!i || typeof i !== "object") return false;
  const l = i.links as Partial<WorkItem["links"]> | undefined;
  return typeof i.id === "string" && ITEM_RE.test(i.id) && typeof i.title === "string"
    && num(i.madeAt) && num(i.stepAt) && num(i.order)
    && !!l && typeof l === "object" && strs(l.tickets) && strs(l.agents) && strs(l.prs)
    && (i.note === undefined || typeof i.note === "string")
    && (i.done === undefined || (!!i.done && num(i.done.at)))
    && (i.dropped === undefined || (!!i.dropped && num(i.dropped.at)));
}

// The labels of a good item: a kind of no form (not built in, no own kind id) or a goal that is no
// goal id is left out; the item stays. null when both are good.
function badLabels(i: WorkItem): WorkItem | null {
  const kind = i.kind === undefined || isKindRef(i.kind);
  const goal = i.goal === undefined || (typeof i.goal === "string" && GOAL_ID_RE.test(i.goal));
  if (kind && goal) return null;
  const next = { ...i };
  if (!kind) delete next.kind;
  if (!goal) delete next.goal;
  return next;
}

// A sorted entry: { item: "w3" } or { dismissed: { line, at } }.
function goodSort(v: unknown): boolean {
  const e = v as Record<string, unknown> | null;
  if (!e || typeof e !== "object" || Array.isArray(e)) return false;
  if ("item" in e) return typeof e.item === "string" && ITEM_RE.test(e.item);
  const d = e.dismissed as { line?: unknown; at?: unknown } | null | undefined;
  return !!d && typeof d === "object" && typeof d.line === "string" && num(d.at);
}

// Each entry of the file, as every reader opens it: a bad entry (a null, a wrong type) is left out,
// so it cannot throw later in prune() or in the view. The count is logged.
function clean(v: WorkFile, path: string): WorkFile {
  let relabeled = 0;
  const items = (v.items.filter(goodItem) as WorkItem[]).map((i) => {
    const fixed = badLabels(i);
    if (!fixed) return i;
    relabeled++;
    return fixed;
  });
  const labelAsk = v.labelAsk === undefined || num(v.labelAsk);
  const sorted = Object.fromEntries(Object.entries(v.sorted).filter(([, e]) => goodSort(e))) as WorkFile["sorted"];
  const marked = Object.fromEntries(Object.entries(v.marked).filter(([, at]) => num(at))) as WorkFile["marked"];
  const seenMerged = v.seenMerged.filter((x) => typeof x === "string");
  const counts = v.goalDone as unknown;
  const countsOk = counts === undefined || (!!counts && typeof counts === "object" && !Array.isArray(counts));
  const goalDone = Object.fromEntries(Object.entries(countsOk && counts ? counts as Record<string, unknown> : {})
    .filter(([k, n]) => GOAL_ID_RE.test(k) && Number.isSafeInteger(n) && (n as number) > 0)) as Record<string, number>;
  const badCounts = countsOk ? Object.keys(counts ?? {}).length - Object.keys(goalDone).length : 1;
  const left = (v.items.length - items.length) + (Object.keys(v.sorted).length - Object.keys(sorted).length)
    + (Object.keys(v.marked).length - Object.keys(marked).length) + (v.seenMerged.length - seenMerged.length)
    + relabeled + (labelAsk ? 0 : 1) + badCounts;
  if (left === 0) return v;
  console.error(`[work] ${path}: ${left} bad entr${left === 1 ? "y" : "ies"} left out`);
  const out: WorkFile = { ...v, items, sorted, marked, seenMerged };
  if (!labelAsk) delete out.labelAsk;
  if (Object.keys(goalDone).length) out.goalDone = goalDone; else delete out.goalDone;
  return out;
}

export class WorkStore {
  private readonly now: () => number;
  constructor(private readonly o: Opts) {
    this.now = o.now ?? Date.now;
  }

  private path(area: string): string {
    if (!AREA_RE.test(area)) throw new Error(`invalid area: ${area.slice(0, 40)}`);
    return join(this.o.leadsDir, area, WORK_FILE);
  }

  // The file, or null when it is missing; a torn or wrong file reads as empty (logged, not thrown).
  private async load(path: string, o?: { bad?: { is: boolean } }): Promise<WorkFile | null> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    try {
      const v: unknown = JSON.parse(text);
      if (valid(v)) return clean(v, path);
    } catch { /* falls through to the log */ }
    if (o?.bad) o.bad.is = true;
    console.error(`[work] ${path} is not a work file: reading it as empty`);
    return emptyFile(this.now());
  }

  async read(area: string): Promise<WorkFile> {
    const path = this.path(area);
    const cur = await this.load(path);
    if (cur) return cur;
    // Missing: write the empty file once, so `since` stays.
    return onChain(path, async () => {
      const again = await this.load(path);
      if (again) return again;
      const f = emptyFile(this.now());
      await atomicWrite(path, JSON.stringify(f, null, 2));
      return f;
    });
  }

  // The file, or null when it is missing. It never writes: the watch and the sweep read with it, so
  // the folder of a lead that was removed does not come back.
  async peek(area: string): Promise<WorkFile | null> {
    return this.load(this.path(area));
  }

  // `existing`: a missing file is not made; the change is refused (the watch and the sweep).
  async update(area: string, fn: (f: WorkFile) => WorkFile | { error: string }, o?: { existing?: boolean }): Promise<WorkFile | { error: string }> {
    const path = this.path(area);
    const res = await onChain(path, async () => {
      const bad = { is: false };
      const loaded = await this.load(path, { bad });
      if (!loaded && o?.existing) return { error: NO_FILE };
      const cur = loaded ?? emptyFile(this.now());
      const next = fn(cur);
      if ("error" in next) return next;
      const out = prune(next, this.now());
      // A file that did not read is kept as work.json.bad (one copy) before the write replaces it.
      if (bad.is) {
        try {
          await rename(path, `${path}.bad`);
          console.error(`[work] ${area}: the old work file is kept as ${WORK_FILE}.bad`);
        } catch { /* the write goes on */ }
      }
      await atomicWrite(path, JSON.stringify(out, null, 2));
      return out;
    });
    if (!("error" in res)) this.o.onChange?.(area);
    return res;
  }

  async areas(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.o.leadsDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw err;
    }
    const out: string[] = [];
    for (const n of names.sort()) {
      if (!AREA_RE.test(n)) continue;
      try { await readFile(join(this.o.leadsDir, n, WORK_FILE)); out.push(n); } catch { /* none */ }
    }
    return out;
  }
}
