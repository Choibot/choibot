// src/lib/work.ts — the Work tab of a lead: GET /api/work/:area (the paired user or the master) and
// its writes (the paired user only), plus pure helpers. Titles, lines and labels are written by
// agents: callers render them as plain text.
import { chiefFetch, refusalSentence } from "./chief";
import type { Remembered } from "./viewCache";
import type { WorkView } from "../../server/chief/work/types";

type FetchDeps = Parameters<typeof chiefFetch>[2];

// A refused read (pair needed, console not set up): the message is the sentence to show.
export class WorkRefused extends Error {}

const area = (a: string): string => `/api/work/${encodeURIComponent(a)}`;

async function bodyOf(res: Response): Promise<{ error?: string; userAuth?: string } | null> {
  try { return (await res.json()) as { error?: string; userAuth?: string }; } catch { return null; }
}

// Any other failure rejects with the status; the caller keeps its last view. The page asks for the
// nest (nest=1); the server sends it to the paired user only (server/chief/work/api.ts wantsNest).
export async function fetchWork(a: string, deps?: FetchDeps): Promise<WorkView> {
  const res = await chiefFetch(`${area(a)}?nest=1`, undefined, deps);
  if (!res.ok) {
    const refusal = refusalSentence(res.status, await bodyOf(res), "The work list");
    if (refusal) throw new WorkRefused(refusal);
    throw new Error(`work: ${res.status}`);
  }
  return (await res.json()) as WorkView;
}

export type WriteResult = { ok: true } | { ok: false; text: string };
export const NOT_SAVED = "Not saved — try again";

// The list updates on the `work` event the write emits: no body is read on success.
async function write(path: string, body: unknown, deps?: FetchDeps): Promise<WriteResult> {
  let res: Response;
  try {
    const init: RequestInit = body === undefined ? { method: "POST" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    res = await chiefFetch(path, init, deps);
  } catch {
    return { ok: false, text: NOT_SAVED };
  }
  if (res.ok) return { ok: true };
  const refusal = refusalSentence(res.status, await bodyOf(res), "Changing the work list");
  return { ok: false, text: refusal ?? NOT_SAVED };
}

const item = (a: string, id: string): string => `${area(a)}/items/${encodeURIComponent(id)}`;

export const addWork = (a: string, title: string, deps?: FetchDeps) => write(`${area(a)}/items`, { title }, deps);
export const renameWork = (a: string, id: string, title: string, deps?: FetchDeps) => write(item(a, id), { title }, deps);
export const topWork = (a: string, id: string, deps?: FetchDeps) => write(`${item(a, id)}/top`, undefined, deps);
export const orderWork = (a: string, ids: string[], deps?: FetchDeps) => write(`${area(a)}/order`, { ids }, deps);
export const dropWork = (a: string, id: string, deps?: FetchDeps) => write(`${item(a, id)}/drop`, undefined, deps);
export const backWork = (a: string, id: string, deps?: FetchDeps) => write(`${item(a, id)}/back`, undefined, deps);
export const makeItem = (a: string, ticket: string, title: string, deps?: FetchDeps) => write(`${area(a)}/sorted/${encodeURIComponent(ticket)}/item`, { title }, deps);

// Move `from` to the place of `to`; the same order for an unknown id or the same id.
export function moveId(ids: string[], from: string, to: string): string[] {
  const a = ids.indexOf(from), b = ids.indexOf(to);
  if (a < 0 || b < 0 || a === b) return ids;
  const out = ids.filter((x) => x !== from);
  out.splice(b, 0, from);
  return out;
}

const days = (n: number): string => `${n} ${n === 1 ? "day" : "days"}`;
export const lateWord = (n: number): string => (n >= 1 ? `no step for ${days(n)}` : "");
export const sortWord = (n: number): string => (n >= 1 ? `not sorted for ${days(n)}` : "");

// The order a group shows: the pending (dragged) order while there is one, else the view's. Ids the
// view no longer has drop out; new view ids go last.
export function shownIds(pending: string[] | null, viewIds: string[]): string[] {
  if (!pending) return viewIds;
  const has = new Set(viewIds);
  const kept = pending.filter((id) => has.has(id));
  const known = new Set(kept);
  return [...kept, ...viewIds.filter((id) => !known.has(id))];
}

// The view caught up with the pending order (or its ids changed: the pending order is void).
export function settledOrder(pending: string[], viewIds: string[]): boolean {
  if (pending.length !== viewIds.length || !viewIds.every((id) => pending.includes(id))) return true;
  return pending.every((id, i) => id === viewIds[i]);
}

// What a pane shows of the list of `area`. `remembered`: the list is the one of an earlier pane, and
// this pane has no answer of its own yet.
export type WorkState = { area: string | null; view: WorkView | null; refusal: string | null; remembered: boolean };

// The first frame: the last list that this page read of the area, else nothing.
export function firstWork(store: Remembered<WorkView>, area: string | null): WorkState {
  const view = (area !== null && store.get(area)) || null;
  return { area, view, refusal: null, remembered: view !== null };
}

// A refused read: its sentence shows, but a list that this pane read itself stays.
export function refusedWork(s: WorkState, area: string, refusal: string): WorkState {
  return s.area === area && s.view && !s.remembered ? s : { area, view: null, refusal, remembered: false };
}

// The reads of one view: a reply sets the view unless a newer reply set it before. A newer read that
// does not answer (all sockets of the page are taken, or the reply is lost) does not block an older one.
export function readGate(): { start: () => number; take: (n: number) => boolean; fresh: (n: number) => boolean } {
  let started = 0;
  let taken = 0;
  return {
    start: () => ++started,
    take: (n) => { if (n <= taken) return false; taken = n; return true; },
    fresh: (n) => n > taken,
  };
}
