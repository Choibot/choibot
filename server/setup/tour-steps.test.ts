// server/setup/tour-steps.test.ts — the first-run order of a console with a tour (design C1):
// the lead before the first helper, the lead's own sign-in in its card, and the old list of
// every other console, as it was. Also the three states of a Claude login read (design B5).
import { describe, expect, it, vi } from "vitest";
import {
  ACCESS_HOSTED, ACCESS_TUNNEL, CLAUDE_UNCHECKED, HELPER_NONE, HELPER_PR, HELPER_STOPPED, HELPER_WAITS, LEAD_NEEDS_CLAUDE, LEAD_NONE, NOT_CHECKED, ONE_SIGN_IN_NOTE, PERSISTENT_NOT_READY, SIGNIN_UNCHECKED,
  STEPS, TOUR_STEPS, runSteps, stepOf, stepsFor,
  type BoxFacts, type OneSignInFacts, type Probes, type Step, type StepId, type StepStatus,
} from "./steps.js";

const BOX: BoxFacts = {
  linux: true, node: "22.11.0", userServices: true, missingTools: [], checkout: true, settings: true,
  queue: true, staysOn: true, unknownFailures: 0, service: "running", answers: true,
};

// A console where every step of both lists is done.
function good(over: Partial<Probes> = {}): Probes {
  return {
    box: async () => BOX,
    claude: async () => ({ installed: true, loggedIn: true }),
    access: async () => ({ state: "ready" }),
    github: async () => ({ installed: true, login: "ada-dev", commitName: true }),
    repos: async () => ({ onBox: 1, canPush: "shop", local: 0, firstLocal: null }),
    devices: async () => ({ pairing: true, count: 2 }),
    agents: async () => ({ started: 1, running: 1, pullRequests: 1, tickets: true }),
    leadAgents: async () => ({ started: 1, running: 1, waiting: 0, pullRequests: 0 }),
    merged: async () => ({ count: 1 }),
    answered: async () => ({ count: 1 }),
    telegram: async () => ({ bot: "ok", account: true, tested: true, name: null, tickets: true, master: true }),
    leads: async () => ({ on: true, live: 1 }),
    tourFacts: async () => ({ repo: null, lead: null, helper: null, ticket: null, readme: false }),
    persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: true, waits: [] }),
    ...over,
  };
}
const by = (steps: StepStatus[], id: StepId): StepStatus => steps.find((s) => s.id === id)!;
const tour = async (id: StepId, over: Partial<Probes>): Promise<StepStatus> => by(await runSteps(good(over), { steps: TOUR_STEPS }), id);
const old = async (id: StepId, over: Partial<Probes>): Promise<StepStatus> => by(await runSteps(good(over)), id);
const tourOf = (id: StepId): Step => TOUR_STEPS.find((s) => s.id === id)!;

describe("the tour order", () => {
  it("makes the lead before the first helper; the lead and the helper are required; no row for the second sign-in", () => {
    expect(TOUR_STEPS.map((s) => s.id)).toEqual([
      "install", "claude", "access", "pair", "github", "repo", "lead", "agent", "merge", "phone", "telegram",
    ]);
    expect(TOUR_STEPS.filter((s) => s.optional).map((s) => s.id)).toEqual(["phone", "telegram"]);
    expect(tourOf("lead")).toMatchObject({ title: "Make your lead", needs: ["repo", "claude"] });
    expect(tourOf("lead").optional).toBeUndefined();
    expect(tourOf("agent")).toMatchObject({ title: "Give your lead a first task", needs: ["lead"] });
  });

  it("needs only steps that come earlier, in both lists", () => {
    for (const list of [STEPS, TOUR_STEPS]) {
      list.forEach((s, i) => {
        for (const n of s.needs ?? []) expect(list.findIndex((x) => x.id === n), `${s.id} needs ${n}`).toBeLessThan(i);
      });
    }
  });

  it("keeps each step that does not change as the same object, and every id once", () => {
    for (const id of ["install", "access", "pair", "github", "repo", "phone", "telegram"] as StepId[]) {
      expect(tourOf(id), id).toBe(stepOf(id));
    }
    expect(new Set(TOUR_STEPS.map((s) => s.id)).size).toBe(TOUR_STEPS.length);
    expect(new Set(TOUR_STEPS.map((s) => s.completes.name)).size).toBe(TOUR_STEPS.length);
    for (const s of TOUR_STEPS) expect(s.why, s.id).toMatch(/^[A-Z][^\n]*\.$/);
  });

  it("is only for a console with a tour: every other console keeps the old list, as it was", () => {
    expect(stepsFor(false)).toBe(STEPS);
    expect(stepsFor(true)).toBe(TOUR_STEPS);
    expect(STEPS.map((s) => s.id)).toEqual([
      "install", "claude", "access", "pair", "github", "repo", "agent", "merge", "phone", "telegram", "lead", "persistent",
    ]);
    expect(stepOf("lead")).toMatchObject({ title: "A lead for your repo", optional: true, needs: ["repo"] });
    expect(stepOf("agent")).toMatchObject({ title: "Start the first agent", needs: ["claude", "repo"] });
  });

  it("the old list does not read the probe of the lead's helpers", async () => {
    const steps = await runSteps(good({ leadAgents: undefined }));
    expect(steps.map((s) => s.text)).not.toContain(NOT_CHECKED);
    expect(by(steps, "agent").state).toBe("done");
  });

  it("a step that waits names the step of the tour to do first, with its tour title", async () => {
    const steps = await runSteps(good({
      leads: async () => ({ on: true, live: 0 }), leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0 }), merged: async () => ({ count: 0 }), answered: async () => ({ count: 0 }),
    }), { steps: TOUR_STEPS });
    expect(by(steps, "lead")).toMatchObject({ state: "todo", text: LEAD_NONE });
    expect(by(steps, "agent")).toMatchObject({ state: "blocked", text: "First: Make your lead.", blockedBy: "lead" });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", text: "First: Give your lead a first task.", blockedBy: "agent" });
  });

  it("the lead waits for a repo and for Claude", async () => {
    const none = { leads: async () => ({ on: true, live: 0 }) };
    expect(await tour("lead", { ...none, repos: async () => ({ onBox: 0, canPush: null, local: 0, firstLocal: null }) })).toMatchObject({ state: "blocked", text: "First: Pick a repo." });
    expect(await tour("lead", { ...none, claude: async () => ({ installed: true, loggedIn: false }) })).toMatchObject({ state: "blocked", text: "First: Log in to Claude." });
  });
});

describe("the lead card (two sign-ins)", () => {
  it("is done when a lead runs and the lead's sign-in is there", async () => {
    expect(await tour("lead", {})).toMatchObject({ state: "done", text: "1 lead at work" });
  });

  it("asks for the lead first, then for its sign-in", async () => {
    const out = { wanted: true, ready: true, loggedIn: false, waits: ["lead-shop"] };
    expect(await tour("lead", { leads: async () => ({ on: true, live: 0 }), persistentLogin: async () => out })).toMatchObject({ state: "todo", text: LEAD_NONE });
    expect(await tour("lead", { persistentLogin: async () => out })).toMatchObject({ state: "todo", text: LEAD_NEEDS_CLAUDE });
  });

  it("a server that is not ready for the sign-in gets the fix, and no sign-in", async () => {
    expect(await tour("lead", { persistentLogin: async () => ({ wanted: true, ready: false, loggedIn: false, waits: [] }) })).toMatchObject({ state: "todo", text: PERSISTENT_NOT_READY });
  });

  it("a read of the sign-in that failed is not a sign-out", async () => {
    expect(await tour("lead", { persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: false, waits: [], unknown: true }) })).toMatchObject({ state: "todo", text: SIGNIN_UNCHECKED });
  });

  it("with no second sign-in (basic protection, or no reader of it) the lead alone is enough", async () => {
    expect(await tour("lead", { persistentLogin: async () => ({ wanted: false, ready: false, loggedIn: false, waits: [] }) })).toMatchObject({ state: "done" });
    expect(await tour("lead", { persistentLogin: undefined })).toMatchObject({ state: "done" });
  });

  it("leads that are off say so", async () => {
    expect(await tour("lead", { leads: async () => ({ on: false, live: 0 }) })).toMatchObject({ state: "todo", text: "Leads are off on this console." });
  });
});

describe("the helper that the lead starts", () => {
  it("is done when it runs, or when its pull request is on record", async () => {
    expect(await tour("agent", {})).toMatchObject({ state: "done", text: "1 helper at work" });
    expect(await tour("agent", { leadAgents: async () => ({ started: 1, running: 0, waiting: 0, pullRequests: 1 }) })).toMatchObject({ state: "done", text: HELPER_PR });
  });

  it("a lead that does the task alone and opens the pull request (no helper): the step is done and the merge is the turn (lead review N2 of #186)", async () => {
    const steps = await runSteps(good({
      leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 1 }),
      merged: async () => ({ count: 0 }), answered: async () => ({ count: 0 }),
    }), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "done", text: HELPER_PR });
    expect(by(steps, "merge")).toMatchObject({ state: "todo" });
    // The old list keeps its own step "agent" and its words.
    expect(await old("agent", { agents: async () => ({ started: 0, running: 0, pullRequests: 1, tickets: true }) })).toMatchObject({ state: "done", text: "Started" });
  });

  it("counts only the helpers of a lead: an agent the user started is not the lead's helper", async () => {
    const s = await tour("agent", {
      agents: async () => ({ started: 1, running: 1, pullRequests: 1, tickets: true }),
      leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0 }),
    });
    expect(s).toMatchObject({ state: "todo", text: HELPER_NONE });
  });

  it("a helper that stopped with no pull request leaves the step open", async () => {
    expect(await tour("agent", { leadAgents: async () => ({ started: 1, running: 0, waiting: 0, pullRequests: 0 }) })).toMatchObject({ state: "todo", text: HELPER_STOPPED });
  });

  it("a helper that waits for a Claude login says so: not 'stopped'", async () => {
    expect(await tour("agent", { leadAgents: async () => ({ started: 1, running: 0, waiting: 1, pullRequests: 0 }) })).toMatchObject({ state: "todo", text: HELPER_WAITS });
  });

  it("goes in order: a step with an open need is never done in the tour, also when its check passes", async () => {
    const noLead = { leads: async () => ({ on: true, live: 0 }) };
    expect(await tour("agent", { ...noLead, leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0 }) })).toMatchObject({ state: "blocked", blockedBy: "lead" });
    // A helper runs, but the lead is not done: blocked, and so is each step after that needs it.
    const steps = await runSteps(good(noLead), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "blocked", blockedBy: "lead" });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", blockedBy: "agent" });
    // The list of every other console is as it was: a passing check is done.
    const noClaude = { claude: async () => ({ installed: true, loggedIn: false }) };
    expect(await old("agent", noClaude)).toMatchObject({ state: "done" });
  });
});

describe("a Claude login read that failed (three states)", () => {
  const failed = { claude: async () => ({ installed: true, loggedIn: false, unknown: true }) };

  it("reads as 'could not check', never as 'not logged in', in both lists", async () => {
    for (const s of [await old("claude", failed), await tour("claude", failed)]) {
      expect(s).toMatchObject({ state: "todo", text: CLAUDE_UNCHECKED });
      expect(s.text).not.toMatch(/not logged in/);
    }
  });

  it("a known sign-out still reads as not logged in; a missing program comes first", async () => {
    expect(await old("claude", { claude: async () => ({ installed: true, loggedIn: false }) })).toMatchObject({ text: "Claude is not logged in on your server." });
    expect(await old("claude", { claude: async () => ({ installed: false, loggedIn: false, unknown: true }) })).toMatchObject({ text: "The Claude program is not on your server." });
  });

  it("the row of the second sign-in: a failed read is not a sign-out", async () => {
    expect(await old("persistent", { persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: false, waits: [], unknown: true }) })).toMatchObject({ state: "todo", text: SIGNIN_UNCHECKED });
  });
});

describe("tour copy and step 9 (round 3)", () => {
  it("the tour has its own claude and merge steps; the old list keeps its words", () => {
    expect(tourOf("claude").why).toBe("Your lead and your helpers work with your Claude plan.");
    expect(tourOf("merge")).toMatchObject({ id: "merge", title: "Answer your first ticket", needs: ["agent"] });
    expect(tourOf("agent")).toMatchObject({ title: "Give your lead a first task", why: "Your lead gives the task to a helper." });
    expect(stepOf("claude")).toMatchObject({ title: "Log in to Claude", why: "Your agents work with your Claude plan." });
    expect(stepOf("merge")).toMatchObject({ title: "Merge the first PR", why: "Read what your agent did, then merge it here." });
    expect(stepOf("access").title).toMatch(/from your devices$/);
  });

  it("the merge step is done by an answer, not by a merge", async () => {
    expect(await tour("merge", { answered: async () => ({ count: 0 }), merged: async () => ({ count: 3 }) }))
      .toMatchObject({ state: "todo", text: "Your first ticket waits for your answer." });
    expect(await tour("merge", { answered: async () => ({ count: 1 }) })).toMatchObject({ state: "done", text: "Answered" });
  });

  it("the texts of the lead and helper steps", () => {
    expect(LEAD_NEEDS_CLAUDE).toBe("Your lead needs one more approval. Same plan.");
    expect(HELPER_PR).toBe("The helper sent its change.");
  });

  it("access: hosted is done with its own text, never the tunnel text", async () => {
    const r = await tour("access", { access: async () => ({ state: "none", hosted: true }), devices: async () => ({ pairing: true, count: 3 }) });
    expect(r).toMatchObject({ state: "done", text: ACCESS_HOSTED });
    expect(r.text).not.toBe(ACCESS_TUNNEL);
    expect(ACCESS_HOSTED).toBe("Opens at your web address");
  });
});

describe("one sign-in for your lead and your helpers (piece S)", () => {
  const ALL = { active: true, agent: true, chief: true, chiefLoggedIn: true } as const;
  const active = (over: Partial<Extract<OneSignInFacts, { active: true }>> = {}) => ({ oneSignIn: async (): Promise<OneSignInFacts> => ({ ...ALL, ...over }) });
  const NOT_IN = "Claude is not logged in on your server.";

  it("active: step claude done with both tokens and the status", async () => {
    // The agents' own login read is not the rule while active: the tokens and the chief's status are.
    const claude = vi.fn(async () => ({ installed: true, loggedIn: false }));
    for (const s of [await old("claude", { ...active(), claude }), await tour("claude", { ...active(), claude })]) {
      expect(s).toMatchObject({ state: "done", text: "Logged in · your lead and your helpers" });
    }
    expect(ONE_SIGN_IN_NOTE).toBe("Logged in · your lead and your helpers");
    expect(claude).not.toHaveBeenCalled();
  });

  it("active: one token missing → not done", async () => {
    for (const over of [{ agent: false }, { chief: false }, { agent: false, chief: false }, { agent: false, chief: null }, { chief: false, agent: null }]) {
      expect(await old("claude", active(over)), JSON.stringify(over)).toMatchObject({ state: "todo", text: NOT_IN });
    }
    // Both tokens set, but the chief's own status says no login.
    expect(await old("claude", active({ chiefLoggedIn: false }))).toMatchObject({ state: "todo", text: NOT_IN });
  });

  it("active: no answer → Could not check", async () => {
    for (const over of [{ agent: null }, { chief: null }, { agent: null, chief: null }, { chiefLoggedIn: null }]) {
      const s = await tour("claude", active(over));
      expect(s, JSON.stringify(over)).toMatchObject({ state: "todo", text: CLAUDE_UNCHECKED });
    }
  });

  it("active: persistent is not here", async () => {
    const persistentLogin = vi.fn(async () => ({ wanted: true, ready: false, loggedIn: false, waits: ["lead-shop"] }));
    const steps = await runSteps(good({ ...active(), persistentLogin }));
    expect(steps.map((s) => s.id)).not.toContain("persistent");
    expect(persistentLogin).not.toHaveBeenCalled();
  });

  it("active: the lead step has no second approval", async () => {
    const reads = [
      { wanted: true, ready: true, loggedIn: false, waits: ["lead-shop"] },
      { wanted: true, ready: false, loggedIn: false, waits: [] },
      { wanted: true, ready: true, loggedIn: false, waits: [], unknown: true as const },
    ];
    for (const r of reads) {
      const persistentLogin = vi.fn(async () => r);
      const s = await tour("lead", { ...active(), persistentLogin });
      expect(s).toMatchObject({ state: "done", text: "1 lead at work" });
      expect([LEAD_NEEDS_CLAUDE, PERSISTENT_NOT_READY, SIGNIN_UNCHECKED]).not.toContain(s.text);
      expect(persistentLogin).not.toHaveBeenCalled();
    }
    // The lead row still reads the leads.
    expect(await tour("lead", { ...active(), leads: async () => ({ on: true, live: 0 }) })).toMatchObject({ state: "todo", text: LEAD_NONE });
  });

  it("not active: today's rows", async () => {
    const off = { oneSignIn: async (): Promise<OneSignInFacts> => ({ active: false }) };
    const cases: Partial<Probes>[] = [
      {},
      { claude: async () => ({ installed: true, loggedIn: false }) },
      { claude: async () => ({ installed: true, loggedIn: false, unknown: true }) },
      { persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: false, waits: ["lead-shop"] }) },
      { persistentLogin: async () => ({ wanted: true, ready: false, loggedIn: false, waits: [] }) },
      { persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: false, waits: [], unknown: true }) },
    ];
    for (const over of cases) {
      for (const steps of [STEPS, TOUR_STEPS]) {
        const today = await runSteps(good({ ...over, oneSignIn: undefined }), { steps });
        expect(await runSteps(good({ ...over, ...off }), { steps })).toEqual(today);
      }
    }
    // A caller of the check alone, with no such probe (the CLI: bin/lib/login.ts, repair.ts).
    expect(await stepOf("claude").check({ claude: async () => ({ installed: true, loggedIn: true }) } as unknown as Probes)).toEqual({ done: true, note: "Logged in" });
  });
});
