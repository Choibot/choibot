// src/components/setup/PinStep.tsx — the tour's card S9 "Pin your first page" (spec
// setup-first-mission-page): the ticket of the first mission (row.mission.ticket).
//   pin      the live page (PinPreview's frame) and ONE button "Pin". "No" stays on the ticket in
//            the Queue. A refused Pin: its line, and the card reads the steps again.
//   pinned   "It is in Pages."; "Open my page" only on the open card (the end card has it after)
//   answered another answer: the row's own line, no word of a pin
//   pr       the merge card of the pull request ticket (title "Answer your first ticket")
//   no ticket the card of S8 in its state (MissionStep); a done row: its line
// The answer is the Queue's own path (lib/useQueueRun pin): not optimistic, a refusal shows here.
// The old first task (FirstPrStep) never shows on a tour row.
"use client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { MissionTicket } from "../../../server/setup/mission"; // type-only
import type { QueueItem } from "../../../server/chief/queue/types"; // type-only
import { OPEN_PAGE, PIN, PINNED_LINE, PINNED_TITLE, pinCard } from "../../lib/mission";
import type { SetupRow } from "../../lib/setup";
import { fetchTicket } from "../../lib/setupActions";
import { useDocVisible } from "../../lib/useDocVisible";
import { makeQueueRun, usePinAnswer, type QueueRun } from "../../lib/useQueueRun";
import { PinFrame, usePinLook } from "../PinPreview";
import { cx as k } from "../settings/kit";
import { closedMerged, MergeCard } from "./FirstPrStep";
import { Pending } from "./Fold";
import { MissionStep } from "./MissionStep";
import type { SetupNav } from "./SetupList";
import { useStepHead } from "./StepHead";
import c from "./Setup.module.css";

// The Queue's answer path with no list of its own: the stage reads the steps after a Pin.
const run = makeQueueRun({ current: { dispatch: () => {}, now: Date.now, refresh: () => {} } });

// One press of Pin, then one read of the steps. The server took it: the card says pinned at once.
// A refusal (a full list, the page gone, a 409 of a ticket answered elsewhere): its line shows at
// the button (usePinAnswer), and the read lets the card follow the server.
export async function pressPin(o: { id: string; pin: QueueRun["pin"]; onPinned: () => void; reread: () => Promise<void> }): Promise<boolean> {
  const ok = await o.pin({ id: o.id } as QueueItem, "pin");
  if (ok) o.onPinned();
  await o.reread().catch(() => {});
  return ok;
}

// The pin card as markup: the page, the line of a refusal, Pin.
export function PinGoView({ frame, busy, error, onPin }: { frame: ReactNode; busy: boolean; error: string | null; onPin: () => void }) {
  return (
    <>
      {frame}
      {error && <p className={c.error} role="alert">{error}</p>}
      <div className={c.acts}>
        <button type="button" className={`${k.btn} ${k.primary}`} disabled={busy} data-pin-go="" onClick={onPin}>{PIN}</button>
      </div>
    </>
  );
}

function PinGo({ ticket, phone, onPinned, onDone }: { ticket: MissionTicket; phone: boolean; onPinned: () => void; onDone: () => Promise<void> }) {
  const visible = useDocVisible();
  const [look, reload] = usePinLook(ticket.agentId, ticket.widget ?? "", visible);
  const { busy, error } = usePinAnswer(ticket.id);
  const go = () => void pressPin({ id: ticket.id, pin: run.pin, onPinned, reread: onDone });
  return <PinGoView frame={<PinFrame agentId={ticket.agentId} look={look} visible={visible} phone={phone} onChanged={reload} />} busy={busy} error={error} onPin={go} />;
}

// `here`: this card's Pin, before the row says it (the card says its head). `open`: the card of
// the open step; a done row from "All steps" has no button (the end card has "Open my page").
function Pinned({ ticket, nav, here, open }: { ticket: MissionTicket; nav: SetupNav; here: boolean; open: boolean }) {
  useStepHead(here ? { title: PINNED_TITLE, why: null } : null);
  const go = open && nav.onOpenPage && ticket.widget ? () => nav.onOpenPage?.(ticket.agentId, ticket.widget ?? "") : null;
  return (
    <>
      <p className={c.today}>{PINNED_LINE}</p>
      {go && (
        <div className={c.acts}>
          <button type="button" className={`${k.btn} ${k.primary}`} data-pin-open="" onClick={go}>{OPEN_PAGE}</button>
        </div>
      )}
    </>
  );
}

const READING = "Reading your ticket…";

// The merge card of the pull request ticket. A merge on the card: the ticket is read again (the
// card shows it merged) and the steps too.
function PrTicket({ id, text, answer, onDone }: { id: string; text: string; answer?: string; onDone: () => Promise<void> }) {
  const [item, setItem] = useState<QueueItem | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    fetchTicket(id).then((i) => { if (live) setItem(i); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [id]);
  const onMerged = useCallback((i: QueueItem) => {
    setItem(i);
    void fetchTicket(i.id).then(setItem, () => {});
    void onDone().catch(() => {});
  }, [onDone]);
  if (!item) return failed ? <p className={c.today}>{text}</p> : <Pending className={c.today}>{READING}</Pending>;
  return <MergeCard item={item} merged={closedMerged(item) || answer === "merged"} stage onMerged={onMerged} />;
}

export function PinStep({ row, nav, onDone, phone = false }: { row: SetupRow; nav: SetupNav; onDone: () => Promise<void>; phone?: boolean }) {
  // The ticket that this card pinned: "pinned" at once, before the read of the steps.
  const [pressed, setPressed] = useState<string | null>(null);
  const mission = row.mission;
  if (!mission) return <p className={c.today}>{row.text}</p>;
  const ticket = mission.ticket;
  const here = ticket !== null && pressed === ticket.id;
  const kind = pinCard(ticket, here);
  // No ticket: the card of S8 follows the mission (its timer, its login, its Send); a done row
  // says its line.
  if (kind === "mission") return row.state === "done" ? <p className={c.today}>{row.text}</p> : <MissionStep row={row} onDone={onDone} />;
  // Another answer than Pin: the row's own line (no word of a pin).
  if (kind === "answered") return <p className={c.today} data-pin-step={kind}>{row.text}</p>;
  return (
    <div className={c.embed} data-pin-step={kind}>
      {ticket && kind === "pr" && <PrTicket id={ticket.id} text={row.text} answer={ticket.answer} onDone={onDone} />}
      {ticket && kind === "pinned" && <Pinned ticket={ticket} nav={nav} here={here && ticket.answer !== "pin"} open={row.state === "turn"} />}
      {ticket && kind === "pin" && <PinGo ticket={ticket} phone={phone} onPinned={() => setPressed(ticket.id)} onDone={onDone} />}
    </div>
  );
}
