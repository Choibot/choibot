"use client";
// src/components/WaitsForSignIn.tsx — the card of a persistent agent (the fleet master, a lead)
// that waits for the second sign-in (server/chief/chiefwait.ts). One quiet line and the way to
// the sign-in, never "Needs you", "Stopped" or a Resume that does nothing. For the fleet master
// also a message that is kept for its start (POST /api/master/message). `login`: the wait is for a
// Claude login that was signed out in Settings (server/agents/loginhold.ts), not the second sign-in.
// Temporary: for the second sign-in the card has one "Approve" press that opens the sign-in in
// place. It shows only while the server reports the wait, so it goes away with that wait.
// `one`: the one sign-in of the lead and the helpers is on (lib/useOneSignIn.ts by default). Then
// each wait ends with that one sign-in: one line and "Sign in", which opens it in place.
import { useState } from "react";
import { DEFAULT_ACCOUNT, PERSISTENT_LOGIN } from "../lib/accounts";
import { keepForMaster } from "../lib/master";
import { waitCardLine } from "../lib/oneSignIn";
import { useOneSignIn } from "../lib/useOneSignIn";
import { BackIcon } from "./SideIcons";
import { ClaudeLogin } from "./settings/ClaudeLogin";
import s from "./WaitsForSignIn.module.css";

// "Your lead needs one more approval. Same plan." (same words as the tour's lead card).
export const approvalLine = (who: string): string => `${who} needs one more approval. Same plan.`;

// The words of the card and the login its press opens: the one sign-in, else the second sign-in.
export function waitCard(who: string, one: boolean): { head: string; line: string; press: string; account: string } {
  return one
    ? { head: "Waits for your Claude sign-in", line: waitCardLine(who), press: "Sign in", account: DEFAULT_ACCOUNT }
    : { head: "Waits for its sign-in", line: approvalLine(who), press: "Approve", account: PERSISTENT_LOGIN };
}

export function WaitsForSignIn({ who, keep = false, login = false, one, onBack }: { who: string; keep?: boolean; login?: boolean; one?: boolean; onBack?: () => void }) {
  const st = useOneSignIn();
  const isOne = one ?? st?.active === true;
  const card = waitCard(who, isOne);
  // The one sign-in: also a wait for a login that was signed out ends with it.
  const signIn = isOne || !login;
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
    {onBack && <button type="button" className={s.back} onClick={onBack} aria-label="Back" title="Back" data-back-arrow=""><BackIcon /></button>}
    <div className={s.wait} data-flat="" data-part="waits-sign-in">
      <p className={s.line}><span className={s.dot} aria-hidden />{card.head}</p>
      {signIn
        ? <p className={s.help}>{card.line}</p>
        : <p className={s.help}>{who} starts again by itself when you log in again: Settings, AI accounts.</p>}
      {signIn && !approving && <div className={s.acts}><button type="button" className={s.btn} onClick={() => setApproving(true)}>{card.press}</button></div>}
      {signIn && approving && <ClaudeLogin account={card.account} auto onClose={() => setApproving(false)} />}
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
