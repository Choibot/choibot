// src/components/setup/NextStepLine.tsx — the "next step" line of the tour: one 44 px line that
// says what the user does now, on every page but the Set-up stage. One press goes to the place of
// the action (page.tsx `go`). The state (what shows, the 2 s / 3 s flashes, the re-reads) is
// useNextStepState; page.tsx mounts the line once on a desktop and PhoneHeader mounts it on a
// phone. Other views read the line with useNextStep() (the repo of the card that makes the lead).
"use client";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { NextLine, NextTarget } from "../../../server/setup/next";
import type { SetupAnswer } from "../../lib/setup";
import { useEvents } from "../../lib/useEvents";
import { DONE_FLASH_MS, END_FLASH_MS, FADE_MS, lineChange } from "../../lib/nextStep";
import { ChevronIcon } from "../SideIcons";
import s from "./NextStepLine.module.css";

// What the line shows now: "next" (Next · text) or "done" (a flash).
export type NextView = { kind: "next" | "done"; text: string; fading: boolean; enter: boolean };

export type NextStepValue = {
  line: NextLine | null;
  view: NextView | null;
  // The Set-up stage shows: the line does not.
  hidden: boolean;
  // The phone's header mounts the line; the desktop's main column does.
  phone: boolean;
  go(t: NextTarget): void;
  // Read the steps again (after an action that moves the line).
  refresh(): void;
};

export const NextStepContext = createContext<NextStepValue>({ line: null, view: null, hidden: true, phone: false, go: () => {}, refresh: () => {} });
export const useNextStep = () => useContext(NextStepContext);

const REREAD_MS = 15_000;
const EVENT_DEBOUNCE_MS = 400;

type Flash = { text: string; fading: boolean };

export function useNextStepState(o: { answer: SetupAnswer | null; hidden: boolean; refresh: () => Promise<void> }): { line: NextLine | null; view: NextView | null } {
  const { answer, hidden, refresh } = o;
  const line = answer?.next ?? null;
  const [flash, setFlash] = useState<Flash | null>(null);
  const [enter, setEnter] = useState(false);
  const prev = useRef<NextLine | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => { timers.current.forEach(clearTimeout); }, []);

  useEffect(() => {
    const before = prev.current;
    prev.current = line;
    const change = lineChange(before, line, answer?.steps ?? []);
    if (change.show !== "done") return;
    timers.current.forEach(clearTimeout);
    setEnter(false);
    setFlash({ text: change.text, fading: false });
    const hold = line ? DONE_FLASH_MS : END_FLASH_MS;
    timers.current = [
      setTimeout(() => setFlash((f) => (f ? { ...f, fading: true } : f)), hold),
      setTimeout(() => { setFlash(null); setEnter(true); }, hold + FADE_MS),
    ];
    // Only a change of the line itself moves the state; a new answer with the same line does not.
  }, [line?.step, line?.phase, line === null]); // eslint-disable-line react-hooks/exhaustive-deps

  // Read again on the events of the agents and the queue, and every 15 s, while the line shows.
  const live = line !== null && !hidden;
  const bounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (bounce.current) clearTimeout(bounce.current); }, []);
  useEvents((e) => {
    if (!(e.type.startsWith("agent-") || e.type === "queue" || e.type === "tour")) return;
    if (bounce.current) clearTimeout(bounce.current);
    bounce.current = setTimeout(() => { void refresh(); }, EVENT_DEBOUNCE_MS);
  }, live);
  useEffect(() => {
    if (!live) return;
    const tick = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, REREAD_MS);
    return () => clearInterval(tick);
  }, [live, refresh]);

  const view: NextView | null = flash
    ? { kind: "done", text: flash.text, fading: flash.fading, enter: false }
    : line ? { kind: "next", text: line.text, fading: false, enter } : null;
  return { line, view };
}

// The line itself. Renders nothing while hidden or with nothing to say.
export function NextStepLine() {
  const { view, hidden, go, line } = useNextStep();
  if (!view || hidden) return null;
  const done = view.kind === "done";
  const press = () => { if (!done && line) go(line.target); };
  return (
    <button type="button" className={s.line} onClick={press} disabled={done} data-next-line="" data-kind={view.kind}
      data-fading={view.fading || undefined} data-enter={view.enter || undefined}>
      {done ? null : <span className={s.dot} aria-hidden />}
      {done ? null : <span className={s.k}>Next</span>}
      <span className={s.t}>{view.text}</span>
      {done ? null : <span className={s.go} aria-hidden><ChevronIcon size={16} /></span>}
    </button>
  );
}
