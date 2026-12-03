// src/components/setup/ExampleTask.tsx — the ask of the tour's card S8: the words the server sends
// to the lead (server/setup/missionRecipe.ts missionAsk), in a bubble, and "Send". It only draws:
// the card (MissionStep) posts the ask and holds the busy and error state. No state of its own,
// so two mounts draw the same.
"use client";
import { SEND, SEND_FAILED, SENDING } from "../../lib/mission";
import { cx as k } from "../settings/kit";
import s from "./ExampleTask.module.css";
import c from "./Setup.module.css";

export function ExampleTask({ ask, busy, error, onSend }: { ask: string; busy: boolean; error: boolean; onSend: () => void }) {
  return (
    <>
      <p className={s.bubble}>{ask}</p>
      {error && <p className={c.error} role="alert">{SEND_FAILED}</p>}
      <div className={c.acts}>
        <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy} data-mission-send="" onClick={onSend}>{busy ? SENDING : SEND}</button>
      </div>
    </>
  );
}
