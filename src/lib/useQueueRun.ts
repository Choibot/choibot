// src/lib/useQueueRun.ts — the one commit path for a queue item, shared by the Queue view and the
// ticket cards in an agent's thread: an optimistic update of the page's queue state, one POST, then
// confirmed or failed (a 409 carries the current item; the reducer rolls back). No second path.
"use client";
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { sortOpen } from "../../server/chief/queue/priority";
import { answer, type QueueResult } from "./queue";
import type { PersonValue } from "./queueActions";
import { postSecret, type SecretSave } from "./secretAsk";
import { bindPrAutoCheck, prAutoCheck, type CheckSource } from "./prAutoCheck";
import type { UseQueue } from "./useQueue";
import { reloadPages } from "./usePages";

export type QueueRun = {
  // One POST for one item. Resolves true when the server took it.
  run(item: QueueItem, next: QueueItem, call: () => Promise<QueueResult>): Promise<boolean>;
  // The user's answer from this tab (`runAnswer` in lib/queueActions calls it).
  respond(item: QueueItem, value: string, text?: string, images?: string[]): Promise<boolean>;
  // `approve` on a pr item (overview decision 60; the `checkPr` plan of lib/queueActions: the
  // "I merged it" button and the `a` key). It is not an answer: the server reads the PR's state
  // now. Merged: the item closes, as it does on its own. Not merged, or not readable: the
  // server's reason becomes the item's error line, so the press never fails in silence. No
  // optimistic change (the usual result is a refusal); one check per item at a time. Resolves
  // true when the item closed.
  // `quiet` (decision 64): a check that nobody pressed (lib/prAutoCheck). A refusal shows
  // nothing. A close is not applied here: it arrives as a server change (the stream; the refetch
  // covers a stream that is down), so the Queue view pauses its keys as for every change the
  // user did not make.
  checkPr(item: QueueItem, o?: { quiet?: boolean }): Promise<boolean>;
  // The person's Pin or No on a pin ticket (lib/queueDetail isPin), and Keep, Replace or No on a
  // site ticket (isSite). Not optimistic: the server can refuse a Pin (a full list, the agent or the
  // widget gone) or a Keep (the copy gone, the site to replace gone) and the ticket then stays open.
  // One answer per ticket at a time. A refusal shows at the ticket's buttons (usePinAnswer), not as
  // the queue's error line. After a Pin the pages list reloads. Resolves true when the server took it.
  pin(item: QueueItem, value: PersonValue): Promise<boolean>;
  // Save secret (or Replace secret) on a secret ticket (lib/queueDetail isSecret): the value goes in
  // the body of one POST and stays nowhere here. Not optimistic, as `pin`: the same busy state and
  // refusal text at the buttons (usePinAnswer). A refusal keeps the ticket open.
  secret(item: QueueItem, value: string, replace: boolean): Promise<SecretSave>;
};

// The pr tickets with a check in flight that the user started: their button says so.
const pressed = new Set<string>();
const inFlight = new Map<string, { quiet: boolean; done: Promise<boolean> }>();
const watchers = new Set<() => void>();
const setPressed = (id: string, on: boolean): void => {
  if (on) pressed.add(id); else pressed.delete(id);
  for (const f of watchers) f();
};
const watch = (f: () => void) => { watchers.add(f); return () => { watchers.delete(f); }; };
// True while a check that the user started runs for this ticket.
export function usePrChecking(id: string): boolean {
  return useSyncExternalStore(watch, () => pressed.has(id), () => false);
}

// The pin tickets with an answer in flight, and the text of the last refusal of each.
const pinBusy = new Set<string>();
const pinErrors = new Map<string, string>();
const setPin = (id: string, busy: boolean, error: string | null): void => {
  if (busy) pinBusy.add(id); else pinBusy.delete(id);
  if (error === null) pinErrors.delete(id); else pinErrors.set(id, error);
  for (const f of watchers) f();
};
export type PinAnswerState = { busy: boolean; error: string | null };
export function pinAnswerState(id: string): PinAnswerState {
  return { busy: pinBusy.has(id), error: pinErrors.get(id) ?? null };
}
// The buttons of a pin ticket: busy while its answer runs, and the text of a refusal.
export function usePinAnswer(id: string): PinAnswerState {
  const busy = useSyncExternalStore(watch, () => pinBusy.has(id), () => false);
  const error = useSyncExternalStore(watch, () => pinErrors.get(id) ?? null, () => null);
  return { busy, error };
}

type Live = { current: Pick<UseQueue, "dispatch" | "now" | "refresh"> };
// `reload`: the pages list after a Pin (default: lib/usePages reloadPages, the same read as usePages().reload).
type RunDeps = { answer: typeof answer; stamp(id: string): void; reload?: () => void; postSecret?: typeof postSecret };

// The path itself, with no React (the hook below keeps one per view).
export function makeQueueRun(live: Live, d: RunDeps = { answer, stamp: (id) => prAutoCheck.stamp(id) }): QueueRun {
  const reload = d.reload ?? (() => { void reloadPages(); });
  const settle = (id: string, r: QueueResult): boolean => {
    const { dispatch, now: clock } = live.current;
    if (r.ok) dispatch({ t: "confirmed", item: r.item, now: clock() });
    else dispatch({ t: "failed", id, ...(r.item ? { current: r.item } : {}), error: r.error ?? `HTTP ${r.status}`, now: clock() });
    return r.ok;
  };
  const run: QueueRun["run"] = async (item, next, call) => {
    const { dispatch, now: clock } = live.current;
    dispatch({ t: "optimistic", id: item.id, next, now: clock() });
    return settle(item.id, await call());
  };
  const respond: QueueRun["respond"] = (item, value, text, images) => {
    const a = { value, ...(text !== undefined ? { text } : {}), by: "user" as const, via: "tab" as const, at: live.current.now() };
    const body = { value, ...(text !== undefined ? { text } : {}), ...(images?.length ? { images } : {}) };
    return run(item, { ...item, status: "answered", answer: a }, () => d.answer(item.id, body));
  };
  const checkPr: QueueRun["checkPr"] = async (item, o) => {
    const quiet = o?.quiet === true;
    const id = item.id;
    const cur = inFlight.get(id);
    if (cur && (quiet || !cur.quiet || pressed.has(id))) return false;
    if (!quiet) { d.stamp(id); setPressed(id, true); }
    try {
      // A press while a quiet check runs: the press still gets its answer (the close, or the reason).
      if (cur && await cur.done) return true;
      const done = (async () => {
        const r = await d.answer(id, { value: "approve" });
        if (!quiet) return settle(id, r);
        if (r.ok) live.current.refresh();
        return r.ok;
      })();
      inFlight.set(id, { quiet, done });
      try {
        return await done;
      } finally {
        if (inFlight.get(id)?.done === done) inFlight.delete(id);
      }
    } finally {
      if (!quiet) setPressed(id, false);
    }
  };
  const pin: QueueRun["pin"] = async (item, value) => {
    const id = item.id;
    if (pinBusy.has(id)) return false;
    setPin(id, true, null);
    let r: QueueResult;
    try {
      r = await d.answer(id, { value });
    } catch (e) {
      r = { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
    }
    const { dispatch, now: clock } = live.current;
    if (r.ok) {
      dispatch({ t: "confirmed", item: r.item, now: clock() });
      setPin(id, false, null);
      if (value === "pin") reload();
      return true;
    }
    // A 409 carries the current item (answered elsewhere): the list takes it.
    if (r.item) dispatch({ t: "confirmed", item: r.item, now: clock() });
    setPin(id, false, r.error ?? `HTTP ${r.status}`);
    return false;
  };
  const save = d.postSecret ?? postSecret;
  const secret: QueueRun["secret"] = async (item, value, replace) => {
    const id = item.id;
    if (pinBusy.has(id)) return { ok: false, status: 0, error: "" };
    setPin(id, true, null);
    const r = await save(id, value, replace);
    const { dispatch, now: clock } = live.current;
    if (r.ok) {
      dispatch({ t: "confirmed", item: r.item, now: clock() });
      setPin(id, false, null);
      return r;
    }
    // A 409 with the item: answered elsewhere. The list takes it.
    if (r.item) dispatch({ t: "confirmed", item: r.item, now: clock() });
    setPin(id, false, r.error);
    return r;
  };
  return { run, respond, checkPr, pin, secret };
}

// What lib/prAutoCheck asks of a view: its selected pr ticket, and a quiet check of a ticket.
// Only an Open pr row of a paired device counts (the rule of planAction).
export function prCheckSource(live: { current: UseQueue }, api: Pick<QueueRun, "checkPr">, selected?: () => string | null): CheckSource {
  const openPr = (id: string): QueueItem | undefined => {
    const c = live.current;
    if (c.view !== "on" || c.state.readOnly) return undefined;
    const i = c.state.items.find((x) => x.id === id);
    return i && i.kind === "pr" && sortOpen([i], c.now()).length === 1 ? i : undefined;
  };
  return {
    selected: () => { const id = selected?.() ?? null; return id !== null && openPr(id) ? id : null; },
    check: (id) => {
      const i = openPr(id);
      if (!i) return false;
      void api.checkPr(i, { quiet: true });
      return true;
    },
  };
}

// `selected`: the id of the ticket this view shows as selected (the Queue view), if it has one.
export function useQueueRun(q: UseQueue, selected?: () => string | null): QueueRun {
  const live = useRef(q);
  live.current = q;
  const sel = useRef(selected);
  sel.current = selected;
  const api = useRef<QueueRun | null>(null);
  if (!api.current) api.current = makeQueueRun(live);
  const run = api.current;
  // While this view is mounted, a return to the tab checks its pr tickets (lib/prAutoCheck).
  useEffect(() => {
    bindPrAutoCheck();
    return prAutoCheck.add(prCheckSource(live, run, () => sel.current?.() ?? null));
  }, [run]);
  return run;
}
