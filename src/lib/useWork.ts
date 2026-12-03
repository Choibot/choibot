// src/lib/useWork.ts — the Work tab's list: one fetch of GET /api/work/:area when `area` is given
// (null = off: no request, no stream). A `work` event of that area re-fetches at once; `queue`,
// `agent-status` and `agent-bg` events re-fetch after 1 s (one timer, reset by each event); a stream (re)open
// re-fetches at once. A failed read keeps the last view; a refused read with no view of its own yet
// gives its sentence. A pane that opens again starts with the last list of that area and reads again.
"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkView } from "../../server/chief/work/types";
import { fetchWork, firstWork, readGate, refusedWork, WorkRefused, type WorkState } from "./work";
import { useEvents } from "./useEvents";
import { AGENT_MAX, viewMemory } from "./viewCache";

export type UseWork = Pick<WorkState, "view" | "refusal" | "remembered">;

const SETTLE_MS = 1000;

// The last list of each area.
const views = viewMemory<WorkView>(AGENT_MAX);

export function useWork(area: string | null): UseWork {
  const [state, setState] = useState<WorkState>(() => firstWork(views, area));
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const areaRef = useRef(area);
  areaRef.current = area;
  // A reply older than the last one shown is dropped; a newer read that hangs blocks nothing.
  const gate = useRef(readGate());
  // The mount read counts as the first stream open: one request on mount, one at each reopen.
  const streamOpen = useRef(false);
  const skipOpen = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const load = useCallback(async (a: string) => {
    const mine = gate.current.start();
    try {
      const v = await fetchWork(a);
      if (alive.current && areaRef.current === a && gate.current.take(mine)) {
        views.set(a, v);
        setState({ area: a, view: v, refusal: null, remembered: false });
      }
    } catch (e) {
      // Keep the last view; only a refusal with no view of this pane yet shows.
      if (alive.current && areaRef.current === a && e instanceof WorkRefused && gate.current.fresh(mine)) {
        views.delete(a);
        setState((s) => refusedWork(s, a, e.message));
      }
    }
  }, []);
  useEffect(() => {
    clearTimeout(timer.current);
    if (area === null) { streamOpen.current = false; skipOpen.current = false; setState(firstWork(views, null)); return; }
    skipOpen.current = !streamOpen.current;
    setState((s) => (s.area === area ? s : firstWork(views, area)));
    void load(area);
  }, [area, load]);
  useEvents((e) => {
    const a = areaRef.current;
    if (a === null) return;
    if (e.type === "work") { if (e.area === a) void load(a); }
    else if (e.type === "queue" || e.type === "agent-status" || e.type === "agent-bg" || e.type === "agent-closed" || e.type === "agent-reopened" || e.type === "agent-renamed") {
      clearTimeout(timer.current);
      timer.current = setTimeout(() => { const cur = areaRef.current; if (cur !== null) void load(cur); }, SETTLE_MS);
    }
  }, area !== null, () => {
    streamOpen.current = true;
    if (skipOpen.current) { skipOpen.current = false; return; }
    const a = areaRef.current;
    if (a !== null) void load(a);
  });
  return state.area === area ? state : { view: null, refusal: null, remembered: false };
}
