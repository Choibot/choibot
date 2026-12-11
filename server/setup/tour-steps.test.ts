// server/setup/tour-steps.test.ts — the first-run order of a console with a tour (design C1):
// the lead before the first helper, the lead's own sign-in in its card, and the old list of
// every other console, as it was. Also the three states of a Claude login read (design B5).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { consoleProbes } from "./probes.js";
import { ROOMS, TourStore } from "./tour.js";
import {
  ACCESS_HOSTED, ACCESS_TUNNEL, CLAUDE_UNCHECKED, HELPER_NONE, HELPER_PAGE, HELPER_PR, HELPER_STOPPED, HELPER_WAITS, HELPER_WORKS, LEAD_NEEDS_CLAUDE, LEAD_NONE, MERGE_TITLE_PR, MERGE_WAITS, NOT_CHECKED, ONE_SIGN_IN_NOTE, persistentNotReady, SIGNIN_UNCHECKED,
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
    leadAgents: async () => ({ started: 1, running: 1, waiting: 0, pullRequests: 0, tickets: 1, pins: 1 }),
    merged: async () => ({ count: 1 }),
    answered: async () => ({ count: 1 }),
    telegram: async () => ({ bot: "ok", account: true, tested: true, name: null, tickets: true, master: true }),
    leads: async () => ({ on: true, live: 1 }),
    tourFacts: async () => ({ repo: null, lead: null, helper: null, ticket: null }),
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
    expect(tourOf("agent")).toMatchObject({ title: "Ask your lead for a page", needs: ["lead"] });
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
      leads: async () => ({ on: true, live: 0 }), leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0, tickets: 0, pins: 0 }), merged: async () => ({ count: 0 }), answered: async () => ({ count: 0 }),
    }), { steps: TOUR_STEPS });
    expect(by(steps, "lead")).toMatchObject({ state: "todo", text: LEAD_NONE });
    expect(by(steps, "agent")).toMatchObject({ state: "blocked", text: "First: Make your lead.", blockedBy: "lead" });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", text: "First: Ask your lead for a page.", blockedBy: "agent" });
  });

  it("the lead waits for a repo and for Claude", async () => {
    const none = { leads: async () => ({ on: true, live: 0 }) };
    expect(await tour("lead", { ...none, repos: async () => ({ onBox: 0, canPush: null, local: 0, firstLocal: null }) })).toMatchObject({ state: "blocked", text: "First: Pick a repo." });
    expect(await tour("lead", { ...none, claude: async () => ({ installed: true, loggedIn: false }) })).toMatchObject({ state: "blocked", text: "First: Sign in to Claude." });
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
    expect(await tour("lead", { persistentLogin: async () => ({ wanted: true, ready: false, loggedIn: false, waits: [] }) })).toMatchObject({ state: "todo", text: persistentNotReady() });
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

// The real probes of a console with one area "shop" and its lead (probes.ts consoleProbes).
const LEAD_REC = { id: "lead-shop", kind: "lead", area: "shop", status: "idle", createdAt: 0 } as AgentRecord;
const AREAS = { shop: { repos: ["shop"], leadId: "lead-shop" } };
function realProbes(records: AgentRecord[], items: QueueItem[]) {
  return consoleProbes({
    env: {}, agents: { list: async () => records, exists: async (id) => records.some((r) => r.id === id) },
    chief: { problem: null, devices: { list: async () => [] }, queue: { list: async () => items } },
    areas: { read: async () => AREAS },
    bot: async () => ({ ok: true as const, username: "b", name: "B" }),
  });
}

// The lead's helpers, as the probe reads them (a ticket = a pin or pull request ticket on record).
const la = (o: Partial<{ started: number; running: number; waiting: number; pullRequests: number; tickets: number; pins: number }> = {}) =>
  ({ leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0, tickets: 0, pins: 0, ...o }) });

describe("the helper that the lead starts (S8: a ticket ends it)", () => {
  it("a pin ticket ends it with the page text; a pull request ticket ends it with today's text", async () => {
    expect(await tour("agent", la({ started: 1, running: 1, tickets: 1, pins: 1 }))).toMatchObject({ state: "done", text: HELPER_PAGE });
    expect(await tour("agent", la({ started: 1, pullRequests: 1, tickets: 1 }))).toMatchObject({ state: "done", text: HELPER_PR });
  });

  it("a running helper does not end it", async () => {
    expect(await tour("agent", la({ started: 1, running: 1 }))).toMatchObject({ state: "todo", text: HELPER_WORKS });
    expect(HELPER_WORKS).toBe("Your lead's helper is at work.");
  });

  it("a withdrawn pin ticket (its helper is gone, no answer) does not end it: the real probes count no ticket (review G)", async () => {
    const real = realProbes([LEAD_REC, { id: "h1", kind: "worker", spawnedBy: "lead-shop", status: "idle", createdAt: 1 } as unknown as AgentRecord], [
      { id: "t1", agentId: "h1", kind: "question", pin: { widget: "last-changes" }, status: "withdrawn", lastError: "agent-gone", createdAt: 2 } as QueueItem,
    ]);
    expect(await real.leadAgents()).toMatchObject({ started: 1, tickets: 0, pins: 0 });
    expect(await tour("agent", { leadAgents: real.leadAgents })).toMatchObject({ state: "todo", text: HELPER_STOPPED });
  });

  it("a pull request ticket of the lead itself does not end it: only a helper's ticket counts (review B)", async () => {
    const real = realProbes([LEAD_REC], [{ id: "t1", agentId: "lead-shop", kind: "pr", status: "open", createdAt: 2 } as QueueItem]);
    expect(await real.leadAgents()).toMatchObject({ started: 0, pullRequests: 0, tickets: 0 });
    const steps = await runSteps(good({ leadAgents: real.leadAgents, answered: real.answered, merged: async () => ({ count: 0 }) }), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "todo", text: HELPER_NONE });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", blockedBy: "agent" });
    // The old list keeps its own step "agent" and its words.
    expect(await old("agent", { agents: async () => ({ started: 0, running: 0, pullRequests: 1, tickets: true }) })).toMatchObject({ state: "done", text: "Started" });
  });

  it("counts only the helpers of a lead: an agent the user started is not the lead's helper", async () => {
    const s = await tour("agent", { agents: async () => ({ started: 1, running: 1, pullRequests: 1, tickets: true }), ...la() });
    expect(s).toMatchObject({ state: "todo", text: HELPER_NONE });
  });

  it("a helper that waits for a Claude login says so: not 'stopped'", async () => {
    expect(await tour("agent", la({ started: 1, waiting: 1 }))).toMatchObject({ state: "todo", text: HELPER_WAITS });
  });

  it("goes in order: a step with an open need is never done in the tour, also when its check passes", async () => {
    const noLead = { leads: async () => ({ on: true, live: 0 }) };
    expect(await tour("agent", { ...noLead, ...la() })).toMatchObject({ state: "blocked", blockedBy: "lead" });
    // A ticket is there, but the lead is not done: blocked, and so is each step after that needs it.
    const steps = await runSteps(good(noLead), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "blocked", blockedBy: "lead" });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", blockedBy: "agent" });
    // The list of every other console is as it was: a passing check is done.
    const noClaude = { claude: async () => ({ installed: true, loggedIn: false }) };
    expect(await old("agent", noClaude)).toMatchObject({ state: "done" });
  });
});

describe("the old mission (a pull request ticket of a lead's helper, no mission record)", () => {
  it("S8 is done on the pull request ticket; S9 waits for the answer, then is done on the merge", async () => {
    const pr = la({ started: 1, pullRequests: 1, tickets: 1 });
    const steps = await runSteps(good({ ...pr, merged: async () => ({ count: 0 }), answered: async () => ({ count: 0 }) }), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "done", text: HELPER_PR });
    expect(by(steps, "merge")).toMatchObject({ state: "todo", text: MERGE_WAITS });
    expect(await tour("merge", { ...pr, merged: async () => ({ count: 1 }), answered: async () => ({ count: 1 }) })).toMatchObject({ state: "done", text: "Answered" });
  });
});

// The tour's end on record (tour.json `ended`, tour.ts TourStore.ended): the facts of S8 and S9
// expire (the ticket and the helper record are deleted, the lead is removed), the two rows do not.
describe("the end of the tour on record: S8 and S9 stay done", () => {
  const gone = { ...la(), answered: async () => ({ count: 0 }), merged: async () => ({ count: 0 }), leads: async () => ({ on: true, live: 0 }) };

  it("with the ticket, the helper and the lead gone: S8 and S9 done with a neutral done text; the lead row follows its facts", async () => {
    const steps = await runSteps(good(gone), { steps: TOUR_STEPS, ended: true });
    expect(by(steps, "lead")).toMatchObject({ state: "todo", text: LEAD_NONE });
    expect(by(steps, "agent")).toMatchObject({ state: "done", text: HELPER_PR });
    expect(by(steps, "merge")).toMatchObject({ state: "done", text: "Answered" });
  });

  it("each row keeps its normal done text while its facts are there; a check that does not run is done too", async () => {
    const steps = await runSteps(good(), { steps: TOUR_STEPS, ended: true });
    expect(by(steps, "agent")).toMatchObject({ state: "done", text: HELPER_PAGE });
    expect(by(steps, "merge")).toMatchObject({ state: "done", text: "Answered" });
    const fail = async (): Promise<never> => { throw new Error("no queue"); };
    const errors: string[] = [];
    const broken = await runSteps(good({ leadAgents: fail, answered: fail }), { steps: TOUR_STEPS, ended: true, onError: (id) => errors.push(id) });
    expect(by(broken, "agent")).toMatchObject({ state: "done", text: HELPER_PR });
    expect(by(broken, "merge")).toMatchObject({ state: "done", text: "Answered" });
    expect(errors).toEqual(["agent", "merge"]);
  });

  it("with no end on record the facts decide as before; the old list never keeps an end", async () => {
    const steps = await runSteps(good(gone), { steps: TOUR_STEPS });
    expect(by(steps, "agent")).toMatchObject({ state: "blocked", blockedBy: "lead" });
    expect(by(steps, "merge")).toMatchObject({ state: "blocked", blockedBy: "agent" });
    const oldList = await runSteps(good(gone), { ended: true });
    expect(by(oldList, "merge").state).not.toBe("done");
  });
});

// The chain of the console: the tickets in the Queue → the probes (probes.ts) → the checks of the
// tour → the rooms of the tour store (tour.ts). Review focus 5 (a pin ticket answered "No") and 6
// (a console in the old mission: a pull request ticket, no mission record).
describe("the first mission from its ticket to the rooms", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "setup-mission-chain-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const helper = { id: "h1", spawnedBy: "lead-shop" } as AgentRecord;
  const ticket = (o: Partial<QueueItem>): QueueItem => ({ id: "t1", agentId: "h1", kind: "question", status: "open", createdAt: 1, ...o }) as QueueItem;
  const pin = (o: Partial<QueueItem> = {}): QueueItem => ticket({ pin: { widget: "last-changes" }, ...o } as Partial<QueueItem>);
  const answer = (value: string) => ({ status: "answered", answer: { value } as QueueItem["answer"] }) as Partial<QueueItem>;
  async function chain(items: QueueItem[]) {
    const real = realProbes([LEAD_REC, helper], items);
    const steps = await runSteps(good({ leadAgents: real.leadAgents, answered: real.answered, merged: async () => ({ count: 0 }) }), { steps: TOUR_STEPS });
    const store = new TourStore({
      file: join(dir, "tour.json"), eligible: true, existing: async () => false, now: () => 1, log: () => {},
      ticketWaits: async () => items.some((i) => i.status === "open" && (i.kind === "pr" || i.pin !== undefined)),
      helperExists: async () => true,
    });
    await store.observe(steps);
    return { agent: by(steps, "agent"), merge: by(steps, "merge"), steps, view: await store.view() };
  }

  it("focus 5: the pin ticket waits, then \"No\" ends S9 as \"Pin\" does: every room opens and no text says pinned", async () => {
    const waits = await chain([pin()]);
    expect(waits.agent).toMatchObject({ state: "done", text: HELPER_PAGE });
    expect(waits.merge).toMatchObject({ state: "todo", text: MERGE_WAITS });
    expect(waits.view.rooms).toEqual(expect.arrayContaining(["agents", "queue"]));
    expect(waits.view.rooms).not.toEqual([...ROOMS]);
    rmSync(join(dir, "tour.json"), { force: true });
    for (const value of ["no", "pin"]) {
      const end = await chain([pin(answer(value))]);
      expect(end.agent, value).toMatchObject({ state: "done", text: HELPER_PAGE });
      expect(end.merge, value).toMatchObject({ state: "done", text: "Answered" });
      expect(end.view.rooms, value).toEqual([...ROOMS]);
      if (value === "no") for (const st of end.steps) expect(`${st.title} ${st.text}`, st.id).not.toMatch(/pinned/i);
      rmSync(join(dir, "tour.json"), { force: true });
    }
  });

  it("focus 6: the old mission works as before: S8 done on the pull request ticket, the Queue opens, S9 done on the merge, every room", async () => {
    const waits = await chain([ticket({ kind: "pr" })]);
    expect(waits.agent).toMatchObject({ state: "done", text: HELPER_PR });
    expect(waits.merge).toMatchObject({ state: "todo", text: MERGE_WAITS });
    expect(waits.view.rooms).toEqual(expect.arrayContaining(["agents", "queue"]));
    expect(waits.view.rooms).not.toEqual([...ROOMS]);
    const merged = await chain([ticket({ kind: "pr", status: "withdrawn", lastError: "merged" } as Partial<QueueItem>)]);
    expect(merged.agent).toMatchObject({ state: "done", text: HELPER_PR });
    expect(merged.merge).toMatchObject({ state: "done", text: "Answered" });
    expect(merged.view.rooms).toEqual([...ROOMS]);
  });
});

describe("a Claude login read that failed (three states)", () => {
  const failed = { claude: async () => ({ installed: true, loggedIn: false, unknown: true }) };

  it("reads as 'could not check', never as 'not signed in', in both lists", async () => {
    for (const s of [await old("claude", failed), await tour("claude", failed)]) {
      expect(s).toMatchObject({ state: "todo", text: CLAUDE_UNCHECKED });
      expect(s.text).not.toMatch(/not signed in/);
    }
  });

  it("a known sign-out still reads as not signed in; a missing program comes first", async () => {
    expect(await old("claude", { claude: async () => ({ installed: true, loggedIn: false }) })).toMatchObject({ text: "Claude is not signed in on your server." });
    expect(await old("claude", { claude: async () => ({ installed: false, loggedIn: false, unknown: true }) })).toMatchObject({ text: "The Claude program is not on your server." });
  });

  it("the row of the second sign-in: a failed read is not a sign-out", async () => {
    expect(await old("persistent", { persistentLogin: async () => ({ wanted: true, ready: true, loggedIn: false, waits: [], unknown: true }) })).toMatchObject({ state: "todo", text: SIGNIN_UNCHECKED });
  });
});

describe("tour copy and step 9 (round 3)", () => {
  it("the tour has its own claude and merge steps; the old list keeps its words", () => {
    expect(tourOf("claude").why).toBe("Your lead and your helpers work with your Claude plan.");
    expect(tourOf("merge")).toMatchObject({ id: "merge", title: "Pin your first page", why: "Pin the page to keep it in your sidebar.", needs: ["agent"] });
    expect(tourOf("agent")).toMatchObject({ title: "Ask your lead for a page", why: "A helper of your lead makes the page." });
    // The card of a pull request ticket (a task of the person's own, or the old mission) keeps today's title.
    expect(MERGE_TITLE_PR).toBe("Answer your first ticket");
    expect(stepOf("claude")).toMatchObject({ title: "Sign in to Claude", why: "Your agents work with your Claude plan." });
    expect(stepOf("merge")).toMatchObject({ title: "Merge the first PR", why: "Read what your agent did, then merge it here." });
    expect(stepOf("access").title).toMatch(/from your devices$/);
  });

  it("the merge step is done by an answer, not by a merge", async () => {
    expect(await tour("merge", { answered: async () => ({ count: 0 }), merged: async () => ({ count: 3 }) }))
      .toMatchObject({ state: "todo", text: "Your first ticket waits for your answer." });
    expect(await tour("merge", { answered: async () => ({ count: 1 }) })).toMatchObject({ state: "done", text: "Answered" });
    // A pin ticket answered "No" ends it as "Pin" does (the probe counts both): no text says "pinned".
    const no = await tour("merge", { ...la({ started: 1, tickets: 1, pins: 1 }), answered: async () => ({ count: 1 }) });
    expect(no).toMatchObject({ state: "done", text: "Answered" });
    expect(no.text).not.toMatch(/pinned/i);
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
  const NOT_IN = "Claude is not signed in on your server.";

  it("active: step claude done with both tokens and the status", async () => {
    // The agents' own login read is not the rule while active: the tokens and the chief's status are.
    const claude = vi.fn(async () => ({ installed: true, loggedIn: false }));
    for (const s of [await old("claude", { ...active(), claude }), await tour("claude", { ...active(), claude })]) {
      expect(s).toMatchObject({ state: "done", text: "Signed in · your lead and your helpers" });
    }
    expect(ONE_SIGN_IN_NOTE).toBe("Signed in · your lead and your helpers");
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
      expect([LEAD_NEEDS_CLAUDE, persistentNotReady(), SIGNIN_UNCHECKED]).not.toContain(s.text);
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
    expect(await stepOf("claude").check({ claude: async () => ({ installed: true, loggedIn: true }) } as unknown as Probes)).toEqual({ done: true, note: "Signed in" });
  });
});
