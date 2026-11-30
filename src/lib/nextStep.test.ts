import { describe, it, expect } from "vitest";
import { lineChange, END_TEXT } from "./nextStep";
import type { NextLine } from "../../server/setup/next";
import type { StepStatus } from "../../server/setup/steps";

const line = (step: NextLine["step"], text: string): NextLine =>
  ({ step, phase: "step", text, target: { kind: "stage", step }, repo: null });
const st = (id: StepStatus["id"], state: StepStatus["state"], text: string): StepStatus =>
  ({ id, title: id, why: "", optional: false, state, text });

describe("lineChange", () => {
  it("shows the next line for the same step", () => {
    const a = line("github", "Connect GitHub");
    expect(lineChange(a, { ...a, text: "Connect GitHub now" }, [st("github", "todo", "x")])).toEqual({ show: "next", text: "Connect GitHub now" });
  });
  it("shows the next line when there was no line before", () => {
    expect(lineChange(null, line("github", "Connect GitHub"), [])).toEqual({ show: "next", text: "Connect GitHub" });
  });
  it("shows the done line when the step moved and the old step is done", () => {
    const steps = [st("github", "done", "Connected as ada"), st("repo", "todo", "Pick a repo")];
    expect(lineChange(line("github", "Connect GitHub"), line("repo", "Pick a repo"), steps)).toEqual({ show: "done", text: "✓ Connected as ada" });
  });
  it("shows the next line when the step moved but the old step is not done", () => {
    const steps = [st("github", "todo", "x"), st("repo", "todo", "y")];
    expect(lineChange(line("github", "a"), line("repo", "b"), steps)).toEqual({ show: "next", text: "b" });
  });
  it("says the set-up is done when the last line goes away", () => {
    expect(lineChange(line("merge", "x"), null, [])).toEqual({ show: "done", text: END_TEXT });
  });
  it("shows nothing when there is no line before and none now", () => {
    expect(lineChange(null, null, [])).toEqual({ show: "next", text: "" });
  });
});
