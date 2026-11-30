"use client";
// src/components/WaitsForSignIn.tsx — the card of a persistent agent (the fleet master, a lead)
// that waits for the second sign-in (server/chief/chiefwait.ts). One quiet line and the way to
// the sign-in, never "Needs you", "Stopped" or a Resume that does nothing. For the fleet master
// also a message that is kept for its start (POST /api/master/message). `login`: the wait is for a
// Claude login that was signed out in Settings (server/agents/loginhold.ts), not the second sign-in.
// Temporary: for the second sign-in the card has one "Approve" press that opens the sign-in in
// place. It shows only while the server reports the wait, so it goes away with that wait.
import { useState } from "react";
import { PERSISTENT_LOGIN } from "../lib/accounts";
import { keepForMaster } from "../lib/master";
import { BackIcon } from "./SideIcons";
import { ClaudeLogin } from "./settings/ClaudeLogin";
import s from "./WaitsForSignIn.module.css";

// "Your lead needs one more approval. Same plan." (same words as the tour's lead card).
export const approvalLine = (who: string): string => `${who} needs one more approval. Same plan.`;

export function WaitsForSignIn({ who, keep = false, login = false, onBack }: { who: string; keep?: boolean; login?: boolean; onBack?: () => void }) {
  const [text, setText] = useState("");
  const [said, setSaid] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setBusy(true);
    try { setSaid(await keepForMaster(t)); setText(""); } catch (e) { setSaid((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className={s.root}>
    {/* The phone screen of a lead has no header here: the way back is above the card. */}
    {onBack && <button type="button" className={s.back} onClick={onBack} aria-label="Back" title="Back"><BackIcon /></button>}
    <div className={s.wait} data-part="waits-sign-in">
      <p className={s.line}><span className={s.dot} aria-hidden />Waits for its sign-in</p>
      {login
        ? <p className={s.help}>{who} starts again by itself when you log in again: Settings, Claude accounts.</p>
        : <p className={s.help}>{approvalLine(who)}</p>}
      {!login && !approving && <div className={s.acts}><button type="button" className={s.btn} onClick={() => setApproving(true)}>Approve</button></div>}
      {!login && approving && <ClaudeLogin account={PERSISTENT_LOGIN} auto onClose={() => setApproving(false)} />}
      {keep && (
        <div className={s.form}>
          <textarea className={s.box} value={text} disabled={busy} onChange={(e) => setText(e.target.value)}
            placeholder="Write to the fleet master. It gets your message when it starts." aria-label="A message for the fleet master" />
          <div className={s.acts}>
            <button type="button" className={s.btn} disabled={busy || !text.trim()} onClick={() => void send()}>Keep it for the fleet master</button>
            {said && <p className={s.said} role="status">{said}</p>}
          </div>
        </div>
      )}
    </div>
    </div>
  );
}
