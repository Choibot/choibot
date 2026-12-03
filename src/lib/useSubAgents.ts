// src/lib/useSubAgents.ts — the state of the sub-agents panel of an agent: the pure rules for the
// pages of the list, the reader (only while the panel is open) and the open / close / focus rules.
"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { fetchSubagents, SUBS_PAGE, type SubagentsAnswer } from "./subAgents";
import { newerSub, type SubagentState } from "./thread";
import { useEvents } from "./useEvents";

export type SubsAnswerOk = Extract<SubagentsAnswer, { ok: true }>;
// `rows`: what the server gave, one row for each id. `next`: where the "Earlier" page starts.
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

// "Earlier" shows while the server gave fewer different ids than the session has.
export const earlierLeft = (h: SubsHeld | null): boolean => h !== null && h.rows.length < h.total;

// Look again while there is no answer, a row runs, or the server said it had not looked at all.
export const needsPoll = (h: SubsHeld | null): boolean => h === null || h.later || h.rows.some((r) => r.state === "running");

// `rows` come sorted (subRows): running first, then the ended ones.
export function groupRows(rows: SubagentState[]): { working: SubagentState[]; done: SubagentState[] } {
  return { working: rows.filter((r) => r.state === "running"), done: rows.filter((r) => r.state !== "running") };
}

export const SUBS_POLL_MS = 3000;
// A burst of events (a hook and a status) makes one read.
const EVENT_MS = 300;
const EVENTS = new Set(["agent-status", "agent-bg", "agent-hook"]);

export type SubAgentsHandle = {
  held: SubsHeld | null; error: boolean; loadingMore: boolean; earlier: boolean;
  loadEarlier: () => void; retry: () => void;
};

// Reads only while `open`. The rows of one agent are kept when the panel closes (it opens with
// them, then looks again); an agent change drops them.
export function useSubAgents(agentId: string, open: boolean): SubAgentsHandle {
  const [held, setHeld] = useState<SubsHeld | null>(null);
  const [error, setError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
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
    setHeld(null); setError(false); setLoadingMore(false);
  }, [agentId]);

  // One read of the first page at a time; a request that comes meanwhile runs after it.
  const readFirst = useCallback(async () => {
    if (busy.current) { again.current = true; return; }
    busy.current = true;
    const id = idRef.current;
    try {
      const a = await fetchSubagents(id, 0);
      if (id !== idRef.current) return;
      if (!a.ok) { setError(true); return; }
      setError(false);
      heldRef.current = applyAnswer(heldRef.current, a);
      setHeld(heldRef.current);
    } catch {
      if (id === idRef.current) setError(true);
    } finally {
      if (id === idRef.current) {
        busy.current = false;
        if (again.current && openRef.current) { again.current = false; void readFirst(); }
      }
    }
  }, []);

  const loadEarlier = useCallback(() => {
    const cur = heldRef.current;
    if (!cur || loadingMore) return;
    const id = idRef.current;
    setLoadingMore(true);
    void fetchSubagents(id, cur.next).then((a) => {
      if (id !== idRef.current) return;
      if (a.ok) { heldRef.current = applyAnswer(heldRef.current, a); setHeld(heldRef.current); }
    }, () => {}).finally(() => { if (id === idRef.current) setLoadingMore(false); });
  }, [loadingMore]);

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

  return { held, error, loadingMore, earlier: earlierLeft(held), loadEarlier, retry: () => void readFirst() };
}

export type SubPanel = {
  open: boolean; animate: boolean; panelRef: RefObject<HTMLElement | null>;
  toggle: () => void; close: () => void;
};

// Open or closed (never by itself, not stored), its motion, and the focus: into the panel on open,
// back to the control that opened it on close.
export function useSubPanel(agentId: string): SubPanel {
  const [open, setOpen] = useState(false);
  const [animate, setAnimate] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { setAnimate(false); setOpen(false); }, [agentId]);
  useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(id);
  }, [open]);
  const close = useCallback(() => {
    setAnimate(true); setOpen(false);
    const el = opener.current;
    if (el?.isConnected) el.focus({ preventScroll: true });
    opener.current = null;
  }, []);
  const toggle = useCallback(() => {
    if (open) { close(); return; }
    const el = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // A menu row goes away with its menu: the focus then goes back to the button of the menu.
    opener.current = el?.closest('[role="menu"]')?.parentElement?.querySelector("button") ?? el;
    setAnimate(true); setOpen(true);
  }, [open, close]);
  return { open, animate, panelRef, toggle, close };
}
