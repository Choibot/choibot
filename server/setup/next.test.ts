// server/setup/next.test.ts — the next line of the tour: a pure function of the steps and the facts.
import { describe, expect, it } from "vitest";
import { EXAMPLE_NO_README, EXAMPLE_README, EXAMPLE_TAIL, nextLine, type TourFacts } from "./next.js";
import { TOUR_STEPS, type StepId, type StepStatus } from "./steps.js";

const FACTS: TourFacts = { repo: "shop", lead: null, helper: null, ticket: null, readme: false };
// Every step done except the ones named.
function steps(open: StepId[]): StepStatus[] {
  return TOUR_STEPS.map((s) => ({
    id: s.id, title: s.title, why: s.why, optional: s.optional === true,
    state: open.includes(s.id) ? "todo" : "done", text: "",
  }));
}

describe("nextLine", () => {
  it("gives no line when every required step is done, and an open optional step never gives one", () => {
    expect(nextLine(steps([]), FACTS)).toBeNull();
    expect(nextLine(steps(["phone", "telegram"]), FACTS)).toBeNull();
  });

  it("a step before the lead: its title, aimed at its stage, with the repo", () => {
    expect(nextLine(steps(["github", "repo"]), FACTS)).toEqual({
      step: "github", phase: "step", text: "Connect GitHub", target: { kind: "stage", step: "github" }, repo: "shop",
    });
  });

  it("a lead that waits for its sign-in: approve, from the lead step on", () => {
    const f = { ...FACTS, lead: { area: "shop", waits: true } };
    for (const open of [["lead"], ["agent", "merge"], ["merge"]] as StepId[][]) {
      expect(nextLine(steps(open), f)).toMatchObject({ phase: "approve", text: "Approve your lead", target: { kind: "lead", area: "shop" } });
    }
    expect(nextLine(steps(["repo"]), f)).toMatchObject({ phase: "step" });
  });

  it("the lead step is open and no lead waits: make your lead", () => {
    expect(nextLine(steps(["lead", "agent", "merge"]), FACTS)).toMatchObject({
      step: "lead", phase: "step", text: "Make your lead", target: { kind: "stage", step: "lead" },
    });
  });

  it("the first task: the whole example, by the readme", () => {
    const lead = { area: "shop", waits: false };
    const no = nextLine(steps(["agent", "merge"]), { ...FACTS, lead });
    expect(no).toMatchObject({ phase: "first-task", text: "Give your lead a first task", target: { kind: "lead", area: "shop" } });
    expect(no?.example).toBe(`${EXAMPLE_NO_README}\n\n${EXAMPLE_TAIL}`);
    expect(nextLine(steps(["agent", "merge"]), { ...FACTS, lead, readme: true })?.example).toBe(`${EXAMPLE_README}\n\n${EXAMPLE_TAIL}`);
    expect(nextLine(steps(["agent", "merge"]), FACTS)?.target).toEqual({ kind: "stage", step: "agent" });
  });

  it("the merge step: a ticket first, then a working helper, else the step", () => {
    const helper = { id: "agent-1", title: "Write a README" };
    const ticket = { id: "t1" };
    expect(nextLine(steps(["merge"]), { ...FACTS, helper, ticket })).toMatchObject({
      phase: "ticket-waits", text: "Your helper sent a ticket · Answer", target: { kind: "ticket", id: "t1" },
    });
    expect(nextLine(steps(["merge"]), { ...FACTS, helper })).toMatchObject({
      phase: "helper-works", text: "Your lead started a helper: Write a README", target: { kind: "agent", id: "agent-1" },
    });
    expect(nextLine(steps(["merge"]), FACTS)).toMatchObject({ phase: "step", text: "Answer your first ticket", target: { kind: "stage", step: "merge" } });
  });
});

describe("one sign-in for your lead and your helpers (piece S)", () => {
  const waits = { ...FACTS, lead: { area: "shop", waits: true } };

  it("active: no Approve your lead", () => {
    const on = { oneSignIn: true };
    expect(nextLine(steps(["agent", "merge"]), waits, on)).toMatchObject({ phase: "first-task", text: "Give your lead a first task", target: { kind: "lead", area: "shop" } });
    expect(nextLine(steps(["merge"]), waits, on)).toMatchObject({ phase: "step", text: "Answer your first ticket", target: { kind: "stage", step: "merge" } });
    expect(nextLine(steps(["lead"]), waits, on)).toMatchObject({ phase: "step", text: "Make your lead", target: { kind: "stage", step: "lead" } });
    for (const open of [["lead"], ["agent", "merge"], ["merge"]] as StepId[][]) {
      expect(nextLine(steps(open), waits, on)?.phase, open.join()).not.toBe("approve");
      expect(nextLine(steps(open), waits, on)?.text, open.join()).not.toBe("Approve your lead");
    }
  });

  it("not active: today's line", () => {
    const helper = { id: "agent-1", title: "Write a README" };
    const facts: TourFacts[] = [
      FACTS, waits, { ...FACTS, lead: { area: "shop", waits: false } }, { ...waits, helper }, { ...waits, helper, ticket: { id: "t1" } }, { ...waits, readme: true },
    ];
    const opens: StepId[][] = [[], ["claude", "lead", "agent", "merge"], ["github", "repo"], ["lead"], ["agent", "merge"], ["merge"], ["phone"]];
    for (const f of facts) {
      for (const open of opens) {
        const today = nextLine(steps(open), f);
        expect(nextLine(steps(open), f, { oneSignIn: false }), open.join()).toEqual(today);
        expect(nextLine(steps(open), f, {}), open.join()).toEqual(today);
      }
    }
    expect(nextLine(steps(["agent", "merge"]), waits, { oneSignIn: false })).toMatchObject({ phase: "approve", text: "Approve your lead" });
  });
});
