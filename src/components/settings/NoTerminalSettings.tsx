// src/components/settings/NoTerminalSettings.tsx — Settings > Agents with no terminal
// (server/settings/noterminal.ts): one row and one button, "Turn on". The server writes the
// settings file and restarts the console; the page waits for the console (the same wait as the
// Telegram form, lib/settings.ts waitForRestart), then reads the state again. Saved and not used
// yet (no restart came): the button is "Restart now", the same press and the same wait. No turn-off.
"use client";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { fetchNoTerminal, isSentence, turnOnNoTerminal, type NoTerminalSetting, type TurnOnResult } from "../../lib/noTerminal";
import { LOADING, RESTART_NOT_BACK, waitForRestart, type SectionStatus } from "../../lib/settings";
import { cx as s, ErrorLine, Row, StatusLine, type SectionProps } from "./kit";

export type Read = NoTerminalSetting | { error: string } | null;
// idle: no press under way. busy: the press waits for the server. restarting: the server saved
// and restarts; the page waits for it. late: no wait could show the console back.
export type Phase = "idle" | "busy" | "restarting" | "late";

export const NO_TERMINAL_WORDS = {
  name: "Agents work in the background",
  off: "You read and answer them in the thread.",
  some: "Some agents already work in the background.",
  restarting: "The console restarts now.",
  press: "Turn on",
  busy: "Turning on…",
  saved: "Saved. The console must start again.",
  restart: "Restart now",
  restartBusy: "Restarting…",
} as const;

// What the section shows: the status line, the row's one line (null: no row), its button (null:
// none) and the error line.
export type NoTerminalView = {
  status: SectionStatus;
  line: string | null;
  button: { label: string; disabled: boolean } | null;
  error: string;
};

export function noTerminalView(r: Read, phase: Phase = "idle", error = ""): NoTerminalView {
  const W = NO_TERMINAL_WORDS;
  // Saved and not used yet, and the console can restart itself: the press restarts it again.
  const again = !!r && !("error" in r) && !r.on && r.saved === true && r.canSave;
  const press = again ? W.restart : W.press;
  const busyLabel = again ? W.restartBusy : W.busy;
  if (phase === "restarting") return { status: { tone: "load", text: "Restarting…" }, line: W.restarting, button: { label: busyLabel, disabled: true }, error: "" };
  if (phase === "late") return { status: { tone: "warn", text: "The console is not back yet" }, line: RESTART_NOT_BACK, button: { label: press, disabled: true }, error: "" };
  if (!r) return { status: LOADING, line: null, button: null, error: "" };
  if ("error" in r) return { status: { tone: "err", text: `Cannot read the setting: ${r.error}` }, line: null, button: null, error: "" };
  // On: a hold (new agents start in a terminal for a cause) shows its sentence.
  if (r.on) return { status: { tone: "ok", text: "On" }, line: isSentence(r.why) ? r.why : W.off, button: null, error: "" };
  const busy = phase === "busy";
  return {
    status: { tone: "off", text: r.some ? "Partly on" : "Off" },
    // A save that cannot be made: the server's sentence says why.
    line: again ? W.saved : r.canSave || !r.why ? (r.some ? W.some : W.off) : r.why,
    button: { label: busy ? busyLabel : press, disabled: busy || !r.canSave },
    error: busy ? "" : error,
  };
}

// A read of the state, never a throw: a failed read is the error state (no row, no button).
export async function readSetting(load: () => Promise<NoTerminalSetting>): Promise<Read> {
  try {
    return await load();
  } catch (e) {
    const m = e instanceof Error ? e.message : "";
    return { error: /^HTTP \d+$/.test(m) ? `the console answered ${m}` : "the console did not answer" };
  }
}

// One press, after the page set "busy": the save, the wait (only with a base from the save's
// answer), the new read. Never a throw.
export type PressDeps = {
  save: () => Promise<TurnOnResult>;
  wait: (bootAt: number) => Promise<boolean>;
  load: () => Promise<NoTerminalSetting>;
  // "restarting": the wait starts.
  step: (phase: Phase) => void;
};
export type PressEnd = { phase: "idle" | "late"; error: string; read?: Read };

export async function pressTurnOn(d: PressDeps): Promise<PressEnd> {
  const r = await d.save().catch((): TurnOnResult => ({ ok: false, error: "The console did not answer." }));
  if (!r.ok) return { phase: "idle", error: r.error };
  if (r.restarting) {
    // The base of the wait: the start time of the console that took the save. No base: no wait.
    if (r.bootAt === null) return { phase: "late", error: "" };
    d.step("restarting");
    if (!(await d.wait(r.bootAt).catch(() => false))) return { phase: "late", error: "" };
  }
  return { phase: "idle", error: "", read: await readSetting(d.load) };
}

// The row: the name and its one line, the button on the right.
export function NoTerminalRow({ view, onPress }: { view: NoTerminalView; onPress: () => void }) {
  const id = useId();
  if (view.line === null) return null;
  return (
    <div className={s.list}>
      <Row className={s.rowTall}>
        <div className={s.stack}>
          <span id={`${id}-name`}>{NO_TERMINAL_WORDS.name}</span>
          <span id={`${id}-line`} className={s.help} role="status">{view.line}</span>
        </div>
        {view.button && (
          <button type="button" className={s.btn} disabled={view.button.disabled} aria-describedby={`${id}-line`} onClick={onPress}>
            {view.button.label}
          </button>
        )}
      </Row>
    </div>
  );
}

// The section's body for a view: the status line, the row, the error line.
export function NoTerminalBody({ view, onPress }: { view: NoTerminalView; onPress: () => void }) {
  return (
    <>
      <StatusLine status={view.status} />
      <NoTerminalRow view={view} onPress={onPress} />
      <ErrorLine text={view.error} />
    </>
  );
}

export function NoTerminalSettings(_: SectionProps) {
  const [read, setRead] = useState<Read>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState("");
  const live = useRef(true);
  // One press at a time: set at a press; free again only when the press ends in "idle" ("late"
  // waits for a reload of the page).
  const pressing = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const load = useCallback(async () => {
    const r = await readSetting(() => fetchNoTerminal());
    if (live.current) setRead(r);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const press = async () => {
    if (pressing.current || !read || "error" in read || !read.canSave) return;
    pressing.current = true;
    setPhase("busy"); setError("");
    const end = await pressTurnOn({
      save: () => turnOnNoTerminal(),
      wait: (bootAt) => waitForRestart(bootAt, () => live.current),
      load: () => fetchNoTerminal(),
      step: (p) => { if (live.current) setPhase(p); },
    });
    if (!live.current) return;
    if (end.read) setRead(end.read);
    setError(end.error); setPhase(end.phase);
    if (end.phase === "idle") pressing.current = false;
  };

  return <NoTerminalBody view={noTerminalView(read, phase, error)} onPress={() => void press()} />;
}
