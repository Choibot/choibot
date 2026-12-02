// server/setup/api.test.ts — GET /api/setup/steps: the whole list with its state, kept for a
// few seconds, and nothing in the answer but plain words.
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_STATUS_LIMIT, consoleStepProbes, makesStale, registerSetupApi, STEPS_TTL_MS } from "./api.js";
import { CHECK_FAILED, CLAUDE_UNCHECKED, STEPS, TOUR_STEPS, runSteps, stepOf, type BoxFacts, type Probes } from "./steps.js";

const BOX: BoxFacts = {
  linux: true, node: "22.11.0", userServices: true, missingTools: [], checkout: true, settings: true,
  queue: true, staysOn: true, unknownFailures: 0, service: "running", answers: true,
};
function probes(over: Partial<Probes> = {}): Probes {
  return {
    box: async () => BOX,
    claude: async () => ({ installed: true, loggedIn: true }),
    access: async () => ({ state: "ready" }),
    github: async () => ({ installed: true, login: "ada-dev", commitName: true }),
    repos: async () => ({ onBox: 1, canPush: "shop", local: 0, firstLocal: null }),
    devices: async () => ({ pairing: true, count: 1 }),
    agents: async () => ({ started: 0, running: 0, pullRequests: 0, tickets: true }),
    leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0 }),
    merged: async () => ({ count: 0 }),
    answered: async () => ({ count: 0 }),
    telegram: async () => ({ bot: "none", account: false, tested: false, name: null, tickets: false, master: false }),
    leads: async () => ({ on: true, live: 0 }),
    tourFacts: async () => ({ repo: null, lead: null, helper: null, ticket: null, readme: false }),
    persistentLogin: async () => ({ wanted: false, ready: false, loggedIn: false, waits: [] }),
    ...over,
  };
}

function app(o: { make?: () => Partial<Probes>; now?: () => number; log?: (s: string) => void; newInstall?: boolean; strong?: () => boolean; githubApp?: boolean; tour?: () => boolean | Promise<boolean>; commitPair?: () => Promise<{ name: string; email: string }>; gitVersion?: () => Promise<string> } = {}) {
  const a = Fastify();
  const make = vi.fn(o.make ?? (() => probes()));
  const steps = registerSetupApi(a, {
    probes: make, now: o.now, log: o.log ?? (() => {}), ...(o.newInstall !== undefined ? { newInstall: o.newInstall } : {}), ...(o.strong ? { strong: o.strong } : {}),
    ...(o.githubApp ? { githubApp: true } : {}), ...(o.tour ? { tour: o.tour } : {}), ...(o.commitPair ? { commitPair: o.commitPair } : {}),
    ...(o.gitVersion ? { gitVersion: o.gitVersion } : {}),
  });
  return { a, make, steps, get: async () => (await a.inject({ method: "GET", url: "/api/setup/steps" })) };
}

describe("GET /api/setup/steps", () => {
  it("says if git has a name and an e-mail for commits", async () => {
    const facts = async (name: string, email: string) => {
      const j = (await app({ commitPair: async () => ({ name, email }) }).get()).json();
      return { commitName: j.commitName, noCommitName: j.noCommitName };
    };
    // The answer has no fact of a missing name: the card says nothing about it.
    expect(await facts("Ada", "ada@example.com")).toEqual({ commitName: true, noCommitName: undefined });
    expect(await facts("", "")).toEqual({ commitName: false, noCommitName: undefined });
    expect(await facts("Ada", "")).toEqual({ commitName: false, noCommitName: undefined });
    expect(await facts("", "ada@example.com")).toEqual({ commitName: false, noCommitName: undefined });
    const log = vi.fn();
    const failed = (await app({ log, commitPair: async () => { throw new Error("no git"); } }).get()).json();
    expect(failed.commitName).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/name for commits was not read: no git/));
  });

  it("says when git is too old for a repo with no GitHub (the card of that repo refuses then)", async () => {
    const old = (await app({ gitVersion: async () => "git version 2.34.1" }).get()).json();
    expect(old.gitTooOld).toBe("Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.");
    for (const v of [async () => "git version 2.38.0", async () => "git version 2.39.2.windows.1", async (): Promise<string> => { throw new Error("spawn git ENOENT"); }]) {
      expect("gitTooOld" in (await app({ gitVersion: v }).get()).json()).toBe(false);
    }
  });

  it("says the protection: strong only when the hardened monitor says so", async () => {
    expect((await app().get()).json().protection).toBe("basic");
    expect((await app({ strong: () => false }).get()).json().protection).toBe("basic");
    expect((await app({ strong: () => true }).get()).json().protection).toBe("strong");
  });

  it("says when the GitHub app switch is on, so the page draws one step; the checks stay two", async () => {
    expect((await app().get()).json().githubApp).toBeUndefined();
    const on = (await app({ githubApp: true }).get()).json();
    expect(on.githubApp).toBe(true);
    expect(on.steps.map((x: { id: string }) => x.id)).toContain("repo");
  });

  it("a console with a tour gets the tour order and says so; every other console gets the list as it was", async () => {
    const ids = (b: { steps: { id: string }[] }) => b.steps.map((x) => x.id);
    const plain = (await app().get()).json();
    expect(plain.tour).toBeUndefined();
    expect(ids(plain)).toEqual(STEPS.map((x) => x.id).filter((id) => id !== "persistent"));
    expect((await app({ tour: () => false }).get()).json().tour).toBeUndefined();
    const on = (await app({ tour: async () => true }).get()).json();
    expect(on.tour).toBe(true);
    expect(ids(on)).toEqual(TOUR_STEPS.map((x) => x.id));
    expect(on.steps.find((x: { id: string }) => x.id === "lead")).toMatchObject({ title: "Make your lead", optional: false, state: "todo", text: "No lead yet." });
    expect(on.steps.find((x: { id: string }) => x.id === "agent")).toMatchObject({ state: "blocked", text: "First: Make your lead." });
  });

  it("a tour answer has the next line; a console with no tour has none; a facts failure gives null and a log line", async () => {
    const facts = { repo: "shop", lead: { area: "shop", waits: true }, helper: null, ticket: null, readme: false };
    const on = (await app({ tour: () => true, make: () => probes({ tourFacts: async () => facts, leads: async () => ({ on: true, live: 1 }) }) }).get()).json();
    expect(on.next).toMatchObject({ phase: "approve", repo: "shop" });
    expect((await app().get()).json()).not.toHaveProperty("next");
    const log = vi.fn();
    const bad = (await app({ log, tour: () => true, make: () => probes({ tourFacts: async () => { throw new Error("boom"); } }) }).get()).json();
    expect(bad.next).toBeNull();
    expect(bad.steps.length).toBeGreaterThan(0);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/next line did not run: boom/));
  });

  it("active: no Approve your lead; not active or no reader of it: the line as it was", async () => {
    const facts = { repo: "shop", lead: { area: "shop", waits: true }, helper: null, ticket: null, readme: false };
    const ALL = { active: true as const, agent: true, chief: true, chiefLoggedIn: true };
    const next = async (over: Partial<Probes>) =>
      (await app({ tour: () => true, make: () => probes({ tourFacts: async () => facts, leads: async () => ({ on: true, live: 1 }), ...over }) }).get()).json().next;
    expect(await next({ oneSignIn: async () => ALL })).toMatchObject({ step: "agent", phase: "first-task", target: { kind: "lead", area: "shop" } });
    expect(await next({ oneSignIn: async () => ({ active: false }) })).toMatchObject({ step: "agent", phase: "approve", text: "Approve your lead" });
    expect(await next({})).toMatchObject({ step: "agent", phase: "approve", text: "Approve your lead" });
  });

  it("a tour store that does not answer gives the list as it was, and a line in the log", async () => {
    const log = vi.fn();
    const body = (await app({ log, tour: () => { throw new Error("disk"); } }).get()).json();
    expect(body.tour).toBeUndefined();
    expect(body.steps.map((x: { id: string }) => x.id)).not.toContain("persistent");
    expect(body.steps.find((x: { id: string }) => x.id === "lead")).toMatchObject({ optional: true });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/tour store did not answer: disk/));
  });

  it("an answer with a login that could not be read is not kept: Check again checks again at once", async () => {
    let unknown = true;
    const { get, make } = app({ make: () => probes({ claude: async () => ({ installed: true, loggedIn: false, ...(unknown ? { unknown: true } : {}) }) }) });
    expect((await get()).json().steps[1]).toMatchObject({ id: "claude", text: CLAUDE_UNCHECKED });
    unknown = false;
    expect((await get()).json().steps[1]).toMatchObject({ id: "claude", text: "Claude is not logged in on your server." });
    expect(make).toHaveBeenCalledTimes(2);
    // A known answer is kept again.
    await get();
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("gives every step in order, with its state and plain text", async () => {
    const { get } = app({ now: () => 1000 });
    const res = await get();
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.checkedAt).toBe(1000);
    // The second sign-in has no row where no second account is asked for.
    expect(body.steps.map((s: { id: string }) => s.id)).toEqual(STEPS.map((s) => s.id).filter((id) => id !== "persistent"));
    expect(body.steps.map((s: { id: string; state: string }) => `${s.id}:${s.state}`)).toEqual([
      "install:done", "claude:done", "access:done", "pair:done", "github:done", "repo:done",
      "agent:todo", "merge:blocked", "phone:todo", "telegram:todo", "lead:todo",
    ]);
    expect(body.steps[6]).toEqual({
      id: "agent", title: "Start the first agent", why: "An agent does one small task and opens a PR.",
      optional: false, state: "todo", text: "No agent has started yet.", completes: { kind: "action", name: "first-agent" },
    });
    expect(body.steps[7]).toMatchObject({ blockedBy: "agent", text: "First: Start the first agent.", completes: { kind: "action", name: "merge" } });
  });

  it("has only the fields of a step: no fact of a probe, no part that is not built", async () => {
    const { get } = app();
    const allowed = new Set(["id", "title", "why", "optional", "state", "text", "blockedBy", "error", "completes"]);
    for (const s of (await get()).json().steps) for (const k of Object.keys(s)) expect(allowed.has(k), k).toBe(true);
    expect((await get()).body).not.toMatch(/built|loggedIn|canPush|pairing/);
  });

  it("keeps the answer for a few seconds, then checks again", async () => {
    let t = 0;
    const { get, make } = app({ now: () => t });
    await get();
    t = STEPS_TTL_MS - 1;
    await get();
    expect(make).toHaveBeenCalledTimes(1);
    t = STEPS_TTL_MS + 1;
    await get();
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("a change of a pull request ticket makes the kept answer old; no other event does", () => {
    // The page reads the list right after its own Merge: the answer from before the merge must not come back.
    expect(makesStale({ type: "queue", item: { kind: "pr" } })).toBe(true);
    expect(makesStale({ type: "queue", item: { kind: "choice" } })).toBe(false);
    expect(makesStale({ type: "agent-status" })).toBe(false);
    expect(makesStale({ type: "reminders" })).toBe(false);
  });

  it("checks again at once after an action of the page (forget)", async () => {
    const { get, make, steps } = app({ now: () => 0 });
    await get();
    await get();
    expect(make).toHaveBeenCalledTimes(1);
    steps.forget();
    await get();
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("read() is the read of the route, and last() gives the kept answer with no new run", async () => {
    let t = 0;
    const { get, make, steps } = app({ now: () => t });
    expect(steps.last()).toBeNull();
    const first = await steps.read();
    expect((await get()).json()).toEqual(first);
    t = STEPS_TTL_MS * 10;
    // An old answer is still the kept one: last() starts no check.
    expect(steps.last()).toEqual(first);
    expect(make).toHaveBeenCalledTimes(1);
    steps.forget();
    expect(steps.last()).toBeNull();
  });

  it("does not keep the answer of a run that an action came into", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let login: string | null = null;
    const { get, make, steps } = app({
      now: () => 0,
      make: () => probes({ github: async () => { const seen = login; await gate; return { installed: true, login: seen, commitName: true }; } }),
    });
    const old = get();              // reads "not connected", then waits
    await new Promise((r) => setTimeout(r, 5));
    login = "ada-dev";              // the login ends
    steps.forget();
    release();
    expect((await old).json().steps[4].state).toBe("todo");
    expect((await get()).json().steps[4]).toMatchObject({ state: "done", text: "Connected as ada-dev" });
    expect(make).toHaveBeenCalledTimes(2);
  });

  it("shares one run between callers that come at the same time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { get, make } = app({ make: () => probes({ box: async () => { await gate; return BOX; } }) });
    const both = Promise.all([get(), get()]);
    release();
    const [a, b] = await both;
    expect(make).toHaveBeenCalledTimes(1);
    expect(a.json()).toEqual(b.json());
  });

  it("leaves a step open when its probe throws: the cause goes to the log, not to the answer", async () => {
    const lines: string[] = [];
    const { get } = app({
      make: () => probes({ claude: async () => { throw new Error("EACCES: /home/you/.claude/.credentials.json"); } }),
      log: (s) => lines.push(s),
    });
    const res = await get();
    expect(res.json().steps[1]).toMatchObject({ id: "claude", state: "todo", text: CHECK_FAILED });
    expect(res.body).not.toMatch(/EACCES|credentials|\/home/);
    expect(lines).toEqual(["[setup] the check of step claude did not run: EACCES: /home/you/.claude/.credentials.json"]);
  });

  it("checks again after a run that failed as a whole", async () => {
    let n = 0;
    const { a, make } = app({ make: () => { if (n++ === 0) throw new Error("no probes"); return probes(); } });
    expect((await a.inject({ method: "GET", url: "/api/setup/steps" })).statusCode).toBe(500);
    expect((await a.inject({ method: "GET", url: "/api/setup/steps" })).statusCode).toBe(200);
    expect(make).toHaveBeenCalledTimes(2);
  });
});

describe("the home of the console", () => {
  const home = async (a: ReturnType<typeof app>["a"]) => (await a.inject({ method: "GET", url: "/api/setup/home" })).json();
  const merged = { merged: async () => ({ count: 1 }), agents: async () => ({ started: 1, running: 0, pullRequests: 1, tickets: true }) };

  it("an install with the old names: never the Set-up page, and no check runs for the answer", async () => {
    const { a, make, get } = app();
    expect(await home(a)).toEqual({ home: false });
    expect(make).not.toHaveBeenCalled();
    expect((await get()).json().home).toBe(false); // steps are open, and it is still not the home
    const explicit = app({ newInstall: false });
    expect(await home(explicit.a)).toEqual({ home: false });
    expect(explicit.make).not.toHaveBeenCalled();
  });

  it("a new install: the Set-up page is the home until the first pull request is merged", async () => {
    const open = app({ newInstall: true });
    expect(await home(open.a)).toEqual({ home: true });
    expect((await open.get()).json().home).toBe(true);
    const done = app({ newInstall: true, make: () => probes(merged) });
    expect(await home(done.a)).toEqual({ home: false });
    expect((await done.get()).json().home).toBe(false);
  });

  it("a new install: the answer needs only the check of the last required step", async () => {
    const calls: string[] = [];
    const counted = (): Partial<Probes> => new Proxy(probes(), {
      get: (t, name: string) => () => { calls.push(name); return (t as unknown as Record<string, () => Promise<unknown>>)[name](); },
    });
    const { a } = app({ newInstall: true, make: counted });
    expect(await home(a)).toEqual({ home: true });
    expect(calls).toEqual(["merged"]);
  });

  it("a new install: a merge check that does not run keeps the Set-up page as the home", async () => {
    const { a } = app({ newInstall: true, make: () => probes({ merged: async () => { throw new Error("no queue"); } }) });
    expect(await home(a)).toEqual({ home: true });
  });

  it("a tour: the home comes from the merge check alone, so the list and /home agree (lead review N3)", async () => {
    // Merged, but the helper step of the tour is open: the tour list shows the merge as waiting.
    const calls: string[] = [];
    const mergedOnly = (): Partial<Probes> => new Proxy(probes({ merged: async () => ({ count: 1 }) }), {
      get: (t, name: string) => () => { calls.push(name); return (t as unknown as Record<string, () => Promise<unknown>>)[name](); },
    });
    let t = 1000;
    const done = app({ newInstall: true, tour: () => true, now: () => t, make: mergedOnly });
    const list = (await done.get()).json();
    expect(list.steps.find((x: { id: string }) => x.id === "merge").state).toBe("blocked");
    expect(list.home).toBe(false);
    expect(await home(done.a)).toEqual({ home: false }); // the kept answer
    expect(calls.filter((c) => c === "merged")).toHaveLength(1); // one check of the merge for the list
    t += STEPS_TTL_MS;
    expect(await home(done.a)).toEqual({ home: false }); // a new check
    // Nothing merged: the Set-up page stays the home, in the list and in /home.
    const open = app({ newInstall: true, tour: () => true });
    expect((await open.get()).json().home).toBe(true);
    expect(await home(open.a)).toEqual({ home: true });
  });

  it("uses the list it has when that one is new enough", async () => {
    let t = 1000;
    const { a, make, get } = app({ newInstall: true, now: () => t });
    await get();
    expect(await home(a)).toEqual({ home: true });
    expect(make).toHaveBeenCalledTimes(1);
    t += STEPS_TTL_MS;
    await home(a);
    expect(make).toHaveBeenCalledTimes(2);
  });
});

describe("the probe of the second sign-in", () => {
  const of = (status: (() => Promise<{ loggedIn: boolean; email: null; plan: null; unknown?: true }>) | null, problem: string | null = null) =>
    consoleStepProbes({
      env: {}, repoDir: "/nowhere", agents: { list: async () => [], exists: async () => false }, bot: async () => ({ ok: false, error: "x" }),
      persistent: { status, waits: () => ["lead-app"], problem: () => problem },
    }).persistentLogin!();

  it("passes on a read with no answer: not known, not a sign-out", async () => {
    expect(await of(async () => ({ loggedIn: false, email: null, plan: null, unknown: true }))).toEqual({ wanted: true, ready: true, loggedIn: false, waits: ["lead-app"], unknown: true });
    expect(await of(async () => ({ loggedIn: false, email: null, plan: null }))).toEqual({ wanted: true, ready: true, loggedIn: false, waits: ["lead-app"] });
    expect(await of(async () => ({ loggedIn: true, email: null, plan: null }))).toEqual({ wanted: true, ready: true, loggedIn: true, waits: ["lead-app"] });
  });

  it("a server that is not ready reads nothing", async () => {
    const status = vi.fn(async () => ({ loggedIn: true, email: null, plan: null }));
    expect(await of(status, "no helper")).toEqual({ wanted: true, ready: false, loggedIn: false, waits: ["lead-app"] });
    expect(status).not.toHaveBeenCalled();
  });
});

describe("the probe of the one sign-in", () => {
  type Read = { loggedIn: boolean; email: null; plan: null; unknown?: true };
  type Answer = boolean | null;
  const IN: Read = { loggedIn: true, email: null, plan: null };
  // A fake ClaudeHold: each account answers set (true), none (false) or no answer (null).
  const holdOf = (t: { agent: Answer | Promise<never>; chief: Answer | Promise<never> }) => {
    const v = async (a: "agent" | "chief") => t[a];
    return { tokenSet: vi.fn(async (a: "agent" | "chief") => (await v(a)) === true), signedOut: vi.fn(async (a: "agent" | "chief") => (await v(a)) === false) };
  };
  const of = (one?: { active: () => boolean; hold: ReturnType<typeof holdOf>; chiefStatus: (() => Promise<Read>) | null }) =>
    consoleStepProbes({
      env: {}, repoDir: "/nowhere", agents: { list: async () => [], exists: async () => false }, bot: async () => ({ ok: false, error: "x" }),
      ...(one ? { oneSignIn: one } : {}),
    }).oneSignIn!();

  it("not active, or no reader of it: not active, and nothing is read", async () => {
    expect(await of()).toEqual({ active: false });
    const hold = holdOf({ agent: true, chief: true });
    const chiefStatus = vi.fn(async () => IN);
    expect(await of({ active: () => false, hold, chiefStatus })).toEqual({ active: false });
    expect(hold.tokenSet).not.toHaveBeenCalled();
    expect(chiefStatus).not.toHaveBeenCalled();
  });

  it("reads both tokens, then the chief's status", async () => {
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: async () => IN }))
      .toEqual({ active: true, agent: true, chief: true, chiefLoggedIn: true });
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: async () => ({ ...IN, loggedIn: false }) }))
      .toEqual({ active: true, agent: true, chief: true, chiefLoggedIn: false });
    // A status with no answer of Claude, or no reader: not known.
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: async () => ({ ...IN, loggedIn: false, unknown: true }) }))
      .toEqual({ active: true, agent: true, chief: true, chiefLoggedIn: null });
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: null }))
      .toEqual({ active: true, agent: true, chief: true, chiefLoggedIn: null });
  });

  it("a token that is not set: the chief's status is not read", async () => {
    const chiefStatus = vi.fn(async () => IN);
    expect(await of({ active: () => true, hold: holdOf({ agent: false, chief: true }), chiefStatus })).toEqual({ active: true, agent: false, chief: true, chiefLoggedIn: null });
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: null }), chiefStatus })).toEqual({ active: true, agent: true, chief: null, chiefLoggedIn: null });
    expect(chiefStatus).not.toHaveBeenCalled();
  });

  it("a read that throws is no answer", async () => {
    const boom = { tokenSet: vi.fn(async () => { throw new Error("helper gone"); }), signedOut: vi.fn(async () => false) };
    expect(await of({ active: () => true, hold: boom as unknown as ReturnType<typeof holdOf>, chiefStatus: async () => IN }))
      .toEqual({ active: true, agent: null, chief: null, chiefLoggedIn: null });
    expect(await of({ active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: async () => { throw new Error("helper gone"); } }))
      .toEqual({ active: true, agent: null, chief: null, chiefLoggedIn: null });
  });

  it("a read with no answer in CLAUDE_STATUS_LIMIT is no answer", async () => {
    expect(CLAUDE_STATUS_LIMIT).toBe(15_000);
    vi.useFakeTimers();
    try {
      for (const one of [
        { active: () => true, hold: holdOf({ agent: new Promise<never>(() => {}), chief: true }), chiefStatus: async () => IN },
        { active: () => true, hold: holdOf({ agent: true, chief: true }), chiefStatus: () => new Promise<Read>(() => {}) },
      ]) {
        let got: unknown;
        void of(one).then((r) => { got = r; });
        await vi.advanceTimersByTimeAsync(CLAUDE_STATUS_LIMIT - 1);
        expect(got).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(got).toEqual({ active: true, agent: null, chief: null, chiefLoggedIn: null });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("the step reads it: a hanging read gives Could not check, and Try again reads again", async () => {
    vi.useFakeTimers();
    try {
      let hang = true;
      const hold = { tokenSet: vi.fn(async () => (hang ? new Promise<never>(() => {}) : true)), signedOut: vi.fn(async () => false) };
      const probes = () => consoleStepProbes({
        env: {}, repoDir: "/nowhere", agents: { list: async () => [], exists: async () => false }, bot: async () => ({ ok: false, error: "x" }),
        oneSignIn: { active: () => true, hold, chiefStatus: async () => IN },
      });
      const claude = () => runSteps({ oneSignIn: probes().oneSignIn }, { steps: [stepOf("claude")] });
      const late = claude();
      await vi.advanceTimersByTimeAsync(CLAUDE_STATUS_LIMIT);
      expect((await late)[0]).toMatchObject({ id: "claude", state: "todo", text: CLAUDE_UNCHECKED });
      hang = false;
      expect((await claude())[0]).toMatchObject({ id: "claude", state: "done", text: "Logged in · your lead and your helpers" });
    } finally {
      vi.useRealTimers();
    }
  });
});
