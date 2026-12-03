// server/setup/api.ts — the step list for the browser.
//   GET /api/setup/steps   any session: every set-up step with its state, in order
//   GET /api/setup/home    any session: is the Set-up page the home of this console?
// The answer is the output of runSteps (steps.ts): plain words only, no secret, no file path,
// no settings key. Read only: nothing here can mark a step done. The answer is kept for a few
// seconds, and callers that come while a run is in progress share that run.
import type { FastifyInstance } from "fastify";
import { boxFactsOf, runChecks } from "../../bin/lib/doctor.js";
import { deployUnit, ownUnit } from "../chief/deploy/config.js";
import type { Env } from "../defaults.js";
import type { LoginRead } from "../agents/agentlogin.js";
import { gitTooOldLine, type GitVersionRead } from "../agents/gitversion.js";
import type { ClaudeHold } from "../agents/claudehold.js";
import type { TokenAccount } from "../agents/onesignin.js";
import { deadline } from "../chief/deadline.js";
import type { AppTokenState } from "../gh/applogin.js";
import { commitPair } from "./commitname.js";
import type { MissionView } from "./mission.js";
import { nextLine, type NextLine, type TourFacts } from "./next.js";
import { boxProbes, consoleProbes, localRepos, pushRepos, type ConsoleDeps } from "./probes.js";
import {
  CLAUDE_UNCHECKED, SIGNIN_UNCHECKED, TOUR_STEPS, missionLine, runSteps, stepOf, stepsFor,
  type OneSignInFacts, type Probes, type Step, type StepId, type StepStatus,
} from "./steps.js";

export const STEPS_TTL_MS = 5_000;

// home: the Set-up page is the home of the console. True on a new install (server/names.mjs)
// until its first pull request is merged; on a console with a tour, until the tour has ended (its
// end on record, or its last step done: the pin ticket answered) or a first pull request is
// merged, as before the tour (also after Skip). Always false on an install with the old names:
// there the list is one row of Settings.
// protection: "strong" when the agents run under their own account (chief/hardened.ts).
// githubApp: the ChoiBot GitHub app switch is on (gh/appconfig.ts): the page draws "Connect
// GitHub" and "Pick a repo" as one step (src/lib/setup.ts). The two checks stay two.
// tour: this console has a tour (design C1): the steps are in the tour order (steps.ts
// TOUR_STEPS), and the page draws them in that order. Absent: the list of every other console.
// commitName: git has a name and an e-mail for commits (both keys of the global config of the
// console account). A read that fails: false.
// gitTooOld: the server's git is older than 2.38: the fixed line of the card "Make the repo" (a
// repo with no GitHub), which refuses then (agents/gitversion.ts). Absent: git is new enough.
// mission: the first mission of the tour (mission.ts), read fresh on each read (never kept).
// Absent: no tour, no mission store, or its read failed.
// making: the console makes a lead now (busy: an ensure of an area runs), or the last ensure
// ended with an error (failed) (chief/leads/lead.ts leadMaking). Read fresh on each read of a
// tour answer (never kept). Absent: no tour, no reader, or its read failed.
type Making = { busy: boolean; failed: boolean };
export type StepsAnswer = {
  steps: StepStatus[]; checkedAt: number; home: boolean; protection: "strong" | "basic"; commitName: boolean; githubApp?: true; tour?: true; next?: NextLine | null;
  gitTooOld?: string; mission?: MissionView; making?: { busy: boolean; failed: boolean };
};

const mergeOpen = (steps: StepStatus[]): boolean => steps.some((s) => s.id === "merge" && s.state !== "done");

// The home comes from the check of the last required step alone (lead review N3): in the tour
// order a done check still shows as waiting while an earlier step is open, and /home runs the
// check alone. Both answers read the same checks, so they agree. Every console: the merge of the
// first pull request. A console with a tour also ends it at the tour's end: on record (tour.ts
// `ended`), or the tour's own last step done (the pin ticket answered, or the old mission's pull
// request answered or merged; review A) before a read of the list writes the end.
const lastStep = (tour: boolean): Step => (tour ? TOUR_STEPS.find((s) => s.id === "merge")! : stepOf("merge"));
const mergeOpenOf = async (p: Partial<Probes>, tour: boolean): Promise<boolean> => mergeOpen(await runSteps(p, { steps: [lastStep(tour)] }));
const homeOf = async (p: Partial<Probes>, tour: boolean, ended: boolean): Promise<boolean> =>
  !(tour && ended) && (!tour || (await mergeOpenOf(p, true))) && (await mergeOpenOf(p, false));

// The probes of one read, each run at most once: the list and its home share them.
function shared(p: Partial<Probes>): Partial<Probes> {
  const memo = new Map<string, Promise<unknown>>();
  return new Proxy(p, {
    get: (t, name: string) => {
      const probe = (t as Record<string, (() => Promise<unknown>) | undefined>)[name];
      if (typeof probe !== "function") return probe;
      return () => {
        if (!memo.has(name)) memo.set(name, Promise.resolve().then(probe));
        return memo.get(name)!;
      };
    },
  });
}

// An event of the console that makes the kept answer old before its few seconds are over: a
// change of a pull request ticket or of a pin ticket (it came, its state changed, it was merged
// or answered). The checks of "Start the first agent" and "Merge the first PR" (on the tour: the
// page and its pin) read those tickets, and the page reads the list right after its own answer:
// it must not get the answer from before.
// A row whose login read got no answer (design B5): such an answer is not kept.
const unchecked = (s: StepStatus): boolean => s.text === CLAUDE_UNCHECKED || s.text === SIGNIN_UNCHECKED;

export const makesStale = (e: { type: string; item?: { kind?: string; pin?: unknown } }): boolean =>
  e.type === "queue" && (e.item?.kind === "pr" || (e.item?.pin !== undefined && e.item?.pin !== null));

export function registerSetupApi(app: FastifyInstance, d: {
  // A new set of probes for each run of the list.
  probes: () => Partial<Probes>;
  // This console is a new install (chief/firstrun.ts newInstall).
  newInstall?: boolean;
  // Strong protection is on now (the hardened monitor). None: basic.
  strong?: () => boolean;
  // The ChoiBot GitHub app switch is on.
  githubApp?: boolean;
  // This console has a tour (the tour store). Absent, false or a throw: the list as it was.
  tour?: () => boolean | Promise<boolean>;
  // The tour has ended (tour.ts TourStore.ended): read only on a tour. True: S8 and S9 stay done
  // (runSteps `ended`) and the home is false. Absent, false or a throw (logged): not ended.
  ended?: () => Promise<boolean>;
  // Each new run of the list (the tour store opens the rooms of its done steps). A throw is
  // logged: it never fails the list.
  onSteps?: (steps: StepStatus[]) => unknown;
  // The name and the e-mail that git has for commits ("" for a key with no value). Default: the
  // global config of this account (commitname.ts commitPair).
  commitPair?: () => Promise<{ name: string; email: string }>;
  // The text of `git --version`. Default: the server's git, read once (agents/gitversion.ts).
  gitVersion?: GitVersionRead;
  // The view of the tour's first mission (mission.ts MissionStore.view). Read on each read of a
  // tour answer, outside the kept answer: its state changes with each turn of the lead.
  mission?: () => Promise<MissionView>;
  // The lead making state of the tour's area (chief/leads/lead.ts leadMaking). Read on each read
  // of a tour answer, outside the kept answer. A throw is logged: the answer has no making then.
  making?: () => Making | Promise<Making>;
  now?: () => number;
  log?: (s: string) => void;
}): { forget(): void; read(): Promise<StepsAnswer>; last(): StepsAnswer | null } {
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s: string) => console.warn(s));
  let cache: StepsAnswer | null = null;
  // Until when the kept answer is given again with no new check.
  let cacheUntil = 0;
  let inflight: Promise<StepsAnswer> | null = null;
  let runs = 0;
  // What the next line of a kept answer was made from: a read makes it again with the fresh
  // mission view.
  const nextOf = new WeakMap<StepsAnswer, { facts: TourFacts; oneSignIn: boolean }>();

  // Both keys of the name for commits have a value. A read that fails: false.
  const commitNamed = async (): Promise<boolean> => {
    try {
      const p = await (d.commitPair ?? commitPair)();
      return p.name !== "" && p.email !== "";
    } catch (e) {
      log(`[setup] the name for commits was not read: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  // A tour store that fails to answer: the list as it was (never a new required step by error).
  const onTour = async (): Promise<boolean> => {
    try { return (await d.tour?.()) === true; } catch (e) {
      log(`[setup] the tour store did not answer: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };
  const onEnded = async (tour: boolean): Promise<boolean> => {
    if (!tour || !d.ended) return false;
    try { return (await d.ended()) === true; } catch (e) {
      log(`[setup] the end of the tour was not read: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  // One read of the checks. The route and the guide (guide/guide.ts) share it: one cache, one run.
  const readSteps = (): Promise<StepsAnswer> => {
    if (cache && now() < cacheUntil) return Promise.resolve(cache);
    if (inflight) return inflight;
    const run = runs;
    const p: Promise<StepsAnswer> = onTour().then(async (tour) => {
      const probes = shared(d.probes());
      const ended = await onEnded(tour);
      const steps = await runSteps(probes, {
        steps: stepsFor(tour),
        ended,
        // The cause goes to the console's log. The answer says only that the check did not run.
        onError: (id: StepId, e: unknown) => log(`[setup] the check of step ${id} did not run: ${e instanceof Error ? e.message : String(e)}`),
      });
      if (d.onSteps) {
        try { await d.onSteps(steps); } catch (e) { log(`[setup] the tour did not take the steps: ${e instanceof Error ? e.message : String(e)}`); }
      }
      const home = d.newInstall === true && (await homeOf(probes, tour, ended));
      let next: NextLine | null = null;
      let inputs: { facts: TourFacts; oneSignIn: boolean } | null = null;
      if (tour) {
        try {
          // The steps read it already (one read for the run). A failed read: not active.
          const one = await probes.oneSignIn?.().catch(() => null);
          inputs = { facts: await probes.tourFacts!(), oneSignIn: one?.active === true };
          next = nextLine(steps, inputs.facts, { oneSignIn: inputs.oneSignIn });
        } catch (e) {
          log(`[setup] the next line did not run: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      const named = await commitNamed();
      const gitOld = await gitTooOldLine(d.gitVersion);
      return { steps, tour, home, next, inputs, named, gitOld };
    })
      .then(({ steps, tour, home, next, inputs, named, gitOld }) => {
        const answer: StepsAnswer = {
          steps, checkedAt: now(), home, protection: d.strong?.() === true ? "strong" : "basic", commitName: named,
          ...(d.githubApp ? { githubApp: true as const } : {}),
          ...(tour ? { tour: true as const, next } : {}),
          ...(gitOld !== null ? { gitTooOld: gitOld } : {}),
        };
        if (inputs) nextOf.set(answer, inputs);
        // An action came in while this run read the box: its answer is not kept. An answer with a
        // login that could not be read is given once: Check again on the page checks again.
        if (run === runs) {
          cache = answer;
          cacheUntil = answer.checkedAt + (steps.some(unchecked) ? 0 : STEPS_TTL_MS);
        }
        return answer;
      })
      .finally(() => { if (inflight === p) inflight = null; });
    inflight = p;
    return p;
  };
  // The S8 row and the next line of the fresh mission view (review C): the line of the card's
  // state (steps.ts missionLine) on an open S8 row, and the view's repo, ask and state in the next
  // line. New objects: the kept answer does not change.
  const withMission = (a: StepsAnswer, view: MissionView): Pick<StepsAnswer, "steps" | "next"> => {
    const line = missionLine(view.state);
    const steps = line === null ? a.steps : a.steps.map((s) => (s.id === "agent" && s.state === "todo" ? { ...s, text: line } : s));
    const inputs = nextOf.get(a);
    const next = inputs ? nextLine(steps, inputs.facts, { oneSignIn: inputs.oneSignIn, mission: view }) : a.next ?? null;
    return { steps, next };
  };
  // One read of the list: the kept checks, and the mission and the making state of a tour read
  // fresh. A read of either that fails gives the list without it (never a failed list).
  const read = async (): Promise<StepsAnswer> => {
    const answer = await readSteps();
    if (!answer.tour) return answer;
    let out = answer;
    if (d.making) {
      try { out = { ...out, making: await d.making() }; } catch (e) {
        log(`[setup] the making state was not read: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (d.mission) {
      try {
        const view = await d.mission();
        out = { ...out, ...withMission(answer, view), mission: view };
      } catch (e) {
        log(`[setup] the mission was not read: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  };
  const forget = () => { cache = null; cacheUntil = 0; inflight = null; runs++; };

  app.get("/api/setup/steps", async () => read());

  // What the page asks when it opens. An install with the old names gets its answer with no
  // check at all. A new install runs only the checks that decide (homeOf).
  app.get("/api/setup/home", async () => {
    if (d.newInstall !== true) return { home: false };
    if (cache && now() < cacheUntil) return { home: cache.home };
    const tour = await onTour();
    return { home: await homeOf(shared(d.probes()), tour, await onEnded(tour)) };
  });

  // forget: an action of the page changed what a check reads (actions.ts): the next read checks again.
  // last: the answer that is kept, of any age (null after forget). The guide's sync reads it, so
  // its ticks start no run of the checks: the page's own reads keep the answer new.
  return { forget, read, last: () => cache };
}

// The longest wait (ms) of one read of the one sign-in (both tokens and the chief's status).
// Later, or a read that throws: no answer (step "claude" says it could not check).
export const CLAUDE_STATUS_LIMIT = 15_000;

type OneSignInDeps = {
  // The one sign-in is active now (agents/onesignin.ts oneSignInMode).
  active: () => boolean;
  hold: Pick<ClaudeHold, "tokenSet" | "signedOut">;
  // Claude Code's status as the chief's account (the `--token` form while active). Null: no reader.
  chiefStatus: (() => Promise<LoginRead>) | null;
};

async function readOneSignIn(o: OneSignInDeps): Promise<OneSignInFacts> {
  const token = async (a: TokenAccount): Promise<boolean | null> =>
    (await o.hold.tokenSet(a)) ? true : (await o.hold.signedOut(a)) ? false : null;
  const read = async (): Promise<OneSignInFacts> => {
    const [agent, chief] = await Promise.all([token("agent"), token("chief")]);
    // A token that is not set (or not read) decides the step: the status is not read.
    if (agent !== true || chief !== true) return { active: true, agent, chief, chiefLoggedIn: null };
    const s = o.chiefStatus ? await o.chiefStatus() : null;
    return { active: true, agent, chief, chiefLoggedIn: s && !s.unknown ? s.loggedIn : null };
  };
  try {
    return await deadline(read(), CLAUDE_STATUS_LIMIT, "the read of the Claude sign-in");
  } catch {
    return { active: true, agent: null, chief: null, chiefLoggedIn: null };
  }
}

// The probes of the running console: the box under it, checked with the console's own
// settings (the env it runs with), and its own state.
export function consoleStepProbes(d: {
  env: Env; repoDir: string; agentStatus?: (() => Promise<LoginRead>) | null;
  // The GitHub app switch is on: the state of the app's key (probes.ts BoxDeps).
  githubApp?: () => Promise<AppTokenState>;
  // The second sign-in (chief/chiefaccount.ts): its status and the agents that wait for it.
  // Absent: no second account here, and the step has no row.
  // problem: why the server cannot make that sign-in (null: it can).
  persistent?: { status: (() => Promise<LoginRead>) | null; waits: () => string[]; problem: () => string | null };
  // The one Claude sign-in (piece S). Absent: never active here.
  oneSignIn?: OneSignInDeps;
} & Omit<ConsoleDeps, "env">): Partial<Probes> {
  // One read of the first repo for this set of probes (a set is made per run).
  let firstRepos: Promise<{ onBox: number; names: string[] }> | undefined;
  const firstRepo = () => (firstRepos ??= pushRepos(d.env, { first: true }));
  let local: Promise<{ name: string; path: string }[]> | undefined;
  const localRepo = () => (local ??= localRepos(d.env));
  const settings = new Map(Object.entries(d.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  return {
    ...boxProbes({
      env: d.env, firstRepos: firstRepo, localRepos: localRepo, agentStatus: d.agentStatus, ...(d.githubApp ? { githubApp: d.githubApp } : {}),
      box: async () => boxFactsOf(await runChecks(d.repoDir, { requiredOnly: true, env: settings }), {
        // This process is the console: it answers. It is the service when it runs in its unit.
        service: (await ownUnit(deployUnit(d.env))).ok ? "running" : "none",
        answers: true,
      }),
    }),
    ...consoleProbes({ ...d, firstRepos: firstRepo, localRepos: localRepo }),
    persistentLogin: async () => {
      const s = d.persistent;
      if (!s) return { wanted: false, ready: false, loggedIn: false, waits: [] };
      const ready = s.problem() === null && s.status !== null;
      const read = ready && s.status ? await s.status() : null;
      return { wanted: true, ready, loggedIn: read?.loggedIn === true, waits: s.waits(), ...(read?.unknown ? { unknown: true } : {}) };
    },
    oneSignIn: async () => (d.oneSignIn?.active() ? readOneSignIn(d.oneSignIn) : { active: false }),
  };
}
