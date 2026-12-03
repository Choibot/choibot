// server/setup/next.ts — the "next step" line of the tour: one line that says what the user does
// now. A pure function of the step list and a few facts of the console (probes.ts tourFacts), so
// a test runs it with plain values. It never marks a step done: the checks in steps.ts do that.
import type { MissionView } from "./mission";
import type { StepId, StepStatus } from "./steps";

export type NextTarget =
  | { kind: "stage"; step: StepId }
  | { kind: "lead"; area: string }
  | { kind: "agent"; id: string }
  | { kind: "ticket"; id: string };

export type NextLine = {
  step: StepId;
  phase: "step" | "approve" | "first-task" | "helper-works" | "ticket-waits";
  text: string;
  target: NextTarget;
  // The repo of the set-up (for the one-press "Make my lead"), or null.
  repo: string | null;
};

export type TourFacts = {
  repo: string | null;
  lead: { area: string; waits: boolean } | null;
  helper: { id: string; title: string } | null;
  // The newest ticket of the mission with no answer yet (missionFacts.ts): the pin ticket of the
  // page, or a pull request ticket of a helper.
  ticket: { id: string; kind: "pin" | "pr" } | null;
};

// The steps where the lead is already there: a lead that waits for its sign-in blocks all of them.
const FROM_LEAD = new Set<StepId>(["lead", "agent", "merge"]);

// The words of the line while the lead has the ask and no helper runs yet (the mission view says
// sent, helper or waits): the ask went, so the line never asks again.
export const LEAD_MAKES_PAGE = "Your lead makes your page";
const MISSION_AT_WORK = new Set<MissionView["state"]>(["sent", "helper", "waits"]);

// oneSignIn: the one Claude sign-in is active (agents/onesignin.ts). The lead then has no approval
// of its own, so the line never says "Approve your lead".
// mission: the mission view of the same read (mission.ts). Its repo and its ask come first, so
// the line and the card name the same repo; its state says if the ask went.
export function nextLine(steps: StepStatus[], f: TourFacts, o: { oneSignIn?: boolean; mission?: MissionView | null } = {}): NextLine | null {
  // The first required step that is not done. An optional step (phone, Telegram) never gives a line.
  const open = steps.find((s) => !s.optional && s.state !== "done");
  if (!open) return null;
  const m = o.mission ?? null;
  const repo = m?.repo ?? f.repo;
  const base = { step: open.id, repo };
  const stage: NextTarget = { kind: "stage", step: open.id };

  if (FROM_LEAD.has(open.id) && f.lead?.waits && o.oneSignIn !== true) {
    return { ...base, phase: "approve", text: "Approve your lead", target: { kind: "lead", area: f.lead.area } };
  }
  const helperWorks = (h: { id: string; title: string }): NextLine =>
    ({ ...base, phase: "helper-works", text: `Your lead started a helper: ${h.title}`, target: { kind: "agent", id: h.id } });
  // The ask: one place to send, the card of the step (the server sends it: mission.ts). A helper
  // at work does not end the step (no ticket yet): the line names it.
  if (open.id === "agent") {
    if (f.helper) return helperWorks(f.helper);
    if (m && MISSION_AT_WORK.has(m.state)) return { ...base, phase: "helper-works", text: LEAD_MAKES_PAGE, target: stage };
    return { ...base, phase: "first-task", text: open.title, target: stage };
  }
  if (open.id === "merge") {
    if (f.ticket) {
      const text = f.ticket.kind === "pin" ? "Your page is ready · Pin" : "Your helper sent a ticket · Answer";
      return { ...base, phase: "ticket-waits", text, target: { kind: "ticket", id: f.ticket.id } };
    }
    if (f.helper) return helperWorks(f.helper);
  }
  return { ...base, phase: "step", text: open.title, target: stage };
}
