// src/lib/mission.ts — the rules of the tour's three cards S7, S8 and S9 (spec
// setup-first-mission-page): what each state of the first mission shows, pure. The parts are
// components/setup/MissionStep.tsx and PinStep.tsx; the head of a card is rowHead (the first
// frame has it: the StepHead of a part comes after the first paint).
import type { MissionState, MissionTicket, MissionView } from "../../server/setup/mission"; // type-only: mission.ts has node imports
import { SEND_FAILED } from "../../server/setup/missionRecipe";
import { LEAD_MAKES_PAGE } from "../../server/setup/next";
import { HELPER_WAITS, MERGE_TITLE_PR, MISSION_STOPPED, TOUR_STEPS } from "../../server/setup/steps";
import type { StageShown } from "./stage";
import type { SetupRow } from "./setup";

// The head of the run and the line of the stop: the server's own words (the next line and the S8
// row say the same).
export const MISSION_RUN_TITLE = LEAD_MAKES_PAGE;
export { MISSION_STOPPED };
export const SEND = "Send";
export const SENDING = "Sending…";
// The line of a send that did not go: the server's own words (mission.ts sends them in the 409).
export { SEND_FAILED };
export const TRY_AGAIN = "Try again";
export const MISSION_MARKS = ["Sent", "Helper started", "Page ready"] as const;
export const PINNED_TITLE = "Your page is pinned";
export const PINNED_LINE = "It is in Pages.";
export const OPEN_PAGE = "Open my page";
export const PIN = "Pin";
export const SKIP = "Skip";
export const OPEN_ALL = "Open all rooms";
// The card reads the steps at this pace while the lead works (sent, helper, waits) and the
// document is visible. The tour event and the page's own slow read also come.
export const MISSION_POLL_MS = 15_000;

// How many marks are done in each state.
const DONE: Record<MissionState, number> = { ask: 0, stopped: 0, sent: 1, helper: 2, waits: 2, page: 3 };

// The marks of S8: a done mark, the first mark that is not done (`now`: it pulses), the others.
export type MissionMark = { label: string; done: boolean; now: boolean };
export function missionMarks(state: MissionState): MissionMark[] {
  const n = DONE[state];
  return MISSION_MARKS.map((label, i) => ({ label, done: i < n, now: i === n }));
}

// The part of S8: the ask with Send, the marks (with the one line of a helper that waits), or the
// stop with Try again.
export type MissionCard = { kind: "ask" } | { kind: "run"; line: string | null } | { kind: "stopped" };
export function missionCard(view: Pick<MissionView, "state">): MissionCard {
  if (view.state === "ask") return { kind: "ask" };
  if (view.state === "stopped") return { kind: "stopped" };
  return { kind: "run", line: view.state === "waits" ? HELPER_WAITS : null };
}

// The card reads the steps on a timer only while the lead works.
export const missionPolls = (state: MissionState): boolean => state === "sent" || state === "helper" || state === "waits";

// The timer of the card (MissionStep), with no hook: set(state) keeps ONE timer while the state
// polls and none in the other states; stop() at the end of the card. A tick reads the steps only
// while the document is visible.
export type MissionClock = { set(state: MissionState | null): void; stop(): void };
const docVisible = (): boolean => typeof document !== "undefined" && document.visibilityState === "visible";
export function missionClock(read: () => void, visible: () => boolean = docVisible): MissionClock {
  let t: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (t !== null) clearInterval(t);
    t = null;
  };
  return {
    set(state) {
      if (state === null || !missionPolls(state)) return stop();
      if (t === null) t = setInterval(() => { if (visible()) read(); }, MISSION_POLL_MS);
    },
    stop,
  };
}

// A done S8 row shows the marks only for a page (a pin ticket). A pull request ticket, or no
// ticket, gives the row's own line: no mark says "Page ready" for a change.
export const doneMarks = (row: SetupRow): boolean => row.mission?.state === "page" && row.mission.ticket?.kind === "pin";

// The part of S9. `pressed`: this card's Pin went through (the stage moves to the end next).
// mission: no ticket (the card of S8 in its state: the marks, the login of a helper that waits,
// Send or Try again). pr: the merge card. pinned: Pin. answered: another answer (no word of a
// pin). pin: the page and its one button.
export type PinCard = "mission" | "pr" | "pinned" | "answered" | "pin";
export function pinCard(ticket: MissionTicket | null, pressed = false): PinCard {
  if (!ticket) return "mission";
  if (ticket.kind === "pr") return "pr";
  if (pressed || ticket.answer === "pin") return "pinned";
  if (ticket.answer !== undefined) return "answered";
  return "pin";
}

// The link at the right of the stage line: the three cards of the tour's lead and its page say
// "Skip" (the same press: every room opens). Every other card keeps its words.
const SKIPS = new Set(["lead", "agent", "merge"]);
export function skipLabel(shown: StageShown): string {
  return shown.kind === "step" && shown.row.tour === true && SKIPS.has(shown.row.id) ? SKIP : OPEN_ALL;
}
// The link of a stage. `skipOnly`: the stage in the sidebar, whose foot has "Open all rooms" (one
// per screen, lead review F5): only "Skip" shows there. null: no link.
export function stageLink(shown: StageShown, skipOnly = false): string | null {
  const label = skipLabel(shown);
  return skipOnly && label !== SKIP ? null : label;
}

// The head of a tour card from the row alone: null keeps the step's title and line. The line of
// these cards is their part (the repo line, the ask, the marks, the page), so the head has none.
export function rowHead(row: SetupRow): { title: string; why: string | null } | null {
  if (row.tour !== true || row.state !== "turn") return null;
  const plain = { title: row.title, why: null };
  if (row.id === "lead") return plain;
  if (row.id === "agent") {
    if (!row.mission) return null;
    const k = missionCard(row.mission).kind;
    return k === "run" ? { title: MISSION_RUN_TITLE, why: null } : plain;
  }
  if (row.id === "merge") {
    if (!row.mission) return null;
    const p = pinCard(row.mission.ticket);
    // No ticket: the card of S8, with its head.
    if (p === "mission") return missionCard(row.mission).kind === "run" ? { title: MISSION_RUN_TITLE, why: null } : { title: AGENT_TITLE, why: null };
    return mergeHead(p) ?? plain;
  }
  return null;
}
const AGENT_TITLE = TOUR_STEPS.find((x) => x.id === "agent")?.title ?? "";
const mergeHead = (p: PinCard): { title: string; why: null } | null =>
  p === "pr" ? { title: MERGE_TITLE_PR, why: null } : p === "pinned" ? { title: PINNED_TITLE, why: null } : null;

// The head of a card on the stage: rowHead, and the done S9 row opened from "All steps" (its line
// is its part: the pinned page's words, the merge card, or the row's own line). The list keeps the
// step's title for a done row.
export function stageHead(row: SetupRow): { title: string; why: string | null } | null {
  const h = rowHead(row);
  if (h || row.tour !== true || row.state !== "done" || row.id !== "merge") return h;
  const t = row.mission?.ticket ?? null;
  return (t && mergeHead(pinCard(t))) ?? { title: row.title, why: null };
}

// The pinned page of the tour, for the end card: the merge row's ticket, a pin that was pinned.
export function pinnedTicket(rows: SetupRow[]): (MissionTicket & { widget: string }) | null {
  const t = rows.find((r) => r.tour === true && r.id === "merge")?.mission?.ticket ?? null;
  if (!t || t.kind !== "pin" || t.answer !== "pin" || typeof t.widget !== "string" || t.widget === "") return null;
  return { ...t, widget: t.widget };
}
