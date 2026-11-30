// src/lib/usePages.ts — the pinned pages for the whole page: one shared read of GET /api/pages,
// each PAGES_POLL_MS while the tab is visible, and at once when the tab comes back. The sidebar
// group, the open page and the widget menus all read the same list. The last list stays for the
// next mount (no empty group on a way back).
//
// on: the console has pages (a paired device, the chief on). False until the first answer.
// known: the first answer is in (a #page= link waits for it).
// "No chief" (PagesOff) stays for the life of the server process, so that answer ends the poll.
"use client";
import { useEffect, useSyncExternalStore } from "react";
import { listOtherPages, listPages, moveTo, PagesOff, patchPage, type OtherPage, type PageView } from "./pages";

export const PAGES_POLL_MS = 5_000;

// others: the widgets that are not pinned (GET /api/pages/all), read after the list on each tick.
export type PagesState = { on: boolean; known: boolean; list: PageView[]; others: OtherPage[] };
export type Pages = PagesState & { reload: () => Promise<void> };

const NONE: PageView[] = [];
const NO_OTHERS: OtherPage[] = [];
const START: PagesState = { on: false, known: false, list: NONE, others: NO_OTHERS };
let state: PagesState = START;
const subs = new Set<() => void>();
const set = (next: PagesState) => {
  if (next.on === state.on && next.known === state.known && next.list === state.list && next.others === state.others) return;
  state = next;
  for (const f of subs) f();
};
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
const snapshot = () => state;
const serverSnapshot = () => START;

// The newest read wins: an older answer that comes late is dropped. While a move is in flight
// (movePage), every answer is dropped: it can carry the order from before the move.
let seq = 0;
let moving = 0;
type Read = () => Promise<PageView[]>;
type ReadOthers = () => Promise<OtherPage[]>;
let off = false;
export async function reloadPages(read: Read = listPages): Promise<void> {
  const n = ++seq;
  try {
    const list = await read();
    if (n !== seq || moving > 0) return;
    // The same list keeps its identity: no new render on each tick.
    set({ ...state, on: true, known: true, list: JSON.stringify(list) === JSON.stringify(state.list) ? state.list : list });
  } catch (e) {
    if (n !== seq) return;
    if (e instanceof PagesOff) {
      set({ on: false, known: true, list: NONE, others: NO_OTHERS });
      off = true;
      stopPoll();
    }
    // Any other failure (the network, a refusal): the last list stays, and the next tick tries again.
  }
}

// The other widgets: the newest read wins; a failure keeps the last list.
let othersSeq = 0;
export async function reloadOthers(read: ReadOthers = listOtherPages): Promise<void> {
  if (off) return;
  const n = ++othersSeq;
  try {
    const others = await read();
    if (n !== othersSeq || off) return;
    if (JSON.stringify(others) !== JSON.stringify(state.others)) set({ ...state, others });
  } catch {
    // The last list stays, and the next tick tries again.
  }
}

// The pinned list first, then the others: a widget that was just pinned shows in the pinned list
// before it leaves the other list (src/lib/pages othersOf), never in neither.
const readBoth = async (read: Read, readOthers: ReadOthers): Promise<void> => {
  await reloadPages(read);
  await reloadOthers(readOthers);
};

// Stable, and never passes an argument on (safe as a click handler).
const reload = (): Promise<void> => readBoth(listPages, listOtherPages);

// A drag in the sidebar: the new order shows at once, then the server keeps it (PATCH order = the
// target index). The read after the PATCH gives the server's order, also when the PATCH failed or
// went past MOVE_TIMEOUT_MS, and it is newer than any read that started during the move.
export const MOVE_TIMEOUT_MS = 10_000;
type Patch = (id: string, p: { order: number }, signal: AbortSignal) => Promise<unknown>;
const patchUntil: Patch = (id, p, signal) => patchPage(id, p, { signal });
export async function movePage(id: string, index: number, patch: Patch = patchUntil, read: Read = listPages): Promise<void> {
  const list = moveTo(state.list, id, index);
  if (list === state.list) return;
  moving += 1;
  set({ ...state, list });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), MOVE_TIMEOUT_MS);
  try {
    await patch(id, { order: list.findIndex((p) => p.id === id) }, stop.signal);
  } catch {
    // The read below puts back the server's order.
  } finally {
    clearTimeout(timer);
    moving -= 1;
  }
  await reloadPages(read);
}

export function pagesState(): PagesState { return state; }
export function pagesPolling(): boolean { return tick !== null; }
// Tests only: back to the state of a new page.
export function resetPages(): void { seq += 1; othersSeq += 1; moving = 0; state = START; off = false; users = 0; stopPoll(); }

let users = 0;
let tick: ReturnType<typeof setInterval> | null = null;
let pollRead: Read = listPages;
let pollOthers: ReadOthers = listOtherPages;
const readIfShown = () => { if (document.visibilityState === "visible") void readBoth(pollRead, pollOthers); };
function startPoll(): void {
  if (off || tick) return;
  document.addEventListener("visibilitychange", readIfShown);
  tick = setInterval(readIfShown, PAGES_POLL_MS);
}
function stopPoll(): void {
  if (!tick) return;
  document.removeEventListener("visibilitychange", readIfShown);
  clearInterval(tick);
  tick = null;
}

// One holder more; the first one reads and starts the poll (not after "no chief"). Returns the release.
export function holdPages(read: Read = listPages, readOthers: ReadOthers = listOtherPages): () => void {
  if (users++ === 0 && !off) {
    pollRead = read;
    pollOthers = readOthers;
    startPoll();
    void readBoth(read, readOthers);
  }
  return () => { if (--users === 0) stopPoll(); };
}

export function usePages(): Pages {
  const st = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  useEffect(() => holdPages(), []);
  return { ...st, reload };
}
