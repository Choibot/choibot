// server/chief/work/ops.ts — pure changes of a work file. Each returns the new file (and the item)
// or { error } (the text of a 400).
import { isAgentId } from "../../ids.js";
import { oneLine } from "../../text.js";
import { ITEM_ID_RE } from "../queue/store.js";
import { WORK_KINDS, type KindRef, type WorkFile, type WorkItem, type WorkKind, type WorkOrigin } from "./types.js";

export type Res = { file: WorkFile; item?: WorkItem } | { error: string };

export const TITLE_MAX = 120;
export const NOTE_MAX = 160;
export const LINE_MAX = 160;
export const MAX_ITEMS = 300;
export const DONE_KEEP_MS = 60 * 86_400_000;
export const DISMISSED_KEEP_MS = 30 * 86_400_000;
export const ITEM_RE = /^w[1-9][0-9]{0,5}$/;
export const GOAL_ID_RE = /^g[1-9][0-9]{0,8}$/;
export const KIND_ID_RE = /^k[1-9][0-9]{0,8}$/;
const PR_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export const REF_ERR = "ref must be a ticket id, an agent id or a pull request address";
export const KIND_ERR = `kind must be one of: ${WORK_KINDS.join(", ")}`;
// The form only: the caller checks the goal against the goals of the user (goals.ts goalRefusal).
export const GOAL_FORM_ERR = "goal must be a goal id (g1, g2, ...)";
const TITLE_ERR = "title must be 1 to 120 characters";
const NOTE_ERR = "note must be 0 to 160 characters";
const LINE_ERR = "line must be 1 to 160 characters";

export function emptyFile(now: number): WorkFile {
  return { v: 1, since: now, nextId: 1, items: [], sorted: {}, marked: {}, seenMerged: [] };
}

const noItem = (id: string): { error: string } => ({ error: `no item ${id}` });
const find = (f: WorkFile, id: string): WorkItem | undefined => f.items.find((i) => i.id === id);
const isOpen = (i: WorkItem): boolean => !i.done && !i.dropped;

function title(s: unknown): string | { error: string } {
  const t = typeof s === "string" ? oneLine(s) : "";
  return t.length >= 1 && t.length <= TITLE_MAX ? t : { error: TITLE_ERR };
}
function note(s: unknown): string | undefined | { error: string } {
  if (typeof s !== "string") return { error: NOTE_ERR };
  const t = oneLine(s);
  return t.length <= NOTE_MAX ? (t || undefined) : { error: NOTE_ERR };
}
function lineText(s: string): string | { error: string } {
  const t = oneLine(s);
  return t.length >= 1 && t.length <= LINE_MAX ? t : { error: LINE_ERR };
}
const bad = (v: unknown): v is { error: string } => typeof v === "object" && v !== null && "error" in v;
export const isKind = (v: unknown): v is WorkKind => typeof v === "string" && (WORK_KINDS as readonly string[]).includes(v);
// The form only: a built-in kind or an own kind id. The caller checks an own id against the list (kinds.ts).
export const isKindRef = (v: unknown): v is KindRef => isKind(v) || (typeof v === "string" && KIND_ID_RE.test(v));
const isGoalId = (v: unknown): v is string => typeof v === "string" && GOAL_ID_RE.test(v);

function replace(f: WorkFile, item: WorkItem): WorkFile {
  return { ...f, items: f.items.map((i) => (i.id === item.id ? item : i)) };
}

export function addItem(f: WorkFile, i: { title: string; note?: string; origin: WorkOrigin; from?: string; decidedAt?: number; after?: string; kind?: string; goal?: string; now: number }): Res {
  const t = title(i.title);
  if (bad(t)) return t;
  if (i.kind !== undefined && !isKindRef(i.kind)) return { error: KIND_ERR };
  if (i.goal !== undefined && !isGoalId(i.goal)) return { error: GOAL_FORM_ERR };
  let n: string | undefined;
  if (i.note !== undefined) {
    const r = note(i.note);
    if (bad(r)) return r;
    n = r;
  }
  if (f.items.filter(isOpen).length >= MAX_ITEMS) return { error: `the list is full (${MAX_ITEMS} items)` };
  if (i.after !== undefined && !find(f, i.after)) return noItem(i.after);
  if (i.from !== undefined && !ITEM_ID_RE.test(i.from)) return { error: "from must be a ticket id" };
  const id = `w${f.nextId}`;
  const order = f.items.reduce((m, x) => Math.max(m, x.order), 0) + 1;
  const item: WorkItem = {
    id, title: t, ...(n ? { note: n } : {}), origin: i.origin, ...(i.from ? { from: i.from } : {}),
    ...(i.kind !== undefined ? { kind: i.kind as KindRef } : {}), ...(i.goal !== undefined ? { goal: i.goal } : {}),
    madeAt: i.now, ...(i.decidedAt !== undefined ? { decidedAt: i.decidedAt } : {}), stepAt: i.now,
    ...(i.after ? { after: i.after } : {}), order, links: { tickets: [], agents: [], prs: [] },
  };
  const sorted = i.from ? { ...f.sorted, [i.from]: { item: id } } : f.sorted;
  return { file: { ...f, nextId: f.nextId + 1, items: [...f.items, item], sorted }, item };
}

export const USER_TITLE_ERR = "the user wrote this title: write a note instead";
export const USER_DROPPED_ERR = "the user dropped this item: only the user can bring it back";

// kind and goal: null clears. A change of the labels alone is no step: stepAt stays, so a late item
// does not leave the late line when it gets a label. Any other change (or none: a touch) is a step.
export function setItem(f: WorkFile, id: string, p: { title?: string; note?: string | null; after?: string | null; open?: true; kind?: string | null; goal?: string | null; by: "lead" | "user"; now: number }): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  // The user's words stay the user's: a lead does not change the title of an item the user added,
  // and does not bring back an item the user dropped.
  if (p.by === "lead" && p.open && cur.dropped?.by === "user") return { error: USER_DROPPED_ERR };
  const labelsOnly = (p.kind !== undefined || p.goal !== undefined)
    && p.title === undefined && p.note === undefined && p.after === undefined && !p.open;
  const next: WorkItem = { ...cur, stepAt: labelsOnly ? cur.stepAt : p.now };
  if (p.kind !== undefined) {
    if (p.kind === null) delete next.kind;
    else if (!isKindRef(p.kind)) return { error: KIND_ERR };
    else next.kind = p.kind;
  }
  if (p.goal !== undefined) {
    if (p.goal === null) delete next.goal;
    else if (!isGoalId(p.goal)) return { error: GOAL_FORM_ERR };
    else next.goal = p.goal;
  }
  if (p.title !== undefined) {
    const t = title(p.title);
    if (bad(t)) return t;
    if (p.by === "lead" && cur.origin === "user" && t !== cur.title) return { error: USER_TITLE_ERR };
    next.title = t;
  }
  if (p.note !== undefined) {
    if (p.note === null) delete next.note;
    else {
      const r = note(p.note);
      if (bad(r)) return r;
      if (r) next.note = r; else delete next.note;
    }
  }
  if (p.after !== undefined) {
    if (p.after === null) delete next.after;
    else {
      if (p.after === id) return { error: "an item cannot wait for itself" };
      if (!find(f, p.after)) return noItem(p.after);
      next.after = p.after;
    }
  }
  if (p.open) { delete next.done; delete next.dropped; }
  return { file: replace(f, next), item: next };
}

export function linkRef(f: WorkFile, id: string, ref: string, now: number): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  const links = { tickets: [...cur.links.tickets], agents: [...cur.links.agents], prs: [...cur.links.prs] };
  const add = (a: string[]): void => { if (!a.includes(ref)) a.push(ref); };
  if (ITEM_ID_RE.test(ref)) add(links.tickets);
  else if (PR_RE.test(ref)) add(links.prs);
  else if (isAgentId(ref)) add(links.agents);
  else return { error: REF_ERR };
  const next = { ...cur, links, stepAt: now };
  return { file: replace(f, next), item: next };
}

// A step with no other change: the console saw the item move (a ticket or a worker of it).
export function touchItem(f: WorkFile, id: string, now: number): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  const next: WorkItem = { ...cur, stepAt: now };
  return { file: replace(f, next), item: next };
}

export function doneItem(f: WorkFile, id: string, o: { line?: string; by: "lead" | "user" | "console"; now: number }): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  let line = "";
  if (o.line !== undefined && o.line !== "") {
    const l = lineText(o.line);
    if (bad(l)) return l;
    line = l;
  }
  const next: WorkItem = { ...cur, done: { at: o.now, line, by: o.by }, stepAt: o.now };
  delete next.dropped;
  return { file: replace(f, next), item: next };
}

export function dropItem(f: WorkFile, id: string, o: { line?: string; by: "lead" | "user"; now: number }): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  let line: string | undefined;
  if (o.line !== undefined && o.line !== "") {
    const l = lineText(o.line);
    if (bad(l)) return l;
    line = l;
  } else if (o.by === "lead") return { error: "a drop needs a line" };
  const next: WorkItem = { ...cur, dropped: { at: o.now, ...(line ? { line } : {}), by: o.by }, stepAt: o.now };
  delete next.done;
  return { file: replace(f, next), item: next };
}

export function backItem(f: WorkFile, id: string, now: number): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  const next: WorkItem = { ...cur, stepAt: now };
  delete next.done;
  delete next.dropped;
  return { file: replace(f, next), item: next };
}

// ids = the new order of some items. They take the order values they hold now, in the new sequence.
export function orderIds(f: WorkFile, ids: string[]): Res {
  if (new Set(ids).size !== ids.length) return { error: "ids must not repeat" };
  const items = ids.map((id) => find(f, id));
  const missing = ids.find((_, k) => !items[k]);
  if (missing !== undefined) return noItem(missing);
  const slots = (items as WorkItem[]).map((i) => i.order).sort((a, b) => a - b);
  const byId = new Map(ids.map((id, k) => [id, slots[k]!]));
  return { file: { ...f, items: f.items.map((i) => (byId.has(i.id) ? { ...i, order: byId.get(i.id)! } : i)) } };
}

export function moveToTop(f: WorkFile, id: string): Res {
  const cur = find(f, id);
  if (!cur) return noItem(id);
  const top = f.items.reduce((m, x) => Math.min(m, x.order), cur.order) - 1;
  const next = { ...cur, order: top };
  return { file: replace(f, next), item: next };
}

export function dismissTicket(f: WorkFile, ticket: string, line: string, now: number): Res {
  if (!ITEM_ID_RE.test(ticket)) return { error: "ticket must be a ticket id" };
  const l = lineText(line);
  if (bad(l)) return l;
  const cur = f.sorted[ticket];
  if (cur && "item" in cur) return { error: `ticket ${ticket} is in item ${cur.item}` };
  return { file: { ...f, sorted: { ...f.sorted, [ticket]: { dismissed: { line: l, at: now } } } } };
}

// A done (not dropped) item with a goal that goes here is counted in f.goalDone first: the count
// of a goal (view.ts goalDone) never goes back, and the file keeps its limits.
export function prune(f: WorkFile, now: number): WorkFile {
  const endAt = (i: WorkItem): number | undefined => i.done?.at ?? i.dropped?.at;
  let items = f.items.filter((i) => { const e = endAt(i); return e === undefined || now - e <= DONE_KEEP_MS; });
  if (items.length > MAX_ITEMS) {
    const drop = new Set(
      items.filter((i) => endAt(i) !== undefined).sort((a, b) => endAt(a)! - endAt(b)!)
        .slice(0, items.length - MAX_ITEMS).map((i) => i.id),
    );
    items = items.filter((i) => !drop.has(i.id));
  }
  let goalDone = f.goalDone;
  if (items.length < f.items.length) {
    const stay = new Set(items.map((i) => i.id));
    for (const i of f.items) {
      if (stay.has(i.id) || !i.done || i.dropped || i.goal === undefined) continue;
      goalDone = { ...goalDone, [i.goal]: (goalDone?.[i.goal] ?? 0) + 1 };
    }
  }
  const sorted: WorkFile["sorted"] = {};
  for (const [k, v] of Object.entries(f.sorted)) {
    if ("dismissed" in v && now - v.dismissed.at > DISMISSED_KEEP_MS) continue;
    sorted[k] = v;
  }
  const marked: WorkFile["marked"] = {};
  // An item's mark goes with the item; a ticket's mark (the late line of "To sort") stays 30 days.
  for (const [k, v] of Object.entries(f.marked)) {
    if (ITEM_RE.test(k) ? items.some((i) => i.id === k) : now - v <= DISMISSED_KEEP_MS) marked[k] = v;
  }
  return { ...f, items, sorted, marked, ...(goalDone ? { goalDone } : {}) };
}

// A removed goal leaves the file: its items have no goal then, and its count of old done items
// goes. null: the file has nothing of this goal.
export function clearGoal(f: WorkFile, goal: string): WorkFile | null {
  const counted = f.goalDone !== undefined && goal in f.goalDone;
  if (!counted && !f.items.some((i) => i.goal === goal)) return null;
  const items = f.items.map((i) => { if (i.goal !== goal) return i; const next = { ...i }; delete next.goal; return next; });
  const out: WorkFile = { ...f, items };
  if (counted) {
    const { [goal]: _gone, ...rest } = f.goalDone!;
    if (Object.keys(rest).length) out.goalDone = rest; else delete out.goalDone;
  }
  return out;
}

// A removed own kind leaves the file: its items have no kind then; nothing else of them changes.
// null: no item has this kind.
export function clearKind(f: WorkFile, kind: string): WorkFile | null {
  if (!f.items.some((i) => i.kind === kind)) return null;
  return { ...f, items: f.items.map((i) => { if (i.kind !== kind) return i; const next = { ...i }; delete next.kind; return next; }) };
}
