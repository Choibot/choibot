// src/lib/allWork.ts — the Work page: the tasks of all leads from GET /api/work (the paired user or
// the master), the writes of the page (the paired user only) and pure helpers: the tasks, the
// filters, the counts of the tiles, the order of a stage, the sums of a goal and the short words.
// Titles, notes, ticket titles, goal names and the names of added kinds are written by agents or by
// the user: callers render them as plain text.
import { chiefFetch, refusalSentence } from "./chief";
import { NOT_SAVED, WorkRefused, type WriteResult } from "./work";
import {
  WORK_KINDS, type AllWork, type Goal, type KindRef, type OwnKind, type PrMark, type WorkKind, type WorkRow, type WorkStage,
} from "../../server/chief/work/types";

type FetchDeps = Parameters<typeof chiefFetch>[2];

export { WORK_KINDS };
export type { AllWork, Goal, KindRef, OwnKind, WorkKind, WorkStage };
export type OpenStage = Exclude<WorkStage, "done">;
export const OPEN_STAGES: readonly OpenStage[] = ["you", "review", "build", "next"];
export const KIND_NAME: Record<WorkKind, string> = {
  feature: "Feature", bug: "Bug", infra: "Infra", chore: "Chore", marketing: "Marketing", research: "Research", design: "Design", admin: "Admin",
};
export const isBuiltInKind = (k: string): k is WorkKind => (WORK_KINDS as readonly string[]).includes(k);
// A kind as the page shows it: its name and its colour (a built-in kind: data-kind; an added kind:
// its colour slot, data-kc). An added kind that is not in the list (removed): null.
export type KindLook = { name: string; kind?: WorkKind; slot?: number };
export function kindLook(k: KindRef, kinds: readonly OwnKind[]): KindLook | null {
  if (isBuiltInKind(k)) return { name: KIND_NAME[k], kind: k };
  const own = kinds.find((x) => x.id === k);
  return own ? { name: own.name, slot: own.color } : null;
}
// Every kind of a menu: the built-in ones first, in their order, then the added ones, oldest first.
export const allKinds = (kinds: readonly OwnKind[]): KindRef[] => [...WORK_KINDS, ...kinds.map((k) => k.id as KindRef)];
export const STAGE_NAME: Record<WorkStage, string> = { you: "Waits for you", review: "Review", build: "Build", next: "Next", done: "Done this week" };

// One task of one lead. `key` is its name on the page (an item id is unique only inside its lead).
export type Task = { key: string; area: string; row: WorkRow };
export const taskKey = (area: string, id: string): string => `${area}/${id}`;

// Every task of every lead: the open ones and the done or dropped ones of this week.
export function tasksOf(all: AllWork): Task[] {
  const out: Task[] = [];
  const seen = new Set<string>();
  for (const v of all.areas) {
    for (const row of [...v.waits, ...v.work, ...v.next, ...v.done]) {
      const key = taskKey(v.area, row.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, area: v.area, row });
    }
  }
  return out;
}
// The leads of the page: each live lead, also one with no task yet. An older server names none:
// then the leads are those that have a list.
export const leadsOf = (all: AllWork): string[] => all.leads ?? all.areas.map((v) => v.area);
export const isOpen = (t: Task): boolean => t.row.stage !== "done";
// Done, not dropped: the only tasks that a "done" count includes.
export const isDone = (t: Task): boolean => t.row.stage === "done" && !t.row.dropped;

// The filters of the page. area null: all leads. goal NO_GOAL: the tasks with no goal.
export const NO_GOAL = "none";
export type Filter = { area: string | null; kind: KindRef | null; goal: string | null };
export const NO_FILTER: Filter = { area: null, kind: null, goal: null };
export function fits(t: Task, f: Filter, anyGoal = false): boolean {
  if (f.area !== null && t.area !== f.area) return false;
  if (f.kind !== null && t.row.kind !== f.kind) return false;
  if (anyGoal || f.goal === null) return true;
  return f.goal === NO_GOAL ? !t.row.goal : t.row.goal === f.goal;
}

const byOrder = (a: Task, b: Task): number => a.row.order - b.row.order || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0);

// The line of a lead: its tasks in "Next", in its own order.
export const nextLine = (tasks: Task[], area: string): Task[] =>
  tasks.filter((t) => t.area === area && t.row.stage === "next").sort(byOrder);

// The place of each task in its lead's part of its stage (1 = first), by the lead's own order.
export function places(tasks: Task[]): Map<string, number> {
  const out = new Map<string, number>();
  const n = new Map<string, number>();
  for (const t of [...tasks].sort(byOrder)) {
    const k = `${t.row.stage}/${t.area}`;
    const place = (n.get(k) ?? 0) + 1;
    n.set(k, place);
    out.set(t.key, place);
  }
  return out;
}

// The order of a stage: the place inside its lead first, then the lead's place. So the first task
// of each lead comes before the second task of each lead.
export function stageTasks(tasks: Task[], stage: OpenStage, leads: string[], f: Filter = NO_FILTER): Task[] {
  const place = places(tasks);
  return tasks.filter((t) => t.row.stage === stage && fits(t, f))
    .sort((a, b) => (place.get(a.key) ?? 0) - (place.get(b.key) ?? 0) || leads.indexOf(a.area) - leads.indexOf(b.area));
}

// The open tasks in the order of the page: by stage, then as stageTasks.
export function openTasks(tasks: Task[], leads: string[], f: Filter = NO_FILTER, anyGoal = false): Task[] {
  const place = places(tasks);
  return tasks.filter((t) => isOpen(t) && fits(t, f, anyGoal))
    .sort((a, b) => OPEN_STAGES.indexOf(a.row.stage as OpenStage) - OPEN_STAGES.indexOf(b.row.stage as OpenStage)
      || (place.get(a.key) ?? 0) - (place.get(b.key) ?? 0) || leads.indexOf(a.area) - leads.indexOf(b.area));
}

// "Done this week": the done and the dropped tasks, the newest first.
export const doneTasks = (tasks: Task[], f: Filter = NO_FILTER): Task[] =>
  tasks.filter((t) => t.row.stage === "done" && fits(t, f)).sort((a, b) => (b.row.doneAt ?? 0) - (a.row.doneAt ?? 0));

// The five tiles. A dropped task is in no count.
export type Counts = Record<WorkStage, number>;
export function counts(tasks: Task[], f: Filter = NO_FILTER): Counts {
  const c: Counts = { you: 0, review: 0, build: 0, next: 0, done: 0 };
  for (const t of tasks) if (fits(t, f) && !t.row.dropped) c[t.row.stage] += 1;
  return c;
}
// The tasks that wait for the user: the number on the "Work" row of the side menu.
export const waitsForYou = (all: AllWork | null): number => (all ? tasksOf(all).filter((t) => t.row.stage === "you").length : 0);
export const openCount = (tasks: Task[], area: string | null): number =>
  tasks.filter((t) => isOpen(t) && (area === null || t.area === area)).length;

// The sums of a goal. done: its done tasks of all time, of all leads (goalDone). open: its open
// tasks, in the order of the page. work: in Review or in Build.
export type GoalSum = { done: number; open: Task[]; you: number; work: number; next: number; total: number; frac: number; leads: string[] };
export function goalSum(all: AllWork, tasks: Task[], goalId: string): GoalSum {
  const leads = leadsOf(all);
  const done = all.areas.reduce((n, v) => n + (v.goalDone?.[goalId] ?? 0), 0);
  const open = openTasks(tasks, leads).filter((t) => t.row.goal === goalId);
  const of = (...st: WorkStage[]): number => open.filter((t) => st.includes(t.row.stage)).length;
  const total = done + open.length;
  return {
    done, open, you: of("you"), work: of("review", "build"), next: of("next"), total, frac: total ? done / total : 0,
    leads: leads.filter((a) => open.some((t) => t.area === a)),
  };
}
// A reached goal: it has tasks and all of them are done. A goal with no task is not reached.
export const reached = (s: GoalSum): boolean => s.total > 0 && s.open.length === 0;
export const goalOf = (goals: Goal[], id: string | undefined): Goal | undefined => (id ? goals.find((g) => g.id === id) : undefined);

// The pull request of a row: an open one for an open task, the merged one for a done task.
export function prOf(row: WorkRow): PrMark | null {
  const want = (p: PrMark): boolean => (row.stage === "done" ? p.state === "merged" : p.state === "open" || p.state === "unknown");
  const hit = row.links.prs.filter(want);
  return hit.find((p) => p.number !== null) ?? hit[0] ?? null;
}
// Only a web address opens from the page.
export const webUrl = (url: string): string | null => (/^https:\/\//.test(url) ? url : null);

// "after <id>" in the facts of a row: the item that it waits for (server/chief/work/view.ts).
export function afterId(facts: string): string | null {
  for (const part of facts.split(" · ")) {
    const m = /^after (\S+)$/.exec(part.trim());
    if (m) return m[1] ?? null;
  }
  return null;
}

// The age of the last step, short: "now", "40m", "5h", "3d".
export function whenText(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (!(min >= 1)) return "now";
  if (min < 60) return `${min}m`;
  if (min < 24 * 60) return `${Math.floor(min / 60)}h`;
  return `${Math.floor(min / (24 * 60))}d`;
}
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// The day of a done task: "today" or the weekday (the fold holds one week).
export function dayText(at: number, now: number): string {
  const a = new Date(at), b = new Date(now);
  if (a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()) return "today";
  return WEEKDAYS[a.getDay()] ?? "";
}
export const rowWhen = (row: WorkRow, now: number): string =>
  row.stage === "done" ? (row.doneAt !== undefined ? dayText(row.doneAt, now) : "") : whenText(row.stepAt, now);

export const ord = (n: number): string =>
  n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th");
export const workersText = (n: number): string => (n === 1 ? "1 worker" : `${n} workers`);
const days = (n: number): string => `${n} ${n === 1 ? "day" : "days"}`;

// Why a task is in its stage: one or two short sentences for the task pane.
export function whyText(t: Task, place: number, now: number): string {
  const r = t.row;
  if (r.dropped) return "This task was dropped. The lead does not work on it.";
  if (r.stage === "done") {
    const day = r.doneAt !== undefined ? dayText(r.doneAt, now) : "";
    const on = day === "today" ? " today" : day ? ` on ${day}` : "";
    return prOf(r) ? `The pull request is merged. Done${on}.` : `Done${on}.`;
  }
  if (r.stage === "you") return "A ticket waits for your answer.";
  const held = r.held ? " It waits now: the server is at its limit." : "";
  const late = r.lateDays >= 1 ? ` No step for ${days(r.lateDays)}.` : "";
  if (r.stage === "review") return r.held ? `A pull request is open.${held}` : `A pull request is open. Nothing waits for you yet.${late}`;
  if (r.stage === "build") return `${r.openWorkers <= 1 ? "A worker runs" : `${r.openWorkers} workers run`} on it.${held || late}`;
  return `${ord(place)} in the line of ${t.area}. No worker runs on it yet.`;
}

// "Move up": the ids of the lead's line with the task one place up. null: it is the first, or not in the line.
export function upIds(line: Task[], id: string): string[] | null {
  const i = line.findIndex((t) => t.row.id === id);
  if (i < 1) return null;
  const ids = line.map((t) => t.row.id);
  [ids[i - 1], ids[i]] = [ids[i] as string, ids[i - 1] as string];
  return ids;
}

// The rules of a goal name, as the server has them (server/chief/work/goals.ts): one line of 1 to 60
// characters, no name two times (the case does not count), 30 goals at most.
export const GOAL_NAME_MAX = 60;
export const GOALS_MAX = 30;
export const TITLE_MAX = 120;
export const NOTE_MAX = 160;
// The rules of a kind name, as the server has them (server/chief/work/kinds.ts): one line of 1 to 20
// characters, not the form of a kind id, no name of a kind two times (the case does not count), 24
// added kinds at most.
export const KIND_NAME_MAX = 20;
export const KINDS_MAX = 24;
export function kindNameError(name: string, kinds: readonly OwnKind[]): string | null {
  // As the server: the marks that do not show are dropped, a space run is one space.
  const n = name.replace(/[\u00ad\u061c\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "").replace(/\s+/g, " ").trim();
  if (!n) return "Write the kind first.";
  if (n.length > KIND_NAME_MAX) return `A kind name has ${KIND_NAME_MAX} characters at most.`;
  if (/^k[1-9][0-9]{0,8}$/i.test(n)) return "A kind name cannot be a kind id (k1, k2, ...).";
  const low = n.toLowerCase();
  if (WORK_KINDS.some((k) => k === low || KIND_NAME[k].toLowerCase() === low) || kinds.some((k) => k.name.trim().toLowerCase() === low)) {
    return "There is a kind with this name.";
  }
  if (kinds.length >= KINDS_MAX) return `There are ${KINDS_MAX} added kinds. Remove one first.`;
  return null;
}

export function goalNameError(name: string, goals: Goal[], self?: string): string | null {
  const n = name.trim();
  if (!n) return "Write the goal first.";
  if (n.length > GOAL_NAME_MAX) return `A goal name has ${GOAL_NAME_MAX} characters at most.`;
  if (goals.some((g) => g.id !== self && g.name.trim().toLowerCase() === n.toLowerCase())) return "You have a goal with this name.";
  if (self === undefined && goals.length >= GOALS_MAX) return `You have ${GOALS_MAX} goals. Remove one first.`;
  return null;
}

// ---------------------------------------------------------------------------------- the server

async function bodyOf(res: Response): Promise<{ error?: string; userAuth?: string } | null> {
  try { return (await res.json()) as { error?: string; userAuth?: string }; } catch { return null; }
}

// Any failure that is no refusal rejects with the status; the caller keeps its last view.
export async function fetchAllWork(deps?: FetchDeps): Promise<AllWork> {
  const res = await chiefFetch("/api/work", undefined, deps);
  if (!res.ok) {
    const refusal = refusalSentence(res.status, await bodyOf(res), "The work list");
    if (refusal) throw new WorkRefused(refusal);
    throw new Error(`work: ${res.status}`);
  }
  const b = (await res.json()) as Partial<AllWork>;
  return {
    areas: (Array.isArray(b.areas) ? b.areas : []).map((v) => ({ ...v, goalDone: v.goalDone ?? {} })),
    goals: Array.isArray(b.goals) ? b.goals : [],
    kinds: Array.isArray(b.kinds) ? b.kinds : [],
    ...(Array.isArray(b.leads) ? { leads: b.leads.filter((a): a is string => typeof a === "string") } : {}),
  };
}

// The words of the server as one sentence: a capital letter first, a period last.
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return "";
  return t.charAt(0).toUpperCase() + t.slice(1) + (/[.!?]$/.test(t) ? "" : ".");
}

// The page updates on the event that the write emits: no body is read on success. `plain`: a refused
// goal name comes back as a plain sentence of the server, and the page shows it.
async function write(path: string, body: unknown, deps?: FetchDeps, plain = false): Promise<WriteResult> {
  let res: Response;
  try {
    const init: RequestInit = body === undefined ? { method: "POST" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    res = await chiefFetch(path, init, deps);
  } catch {
    return { ok: false, text: NOT_SAVED };
  }
  if (res.ok) return { ok: true };
  const b = await bodyOf(res);
  const refusal = refusalSentence(res.status, b, "Changing the work list");
  if (refusal) return { ok: false, text: refusal };
  const said = plain && (res.status === 400 || res.status === 409) && typeof b?.error === "string" && b.error.includes(" ") ? sentence(b.error) : null;
  return { ok: false, text: said ?? NOT_SAVED };
}

const areaPath = (a: string): string => `/api/work/${encodeURIComponent(a)}`;
const itemPath = (a: string, id: string): string => `${areaPath(a)}/items/${encodeURIComponent(id)}`;
const goalPath = (id?: string, more = ""): string => `/api/work-goals${id ? `/${encodeURIComponent(id)}` : ""}${more}`;
const kindPath = (id?: string, more = ""): string => `/api/work-kinds${id ? `/${encodeURIComponent(id)}` : ""}${more}`;

// A new task: an order to its lead. An empty note, no kind and no goal are left out.
export type NewTask = { title: string; note?: string; kind?: KindRef | null; goal?: string | null };
export function addTask(area: string, t: NewTask, deps?: FetchDeps): Promise<WriteResult> {
  const note = t.note?.trim();
  return write(`${areaPath(area)}/items`, { title: t.title.trim(), ...(note ? { note } : {}), ...(t.kind ? { kind: t.kind } : {}), ...(t.goal ? { goal: t.goal } : {}) }, deps);
}
// The labels of a task: null clears one.
export const labelTask = (area: string, id: string, labels: { kind?: KindRef | null; goal?: string | null }, deps?: FetchDeps) =>
  write(itemPath(area, id), labels, deps);
export const dropTask = (area: string, id: string, deps?: FetchDeps) => write(`${itemPath(area, id)}/drop`, undefined, deps);
export const backTask = (area: string, id: string, deps?: FetchDeps) => write(`${itemPath(area, id)}/back`, undefined, deps);
export const topTask = (area: string, id: string, deps?: FetchDeps) => write(`${itemPath(area, id)}/top`, undefined, deps);
export const orderTasks = (area: string, ids: string[], deps?: FetchDeps) => write(`${areaPath(area)}/order`, { ids }, deps);
export const addGoal = (name: string, deps?: FetchDeps) => write(goalPath(), { name: name.trim() }, deps, true);
export const renameGoal = (id: string, name: string, deps?: FetchDeps) => write(goalPath(id), { name: name.trim() }, deps, true);
export const removeGoal = (id: string, deps?: FetchDeps) => write(goalPath(id, "/remove"), undefined, deps);
export const addKind = (name: string, deps?: FetchDeps) => write(kindPath(), { name: name.trim() }, deps, true);
export const removeKind = (id: string, deps?: FetchDeps) => write(kindPath(id, "/remove"), undefined, deps);
