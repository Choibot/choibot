// server/chief/work/goals.ts — the goals of the user: short names that work items point to (item.goal).
// Only the user makes, renames and removes a goal (api.ts); a lead reads them and puts their ids on
// its own items. One JSON file (<chief root>/work-goals.json, { v: 1, nextId, goals: Goal[] }); each
// change is one read-modify-write on the file's chain (files.ts onChain + atomicWrite). Ids are g1,
// g2, ... and nextId only goes up: the id of a removed goal is never used again. A missing file reads
// as no goals; a torn or wrong one reads as no goals (logged) and is kept as work-goals.json.bad (one
// copy) before a write replaces it (the same as backlog/ideas.ts).
import { readFile, rename } from "node:fs/promises";
import { oneLine } from "../../text.js";
import { atomicWrite, onChain } from "../files.js";
import { GOAL_ID_RE } from "./ops.js";
import type { Goal } from "./types.js";

export const GOALS_FILE = "work-goals.json";
export const GOAL_NAME_MAX = 60;
export const GOALS_MAX = 30;
export const GOAL_ERR = {
  name: `a goal name is 1 to ${GOAL_NAME_MAX} characters`,
  taken: "there is a goal with this name",
  full: `there are ${GOALS_MAX} goals: remove one first`,
  none: "no goal with this id",
} as const;

type GoalsFile = { v: 1; nextId: number; goals: Goal[] };
type Opts = { file: string; onChange?: () => void; now?: () => number; log?: (s: string) => void };
// A step on the chain: the answer, and the next file when it changes.
type Step<T> = { out: T; next?: GoalsFile };

const ID_TOP = 1_000_000_000;
const idNum = (id: string): number => Number(id.slice(1));
const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);

// One line, 1 to GOAL_NAME_MAX characters; null when it does not fit.
function nameOf(raw: string): string | null {
  const t = oneLine(raw);
  return t.length >= 1 && t.length <= GOAL_NAME_MAX ? t : null;
}

// An entry every reader can open: a hand-edited file with a bad entry loses only that entry.
function goodGoal(v: unknown): v is Goal {
  const g = v as Partial<Goal> | null;
  return !!g && typeof g === "object" && typeof g.id === "string" && GOAL_ID_RE.test(g.id)
    && typeof g.name === "string" && nameOf(g.name) === g.name && num(g.madeAt);
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The next id is above every id in the file, so a hand edit cannot make an id come back.
function nextIdOf(v: unknown, goals: Goal[]): number {
  const stored = typeof v === "number" && Number.isInteger(v) && v >= 1 && v < ID_TOP ? v : 1;
  return goals.reduce((m, g) => Math.max(m, idNum(g.id) + 1), stored);
}

// A torn file: work items can still carry its ids, so the next id starts above each id in its text.
function floorOf(text: string): number {
  let n = 1;
  for (const m of text.matchAll(/"g([1-9][0-9]{0,8})"/g)) n = Math.max(n, Number(m[1]) + 1);
  const next = /"nextId"\s*:\s*([1-9][0-9]{0,8})\b/.exec(text);
  return next ? Math.max(n, Number(next[1])) : n;
}

// The refusal when a lead names a goal that is not in the list: the goals there are, or none.
export function goalRefusal(goals: Goal[]): string {
  if (goals.length === 0) return "there is no goal yet: only the user makes one";
  return `goal must be one of: ${goals.map((g) => `${g.id} "${g.name}"`).join(", ")}`;
}

export class GoalStore {
  private readonly now: () => number;
  private warned = false;
  constructor(private readonly o: Opts) {
    this.now = o.now ?? Date.now;
  }

  private log(s: string): void {
    (this.o.log ?? console.error)(s);
  }

  // `bad.is` is set when the file is there but does not read (torn, or not { goals: [...] }).
  // Any other read error (EMFILE, EIO, EACCES) throws: a write must not replace good goals.
  private async read(bad?: { is: boolean }): Promise<GoalsFile> {
    let text: string;
    try {
      text = await readFile(this.o.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, nextId: 1, goals: [] };
      throw err;
    }
    try {
      const f = JSON.parse(text) as { nextId?: unknown; goals?: unknown } | null;
      if (f && typeof f === "object" && Array.isArray(f.goals)) {
        const goals: Goal[] = [];
        for (const g of f.goals) if (goodGoal(g) && !goals.some((x) => x.id === g.id)) goals.push(g);
        this.warned = false;
        return { v: 1, nextId: nextIdOf(f.nextId, goals), goals };
      }
    } catch { /* torn: falls through */ }
    // Logged once until the file reads again: the work page reads the goals often.
    if (!this.warned) this.log(`[work] the goals file ${GOALS_FILE} did not read: it reads as no goals`);
    this.warned = true;
    if (bad) bad.is = true;
    return { v: 1, nextId: floorOf(text), goals: [] };
  }

  // In the order they were made.
  async list(): Promise<Goal[]> {
    return (await this.read()).goals;
  }

  // One change on the file's chain; onChange only after a write.
  private async write<T>(fn: (cur: GoalsFile) => Step<T>): Promise<T> {
    const step = await onChain(this.o.file, async () => {
      const bad = { is: false };
      const s = fn(await this.read(bad));
      if (!s.next) return s;
      // A file that did not read is kept as work-goals.json.bad (one copy) before the write
      // replaces it: the goals in it can still be put back by hand.
      if (bad.is) {
        try {
          await rename(this.o.file, `${this.o.file}.bad`);
          this.log(`[work] the old goals file did not read: it is kept as ${GOALS_FILE}.bad`);
        } catch { /* the write goes on */ }
      }
      await atomicWrite(this.o.file, JSON.stringify(s.next, null, 2));
      return s;
    });
    if (step.next) this.o.onChange?.();
    return step.out;
  }

  add(raw: string): Promise<Goal | { error: string }> {
    const name = nameOf(raw);
    if (name === null) return Promise.resolve({ error: GOAL_ERR.name });
    return this.write<Goal | { error: string }>((cur) => {
      if (cur.goals.length >= GOALS_MAX) return { out: { error: GOAL_ERR.full } };
      if (cur.goals.some((g) => sameName(g.name, name))) return { out: { error: GOAL_ERR.taken } };
      const goal: Goal = { id: `g${cur.nextId}`, name, madeAt: this.now() };
      return { out: goal, next: { v: 1, nextId: cur.nextId + 1, goals: [...cur.goals, goal] } };
    });
  }

  // A rename may change only the case of the goal's own name.
  rename(id: string, raw: string): Promise<Goal | { error: string }> {
    const name = nameOf(raw);
    return this.write<Goal | { error: string }>((cur) => {
      const old = cur.goals.find((g) => g.id === id);
      if (!old) return { out: { error: GOAL_ERR.none } };
      if (name === null) return { out: { error: GOAL_ERR.name } };
      if (cur.goals.some((g) => g.id !== id && sameName(g.name, name))) return { out: { error: GOAL_ERR.taken } };
      if (old.name === name) return { out: old };
      const goal: Goal = { ...old, name };
      return { out: goal, next: { ...cur, goals: cur.goals.map((g) => (g.id === id ? goal : g)) } };
    });
  }

  // The caller clears the goal on the work items first (api.ts).
  remove(id: string): Promise<boolean> {
    return this.write((cur) => {
      if (!cur.goals.some((g) => g.id === id)) return { out: false };
      return { out: true, next: { ...cur, goals: cur.goals.filter((g) => g.id !== id) } };
    });
  }
}
