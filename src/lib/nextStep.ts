// src/lib/nextStep.ts — what the next-step line shows when the server's line changes. Pure: the
// timers (2 s, 3 s, the fades) are in components/setup/NextStepLine.
import type { NextLine } from "../../server/setup/next";
import type { StepStatus } from "../../server/setup/steps";

export const DONE_FLASH_MS = 2000;
export const END_FLASH_MS = 3000;
export const FADE_MS = 200;
export const END_TEXT = "Set-up is done";

export type LineChange = { show: "next" | "done"; text: string };

// prev: the line before, next: the line now (both from GET /api/setup/steps), steps: the list
// of the same answer.
// - the same step, or a first line: show the next line;
// - the step moved and the old step is done now: "✓ <its done text>" (the next line follows);
// - the last line went away: "Set-up is done";
// - no line before and none now: nothing to show (empty text).
export function lineChange(prev: NextLine | null, next: NextLine | null, steps: StepStatus[]): LineChange {
  if (!next) return prev ? { show: "done", text: END_TEXT } : { show: "next", text: "" };
  if (prev && prev.step !== next.step) {
    const old = steps.find((s) => s.id === prev.step);
    if (old && old.state === "done") return { show: "done", text: `✓ ${old.text}` };
  }
  return { show: "next", text: next.text };
}
