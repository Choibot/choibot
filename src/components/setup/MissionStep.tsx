// src/components/setup/MissionStep.tsx — the tour's card S8 "Ask your lead for a page" (spec
// setup-first-mission-page): the first mission of the server (row.mission, server/setup/mission.ts).
//   ask      the ask in a bubble and "Send" (POST /api/setup/mission: the server sends it)
//   run      the marks "Sent", "Helper started", "Page ready"; no button
//   waits    the marks, the one line of a helper that waits for a Claude login, and the login
//   stopped  the one line of the stop and "Try again" (the same post)
// The person stays on the stage. While the lead works, the card reads the steps every 15 s while
// the page is visible (lib/mission missionClock). The server's answer to a send shows at once,
// until the next read.
"use client";
import { useEffect, useRef, useState } from "react";
import type { MissionState, MissionView } from "../../../server/setup/mission"; // type-only
import { DEFAULT_ACCOUNT } from "../../lib/accounts";
import {
  MISSION_RUN_TITLE, MISSION_STOPPED, SEND_FAILED, SENDING, TRY_AGAIN, missionCard, missionClock, missionMarks,
} from "../../lib/mission";
import type { SetupRow } from "../../lib/setup";
import { sendMission } from "../../lib/setupActions";
import { ClaudeLogin } from "../settings/ClaudeLogin";
import { cx as k } from "../settings/kit";
import { ExampleTask } from "./ExampleTask";
import { useStepHead } from "./StepHead";
import c from "./Setup.module.css";

// A screen reader hears a change of the marks (role="status") and which marks are done.
export function MissionMarks({ state }: { state: MissionState }) {
  return (
    <ul className={`${c.marks} ${c.missionMarks}`} role="status" aria-label="Your page">
      {missionMarks(state).map((m) => (
        <li key={m.label} data-done={m.done ? "" : undefined} data-now={m.now ? "" : undefined}>
          <span className={c.marksDot} aria-hidden>{m.done ? <i className={c.doneDot} /> : m.now ? <i className={c.pulse} /> : null}</span>
          {m.label}
          {m.done && <span className={c.srOnly}> done</span>}
        </li>
      ))}
    </ul>
  );
}

// One send: true when the server took it (the card shows its answer, then reads the steps); false
// when the post failed (the card says SEND_FAILED).
export async function sendOnce(area: string, o: {
  post: (area: string) => Promise<MissionView>; onPosted: (v: MissionView) => void; reread: () => Promise<void>;
}): Promise<boolean> {
  let v: MissionView;
  try {
    v = await o.post(area);
  } catch {
    return false;
  }
  o.onPosted(v);
  void o.reread().catch(() => {});
  return true;
}

// The card in one state, with no hook of its own: MissionStep holds the send and the timer.
export function MissionBody({ row, view, busy, failed, onSend, onDone }: {
  row: SetupRow; view: MissionView; busy: boolean; failed: boolean; onSend: () => void; onDone: () => Promise<void>;
}) {
  const card = missionCard(view);
  const area = view.area;
  return (
    <div className={c.embed} data-mission-state={view.state}>
      {card.kind === "ask" && (view.ask && area
        ? <ExampleTask ask={view.ask} busy={busy} error={failed} onSend={onSend} />
        : <p className={c.today}>{row.text}</p>)}
      {card.kind === "run" && (
        <>
          <MissionMarks state={view.state} />
          {card.line && <p className={c.today}>{card.line}</p>}
          {/* The helper waits for a Claude login: the login is the card's one action. */}
          {view.state === "waits" && <ClaudeLogin account={DEFAULT_ACCOUNT} onDone={onDone} />}
        </>
      )}
      {card.kind === "stopped" && (
        <>
          <p className={c.today}>{MISSION_STOPPED}</p>
          {failed && <p className={c.error} role="alert">{SEND_FAILED}</p>}
          <div className={c.acts}>
            <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy || !area} data-mission-send="" onClick={onSend}>
              {busy ? SENDING : TRY_AGAIN}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function MissionStep({ row, onDone }: { row: SetupRow; onDone: () => Promise<void> }) {
  // The answer of this card's send, and the row's mission when it came: it shows until the row
  // has a newer read.
  const [posted, setPosted] = useState<{ base: MissionView | undefined; view: MissionView } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const latest = useRef(row.mission);
  const reread = useRef(onDone);
  useEffect(() => { latest.current = row.mission; reread.current = onDone; });
  const local = posted !== null && posted.base === row.mission;
  const view = local ? posted.view : row.mission;
  const card = view ? missionCard(view) : null;
  // The head of the row (lib/mission rowHead) follows the row; a send's answer changes it here.
  useStepHead(local && card?.kind === "run" ? { title: MISSION_RUN_TITLE, why: null } : null);
  // One timer while the lead works; none in the other states; none after the card.
  const [clock] = useState(() => missionClock(() => { void reread.current().catch(() => {}); }));
  const state = view?.state ?? null;
  useEffect(() => { clock.set(state); }, [clock, state]);
  useEffect(() => () => clock.stop(), [clock]);

  if (!view) return <p className={c.today}>{row.text}</p>;
  const area = view.area;
  const send = async () => {
    if (busy || !area) return;
    setBusy(true);
    setFailed(false);
    const ok = await sendOnce(area, { post: sendMission, onPosted: (v) => setPosted({ base: latest.current, view: v }), reread: () => reread.current() });
    setFailed(!ok);
    setBusy(false);
  };
  return <MissionBody row={row} view={view} busy={busy} failed={failed} onSend={() => void send()} onDone={onDone} />;
}
