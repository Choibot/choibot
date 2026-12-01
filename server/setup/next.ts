// server/setup/next.ts — the "next step" line of the tour: one line that says what the user does
// now. A pure function of the step list and a few facts of the console (probes.ts tourFacts), so
// a test runs it with plain values. It never marks a step done: the checks in steps.ts do that.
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
  // first-task only: the whole message to send to the lead.
  example?: string;
  // The repo of the set-up (for the one-press "Make my lead"), or null.
  repo: string | null;
};

export type TourFacts = {
  repo: string | null;
  lead: { area: string; waits: boolean } | null;
  helper: { id: string; title: string } | null;
  ticket: { id: string } | null;
  readme: boolean;
};

export const EXAMPLE_NO_README = "Write a short README for this repo: what it is for and how to start.";
export const EXAMPLE_README = "Read the code. Add a short 'How to run' part to the README.";
export const EXAMPLE_TAIL = "Give it to one helper, so I can watch it work.";

// The steps where the lead is already there: a lead that waits for its sign-in blocks all of them.
const FROM_LEAD = new Set<StepId>(["lead", "agent", "merge"]);

// oneSignIn: the one Claude sign-in is active (agents/onesignin.ts). The lead then has no approval
// of its own, so the line never says "Approve your lead".
export function nextLine(steps: StepStatus[], f: TourFacts, o: { oneSignIn?: boolean } = {}): NextLine | null {
  // The first required step that is not done. An optional step (phone, Telegram) never gives a line.
  const open = steps.find((s) => !s.optional && s.state !== "done");
  if (!open) return null;
  const base = { step: open.id, repo: f.repo };
  const stage: NextTarget = { kind: "stage", step: open.id };

  if (FROM_LEAD.has(open.id) && f.lead?.waits && o.oneSignIn !== true) {
    return { ...base, phase: "approve", text: "Approve your lead", target: { kind: "lead", area: f.lead.area } };
  }
  if (open.id === "agent") {
    return {
      ...base, phase: "first-task", text: open.title,
      target: f.lead ? { kind: "lead", area: f.lead.area } : stage,
      example: `${f.readme ? EXAMPLE_README : EXAMPLE_NO_README}\n\n${EXAMPLE_TAIL}`,
    };
  }
  if (open.id === "merge") {
    if (f.ticket) return { ...base, phase: "ticket-waits", text: "Your helper sent a ticket · Answer", target: { kind: "ticket", id: f.ticket.id } };
    if (f.helper) return { ...base, phase: "helper-works", text: `Your lead started a helper: ${f.helper.title}`, target: { kind: "agent", id: f.helper.id } };
  }
  return { ...base, phase: "step", text: open.title, target: stage };
}
