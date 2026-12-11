// src/lib/useAllWork.ts — the data of the Work page: one read of GET /api/work when enabled (off: no
// request, no stream). A `work` event of any lead, a `work-goals` and a `work-kinds` event read again at once;
// `queue` and agent events read again after 1 s (one timer, reset by each event); a stream (re)open
// reads again at once. A failed read keeps the last view; a refused read with no view of its own
// yet gives its sentence. The page that opens again starts with the last view and reads again.
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAllWork, type AllWork } from "./allWork";
import { readGate, WorkRefused } from "./work";
import { useEvents } from "./useEvents";

export type UseAllWork = { all: AllWork | null; refusal: string | null };

const SETTLE_MS = 1000;
const OFF: UseAllWork = { all: null, refusal: null };

// The last view that this page read.
let last: AllWork | null = null;

export function useAllWork(enabled: boolean): UseAllWork {
  const [state, setState] = useState<UseAllWork>(() => (enabled && last ? { all: last, refusal: null } : OFF));
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const on = useRef(enabled);
  on.current = enabled;
  // A reply older than the last one shown is dropped; a newer read that hangs blocks nothing.
  const gate = useRef(readGate());
  // The mount read counts as the first stream open: one request on mount, one at each reopen.
  const streamOpen = useRef(false);
  const skipOpen = useRef(false);
  // Its own answer came: a later refusal does not take the view away.
  const own = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const load = useCallback(async () => {
    const mine = gate.current.start();
    try {
      const all = await fetchAllWork();
      if (alive.current && on.current && gate.current.take(mine)) {
        last = all;
        own.current = true;
        setState({ all, refusal: null });
      }
    } catch (e) {
      if (alive.current && on.current && e instanceof WorkRefused && gate.current.fresh(mine) && !own.current) {
        last = null;
        setState({ all: null, refusal: e.message });
      }
    }
  }, []);
  useEffect(() => {
    clearTimeout(timer.current);
    if (!enabled) { streamOpen.current = false; skipOpen.current = false; own.current = false; setState(OFF); return; }
    skipOpen.current = !streamOpen.current;
    setState((s) => (s.all || !last ? s : { all: last, refusal: null }));
    void load();
  }, [enabled, load]);
  useEvents((e) => {
    if (!on.current) return;
    if (e.type === "work" || e.type === "work-goals" || e.type === "work-kinds") void load();
    else if (e.type === "queue" || e.type === "agent-status" || e.type === "agent-bg" || e.type === "agent-closed" || e.type === "agent-reopened" || e.type === "agent-renamed" || e.type === "leads-changed") {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { if (on.current) void load(); }, SETTLE_MS);
    }
  }, enabled, () => {
    streamOpen.current = true;
    if (skipOpen.current) { skipOpen.current = false; return; }
    if (on.current) void load();
  });
  return enabled ? state : OFF;
}
