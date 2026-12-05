"use client";
// src/components/StoppedLine.tsx — the one line above the pane of an agent with no terminal whose
// program ended with an error (the fleet master, the Coordinator, a lead). "Start again" resumes
// the same session; the line says "Starting…" until the next poll shows no `stopped`. A second
// stop at the start also offers Settings, where the way back to terminals is.
import { useEffect, useState } from "react";
import { SETTINGS_SECTION, STARTING, startAgain, stoppedText, type Stopped } from "../lib/stopped";
import { readLeadsNow } from "../lib/useLiveLead";
import w from "./WaitsForSignIn.module.css";
import s from "./StoppedLine.module.css";

// After this long with no change from the poll, the line offers "Start again" once more.
export const STARTING_MS = 30_000;

export function StoppedLine({ id, stopped, onSettings }: { id: string; stopped: NonNullable<Stopped>; onSettings?: (section: string) => void }) {
  const [starting, setStarting] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    if (!starting) return;
    const t = setTimeout(() => setStarting(false), STARTING_MS);
    return () => clearTimeout(t);
  }, [starting]);
  const press = async () => {
    setWhy(null);
    setStarting(true);
    const r = await startAgain(id);
    if (r.ok) { readLeadsNow(); return; }
    setStarting(false);
    setWhy(r.why);
  };
  return (
    <div className={s.line} data-part="stopped-line" role="status">
      <p className={s.text}>{starting ? STARTING : why ?? stoppedText(stopped)}</p>
      {!starting && (
        <div className={s.acts}>
          <button type="button" className={w.btn} onClick={() => void press()}>Start again</button>
          {stopped.twice && onSettings && <button type="button" className={w.btn} onClick={() => onSettings(SETTINGS_SECTION)}>Open Settings</button>}
        </div>
      )}
    </div>
  );
}
