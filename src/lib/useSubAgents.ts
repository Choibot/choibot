// src/lib/useSubAgents.ts — the server's list of the sub-agents of an agent, read while one of them
// may run: the chat shows each running one at its end, also one whose launch is in a part of the
// thread that is not loaded. The pure rules for the answers and the reader.
"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchSubagents, SUBS_PAGE, type SubagentsAnswer } from "./subAgents";
import { newerSub, type SubagentState } from "./thread";
import { useEvents } from "./useEvents";

export type SubsAnswerOk = Extract<SubagentsAnswer, { ok: true }>;
// `rows`: what the server gave, one row for each id. `next`: where a next page starts.
// `session`: the session the rows are of; another one (after /clear) starts the rows new.
export type SubsHeld = { rows: SubagentState[]; total: number; next: number; later: boolean; session: string };

// An answer into what is held: the old rows stay (no jump or blink), a newer state of an id wins.
export function applyAnswer(old: SubsHeld | null, a: SubsAnswerOk): SubsHeld {
  const held = old && old.session === a.session ? old : null;
  const byId = new Map<string, SubagentState>();
  for (const r of held?.rows ?? []) byId.set(r.id, r);
  for (const r of a.rows) byId.set(r.id, (newerSub(byId.get(r.id), r) as SubagentState));
  const first = a.from === 0;
  // The first page holds every open row: a held row that says "running" and is not in it has
  // ended. `last` is one less than the end, so any later answer of the server for it wins.
  if (first) {
    const named = new Set(a.rows.map((r) => r.id));
    for (const r of byId.values()) {
      if (r.state === "running" && !named.has(r.id)) byId.set(r.id, { ...r, state: "done", end: r.last, last: r.last - 1 });
    }
  }
  return {
    session: a.session,
    rows: [...byId.values()], total: a.total,
    next: Math.max(held?.next ?? 0, a.from + SUBS_PAGE),
    later: first ? a.later : held?.later ?? false,
  };
}

// Look again while there is no answer, a row runs, or the server said it had not looked at all.
export const needsPoll = (h: SubsHeld | null): boolean => h === null || h.later || h.rows.some((r) => r.state === "running");

export const SUBS_POLL_MS = 3000;
// A burst of events (a hook and a status) makes one read.
const EVENT_MS = 300;
const EVENTS = new Set(["agent-status", "agent-bg", "agent-hook"]);

// Reads the first page (it holds every open row) only while `open`. An agent change drops the rows.
export function useSubAgents(agentId: string, open: boolean): SubsHeld | null {
  const [held, setHeld] = useState<SubsHeld | null>(null);
  const heldRef = useRef<SubsHeld | null>(null);
  const idRef = useRef(agentId);
  const busy = useRef(false);
  const again = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useLayoutEffect(() => {
    idRef.current = agentId;
    heldRef.current = null; busy.current = false; again.current = false;
    setHeld(null);
  }, [agentId]);

  // One read at a time; a request that comes meanwhile runs after it. A failed read keeps the rows.
  const readFirst = useCallback(async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    const id = idRef.current;
    try {
      const a = await fetchSubagents(id, 0);
      if (id !== idRef.current || !a.ok) return;
      heldRef.current = applyAnswer(heldRef.current, a);
      setHeld(heldRef.current);
    } catch {
      // the next poll or event reads again
    } finally {
      if (id === idRef.current) {
        busy.current = false;
        if (again.current && openRef.current) { again.current = false; void readFirst(); }
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void readFirst();
    const tick = () => { if (!document.hidden && needsPoll(heldRef.current)) void readFirst(); };
    const poll = setInterval(tick, SUBS_POLL_MS);
    const seen = () => { if (!document.hidden) void readFirst(); };
    document.addEventListener("visibilitychange", seen);
    return () => { clearInterval(poll); clearTimeout(timer.current); document.removeEventListener("visibilitychange", seen); };
  }, [open, agentId, readFirst]);

  useEvents((e) => {
    if (!("agentId" in e) || e.agentId !== idRef.current || !EVENTS.has(e.type)) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void readFirst(), EVENT_MS);
  }, open);

  return held;
}
