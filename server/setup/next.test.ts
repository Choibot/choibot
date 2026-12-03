// server/setup/next.test.ts — the next line of the tour: a pure function of the steps and the facts.
import { describe, expect, it } from "vitest";
import type { MissionView } from "./mission.js";
import { missionAsk } from "./missionRecipe.js";
import { nextLine, type TourFacts } from "./next.js";
import { TOUR_STEPS, type StepId, type StepStatus } from "./steps.js";

const FACTS: TourFacts = { repo: "shop", lead: null, helper: null, ticket: null };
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

  it("the first task: the page ask for the repo, aimed at the stage of the step (one place to send)", () => {
    const lead = { area: "shop", waits: false };
    const line = nextLine(steps(["agent", "merge"]), { ...FACTS, lead });
    expect(line).toMatchObject({ phase: "first-task", text: "Ask your lead for a page", target: { kind: "stage", step: "agent" } });
    // The line names the repo; the ask is the card's (it reads the mission view), not the line's.
    expect(line).toMatchObject({ repo: "shop" });
    expect(line).not.toHaveProperty("example");
    expect(nextLine(steps(["agent", "merge"]), FACTS)?.target).toEqual({ kind: "stage", step: "agent" });
    expect(nextLine(steps(["agent", "merge"]), { ...FACTS, repo: null, lead })?.repo).toBeNull();
  });

  it("the first task while a helper of the lead works (a running helper does not end the step): the helper", () => {
    const helper = { id: "agent-1", title: "Last changes" };
    expect(nextLine(steps(["agent", "merge"]), { ...FACTS, lead: { area: "shop", waits: false }, helper })).toMatchObject({
      step: "agent", phase: "helper-works", text: "Your lead started a helper: Last changes", target: { kind: "agent", id: "agent-1" },
    });
  });

  it("the pin step: a ticket first (a page to pin, or a pull request to answer), then a working helper, else the step", () => {
    const helper = { id: "agent-1", title: "Write a README" };
    expect(nextLine(steps(["merge"]), { ...FACTS, helper, ticket: { id: "t1", kind: "pin" } })).toMatchObject({
      phase: "ticket-waits", text: "Your page is ready · Pin", target: { kind: "ticket", id: "t1" },
    });
    expect(nextLine(steps(["merge"]), { ...FACTS, helper, ticket: { id: "t2", kind: "pr" } })).toMatchObject({
      phase: "ticket-waits", text: "Your helper sent a ticket · Answer", target: { kind: "ticket", id: "t2" },
    });
    expect(nextLine(steps(["merge"]), { ...FACTS, helper })).toMatchObject({
      phase: "helper-works", text: "Your lead started a helper: Write a README", target: { kind: "agent", id: "agent-1" },
    });
    expect(nextLine(steps(["merge"]), FACTS)).toMatchObject({ phase: "step", text: "Pin your first page", target: { kind: "stage", step: "merge" } });
  });
});

describe("the line follows the mission view (review C)", () => {
  const lead = { area: "shop", waits: false };
  const view = (state: MissionView["state"], o: Partial<MissionView> = {}): MissionView =>
    ({ state, area: "api", repo: "api", ask: missionAsk("api"), tries: state === "ask" ? 0 : 1, ticket: null, ...o });

  it("ask: the repo comes from the mission view", () => {
    const line = nextLine(steps(["agent", "merge"]), { ...FACTS, lead }, { mission: view("ask") });
    expect(line).toMatchObject({ phase: "first-task", text: "Ask your lead for a page", repo: "api" });
    // A view with no repo: the facts' repo, as before.
    const none = nextLine(steps(["agent", "merge"]), { ...FACTS, lead }, { mission: view("ask", { repo: null, ask: null, area: null }) });
    expect(none).toMatchObject({ repo: "shop" });
  });

  it("sent, helper, waits: never 'Ask your lead for a page'; the helper when one runs, else a neutral line", () => {
    for (const state of ["sent", "helper", "waits"] as const) {
      const line = nextLine(steps(["agent", "merge"]), { ...FACTS, lead }, { mission: view(state) });
      expect(line, state).toMatchObject({ step: "agent", phase: "helper-works", text: "Your lead makes your page", target: { kind: "stage", step: "agent" }, repo: "api" });
      expect(line?.text, state).not.toBe("Ask your lead for a page");
    }
    const helper = { id: "agent-1", title: "Last changes" };
    expect(nextLine(steps(["agent", "merge"]), { ...FACTS, lead, helper }, { mission: view("helper") })).toMatchObject({
      phase: "helper-works", text: "Your lead started a helper: Last changes", target: { kind: "agent", id: "agent-1" },
    });
  });

  it("stopped: the step again (the card has Try again)", () => {
    expect(nextLine(steps(["agent", "merge"]), { ...FACTS, lead }, { mission: view("stopped") })).toMatchObject({ phase: "first-task", text: "Ask your lead for a page", repo: "api" });
  });
});

describe("one sign-in for your lead and your helpers (piece S)", () => {
  const waits = { ...FACTS, lead: { area: "shop", waits: true } };

  it("active: no Approve your lead", () => {
    const on = { oneSignIn: true };
    expect(nextLine(steps(["agent", "merge"]), waits, on)).toMatchObject({ phase: "first-task", text: "Ask your lead for a page", target: { kind: "stage", step: "agent" } });
    expect(nextLine(steps(["merge"]), waits, on)).toMatchObject({ phase: "step", text: "Pin your first page", target: { kind: "stage", step: "merge" } });
    expect(nextLine(steps(["lead"]), waits, on)).toMatchObject({ phase: "step", text: "Make your lead", target: { kind: "stage", step: "lead" } });
    for (const open of [["lead"], ["agent", "merge"], ["merge"]] as StepId[][]) {
      expect(nextLine(steps(open), waits, on)?.phase, open.join()).not.toBe("approve");
      expect(nextLine(steps(open), waits, on)?.text, open.join()).not.toBe("Approve your lead");
    }
  });

  it("not active: today's line", () => {
    const helper = { id: "agent-1", title: "Write a README" };
    const facts: TourFacts[] = [
      FACTS, waits, { ...FACTS, lead: { area: "shop", waits: false } }, { ...waits, helper }, { ...waits, helper, ticket: { id: "t1", kind: "pin" } }, { ...waits, ticket: { id: "t2", kind: "pr" } },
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
