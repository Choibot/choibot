// server/setup/tour.test.ts — the tour store (design C2–C5): a new install starts with Set-up
// alone and each step opens its rooms; an existing console gets every room at the upgrade and
// keeps its old list; a room never closes; the routes are the paired user's alone.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";
import { CHIEF_ERR, makeGate } from "../chief/gate.js";
import { NEEDS_PAIRING } from "./actions.js";
import { registerSetupApi } from "./api.js";
import { HELPER_PR, STEPS, TOUR_STEPS, runSteps, type Probes, type StepId, type StepState, type StepStatus } from "./steps.js";
import type { AgentRecord } from "../agents/store.js";
import { HINTS, ROOMS, TOUR_LIVE, TourStore, helperCard, leadCard, registerTourApi, tourEligible, watchTour, type HelperCard, type LeadCard, type RoomId, type TourRecord } from "./tour.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "setup-tour-")); file = join(dir, "tour.json"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const onDisk = (): TourRecord => JSON.parse(readFileSync(file, "utf8")) as TourRecord;

function store(o: { eligible?: boolean; existing?: () => Promise<boolean>; ticketWaits?: () => Promise<boolean>; helperExists?: () => Promise<boolean> } = {}) {
  const changes: number[] = [];
  const logs: string[] = [];
  const s = new TourStore({
    file, eligible: o.eligible ?? true,
    existing: o.existing ?? (async () => false),
    ticketWaits: o.ticketWaits ?? (async () => false),
    helperExists: o.helperExists ?? (async () => false),
    now: () => 1_000, log: (l) => logs.push(l), onChange: () => changes.push(1),
  });
  return { s, changes, logs };
}

// The tour list with each step in the state asked (todo for every other step).
const rows = (states: Partial<Record<StepId, StepState>>): StepStatus[] =>
  TOUR_STEPS.map((st) => ({ id: st.id, title: st.title, why: st.why, state: states[st.id] ?? "todo", text: "", ...(st.optional ? { optional: true } : {}) }) as StepStatus);

describe("which console can have a tour (lead review F7)", () => {
  it("the switch is on (T3: the page has the tour's helper card)", () => {
    expect(TOUR_LIVE).toBe(true);
  });

  it("the server decides before any agent of the run can make a record (the fleet master, the Coordinator, a lead): such a record would read as an existing console", () => {
    const index = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "index.ts"), "utf8");
    const decided = index.indexOf("await tour.view()");
    expect(decided).toBeGreaterThan(0);
    expect(index).not.toContain("void tour.view()");
    for (const call of ["makeSpawnDeps(", "ensureCoordinator(", "ensureFleetMaster(", "ensureFleetMasterAtBoot(", "ensureLeadRuntimes(", "bootLeads(", "app.listen("]) {
      const at = index.indexOf(call, index.indexOf("async function main"));
      expect(at, call).toBeGreaterThan(decided);
    }
  });

  it("only a new install where leads run, with the chief of staff sound; every other console: the old list", () => {
    const yes = { live: true, newInstall: true, chiefOk: true, leadsRun: true };
    expect(tourEligible(yes)).toBe(true);
    for (const k of Object.keys(yes) as (keyof typeof yes)[]) expect(tourEligible({ ...yes, [k]: false }), k).toBe(false);
  });

  it("the server asks tourEligible with the switch, a new install, a sound chief and the lead areas", () => {
    const index = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "index.ts"), "utf8");
    expect(index.match(/new TourStore\(/g)).toHaveLength(1);
    expect(index).toContain("eligible: tourEligible({ live: TOUR_LIVE, newInstall: newInstall(), chiefOk: !!chief && chief.misconfigured === null, leadsRun: !!areas }),");
  });
});

describe("the start: a new install gets the tour, every other console gets every room", () => {
  it("a new install with no record and no work: Set-up alone, in the tour order", async () => {
    const { s } = store();
    expect(await s.view()).toEqual({ tour: true, allOpen: false, rooms: ["setup"], hints: {} });
    expect(await s.order()).toBe(true);
    expect(onDisk()).toEqual({ v: 1, startedAt: 1_000, opened: ["setup"], seen: [], allOpen: false });
  });

  it("an existing console at the upgrade (an agent record, a pull request ticket): every room, the old list, written once", async () => {
    let existing = true;
    const { s } = store({ existing: async () => existing });
    expect(await s.view()).toEqual({ tour: false, allOpen: true, rooms: [...ROOMS], hints: {} });
    expect(await s.order()).toBe(false);
    expect(onDisk()).toEqual({ v: 1, startedAt: 1_000, opened: [], seen: [], allOpen: true, from: "upgrade" });
    // The record decides from now on: a console with no agent left keeps every room.
    existing = false;
    const again = store({ existing: async () => existing }).s;
    expect(await again.view()).toMatchObject({ tour: false, allOpen: true });
  });

  it("an install with the old names, or with no chief of staff: no tour and no file", async () => {
    const { s } = store({ eligible: false, existing: async () => { throw new Error("never asked"); } });
    expect(await s.view()).toEqual({ tour: false, allOpen: true, rooms: [...ROOMS], hints: {} });
    expect(await s.order()).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("a check of the console's work that fails: every room, no file, and the next read asks again", async () => {
    let fail = true;
    const { s, logs } = store({ existing: async () => { if (fail) throw new Error("EIO"); return false; } });
    expect(await s.view()).toMatchObject({ tour: false, allOpen: true });
    expect(existsSync(file)).toBe(false);
    expect(logs.join("\n")).toMatch(/EIO/);
    fail = false;
    expect(await s.view()).toMatchObject({ tour: true, rooms: ["setup"] });
  });

  it("a file that does not read as a record: every room, and the file stays as it is", async () => {
    writeFileSync(file, "{ not json");
    const { s, logs } = store();
    expect(await s.view()).toMatchObject({ tour: false, allOpen: true, rooms: [...ROOMS] });
    expect(await s.order()).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    writeFileSync(file, JSON.stringify({ v: 2, opened: "all" }));
    expect(await store().s.view()).toMatchObject({ allOpen: true });
    expect(logs.length).toBeGreaterThan(0);
  });

  it("a tour.json that cannot be read (not a missing file): every room on each read, one log line per process", async () => {
    mkdirSync(file);
    const { s, logs } = store();
    for (let n = 0; n < 3; n++) expect((await s.view()).allOpen).toBe(true);
    expect(logs.filter((l) => l.includes("tour.json did not read"))).toHaveLength(1);
  });

  it("the record is the server's: a second store on the same file (a restart, another device) reads the same rooms", async () => {
    const a = store().s;
    await a.observe(rows({ install: "done", claude: "done", github: "done" }));
    const b = store({ existing: async () => true }).s;
    expect((await b.view()).rooms).toEqual(["setup", "usage", "github"]);
  });
});

describe("a step opens its rooms (design C2)", () => {
  it("claude: the usage line; github: GitHub; lead: Leads; the lead's helper: Agents", async () => {
    const { s } = store();
    await s.observe(rows({ install: "done", claude: "done" }));
    expect((await s.view()).rooms).toEqual(["setup", "usage"]);
    await s.observe(rows({ install: "done", claude: "done", github: "done" }));
    expect((await s.view()).rooms).toEqual(["setup", "usage", "github"]);
    await s.observe(rows({ claude: "done", github: "done", lead: "done" }));
    expect((await s.view()).rooms).toEqual(["setup", "usage", "github", "leads"]);
    await s.observe(rows({ claude: "done", github: "done", lead: "done", agent: "done" }));
    expect((await s.view()).rooms).toEqual(["setup", "usage", "github", "leads", "agents"]);
  });

  it("Agents: when the lead is done and a helper of a lead exists, with S8 still to do; not before the lead", async () => {
    let helper = false;
    const { s } = store({ helperExists: async () => helper });
    await s.observe(rows({ claude: "done", github: "done", lead: "done" }));
    expect((await s.view()).rooms).not.toContain("agents");
    helper = true;
    await s.observe(rows({ claude: "done", github: "done" }));
    expect((await s.view()).rooms).not.toContain("agents");
    await s.observe(rows({ claude: "done", github: "done", lead: "done", agent: "todo" }));
    expect((await s.view()).rooms).toContain("agents");
  });

  it("a failed read of the helpers opens nothing and writes a log line", async () => {
    const { s, logs } = store({ helperExists: async () => { throw new Error("disk"); } });
    await s.observe(rows({ claude: "done", github: "done", lead: "done" }));
    expect((await s.view()).rooms).not.toContain("agents");
    expect(logs.join("\n")).toContain("disk");
  });

  it("the Queue: when the pin step is the turn and a ticket waits (a pin or a pull request ticket); not for the turn alone", async () => {
    let waits = false;
    const { s } = store({ ticketWaits: async () => waits });
    const turn = rows({ claude: "done", github: "done", lead: "done", agent: "done", merge: "todo" });
    await s.observe(turn);
    expect((await s.view()).rooms).not.toContain("queue");
    waits = true;
    await s.observe(rows({ claude: "done", github: "done", lead: "done", agent: "done", merge: "blocked" }));
    expect((await s.view()).rooms).not.toContain("queue");
    await s.observe(turn);
    expect((await s.view()).rooms).toContain("queue");
  });

  it("the end of S9 (a pin ticket answered Pin or No, or the merge): every room", async () => {
    const { s } = store();
    await s.observe(rows({ merge: "done" }));
    expect(await s.view()).toMatchObject({ tour: true, allOpen: false, rooms: [...ROOMS] });
  });

  it("a room never closes: a later failed check (an ended sign-in) does not hide it", async () => {
    const { s } = store();
    await s.observe(rows({ claude: "done", github: "done" }));
    await s.observe(rows({ claude: "todo", github: "blocked" }));
    expect((await s.view()).rooms).toEqual(["setup", "usage", "github"]);
  });

  it("writes and tells the page only when a room opens", async () => {
    const { s, changes } = store();
    await s.view();
    await s.observe(rows({ claude: "done" }));
    const once = readFileSync(file, "utf8");
    await s.observe(rows({ claude: "done" }));
    await s.observe(rows({}));
    expect(changes.length).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(once);
  });

  it("a console with every room (the upgrade, or no tour) opens nothing and writes nothing", async () => {
    const up = store({ existing: async () => true });
    await up.s.view();
    const before = readFileSync(file, "utf8");
    await up.s.observe(rows({ claude: "done", merge: "done" }));
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(up.changes.length).toBe(0);
  });
});

// The facts of S8 and S9 expire (a closed ticket is deleted after 30 days, a closed helper record
// after 7, a lead can be removed): the end of the tour is on record, written one time.
describe("the end of the tour is kept in tour.json", () => {
  it("the end of S9 writes `ended` one time; a later read writes nothing, and an open S9 does not take it away", async () => {
    const { s, changes } = store();
    expect(await s.ended()).toBe(false);
    await s.observe(rows({ merge: "done" }));
    expect(onDisk()).toMatchObject({ v: 1, ended: 1_000 });
    expect(await s.ended()).toBe(true);
    const once = readFileSync(file, "utf8");
    await s.observe(rows({ merge: "done" }));
    await s.observe(rows({ merge: "todo" }));
    expect(readFileSync(file, "utf8")).toBe(once);
    expect(changes.length).toBe(1);
    expect(await s.ended()).toBe(true);
  });

  it("an old tour.json with no `ended` reads as not ended; the next read with S9 done writes it, also when no room opens", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, startedAt: 5, opened: [...ROOMS], seen: [], allOpen: false }));
    const { s, changes } = store();
    expect(await s.view()).toMatchObject({ tour: true, rooms: [...ROOMS] });
    expect(await s.ended()).toBe(false);
    await s.observe(rows({ merge: "todo" }));
    expect(changes.length).toBe(0);
    await s.observe(rows({ merge: "done" }));
    expect(onDisk()).toEqual({ v: 1, startedAt: 5, opened: [...ROOMS], seen: [], allOpen: false, ended: 1_000 });
    expect(changes.length).toBe(1);
  });

  it("after Open all rooms (Skip), the end of S9 still writes it", async () => {
    const { s } = store();
    await s.openAll();
    await s.observe(rows({ merge: "done" }));
    expect(onDisk()).toMatchObject({ allOpen: true, ended: 1_000 });
    expect(await s.ended()).toBe(true);
  });

  it("a restart (a new store on the same file) keeps the end", async () => {
    await store().s.observe(rows({ merge: "done" }));
    const again = store({ existing: async () => true }).s;
    expect(await again.ended()).toBe(true);
    expect(await again.order()).toBe(true);
  });

  it("no end with no tour: the upgrade record never gets one; an `ended` that is not a time is no record", async () => {
    const up = store({ existing: async () => true });
    await up.s.observe(rows({ merge: "done" }));
    expect(onDisk().ended).toBeUndefined();
    expect(await up.s.ended()).toBe(false);
    expect(await store({ eligible: false }).s.ended()).toBe(false);
    writeFileSync(file, JSON.stringify({ v: 1, startedAt: 5, opened: ["setup"], seen: [], allOpen: false, ended: "yes" }));
    const bad = store().s;
    expect(await bad.view()).toMatchObject({ tour: false, allOpen: true });
    expect(await bad.ended()).toBe(false);
  });
});

describe("hints, seen, and Open all rooms", () => {
  it("a new room has its one line until the first visit", async () => {
    const { s } = store();
    await s.observe(rows({ claude: "done", github: "done", lead: "done" }));
    expect((await s.view()).hints).toEqual({ github: HINTS.github, leads: HINTS.leads });
    await s.seen("github");
    expect((await s.view()).hints).toEqual({ leads: HINTS.leads });
    expect(onDisk().seen).toEqual(["github"]);
  });

  it("the hints are the words of the design, one short line each", () => {
    expect(HINTS).toEqual({
      github: "Your repos and their pull requests.",
      leads: "Your lead. Tell it what to build.",
      agents: "Helpers work here. Watch any time.",
      queue: "You decide here.",
    });
  });

  it("a visit to a room that is closed (a link of the Queue or Telegram, a typed address) opens it", async () => {
    const { s, changes } = store();
    await s.seen("server");
    expect((await s.view()).rooms).toEqual(["setup", "server"]);
    expect(changes.length).toBe(1);
  });

  it("Open all rooms: every room at once, no hint; the tour order stays (the rail keeps the steps left)", async () => {
    const { s, changes } = store();
    await s.observe(rows({ claude: "done", github: "done" }));
    await s.openAll();
    expect(await s.view()).toEqual({ tour: true, allOpen: true, rooms: [...ROOMS], hints: {} });
    expect(await s.order()).toBe(true);
    expect(onDisk().allOpen).toBe(true);
    expect(changes.length).toBe(2);
  });

  it("with no tour, seen and Open all rooms write nothing", async () => {
    const { s } = store({ eligible: false });
    await s.seen("queue");
    await s.openAll();
    expect(existsSync(file)).toBe(false);
  });
});

// ------------------------------------------------------------------ the list of an existing console

// Every probe of the old list answers as on a console in use (the step checks are not the point).
const PROBES: Partial<Probes> = {
  box: async () => ({ linux: true, node: "22.11.0", userServices: true, missingTools: [], checkout: true, settings: true, queue: true, staysOn: true, unknownFailures: 0, service: "running", answers: true }),
  claude: async () => ({ installed: true, loggedIn: true }),
  access: async () => ({ state: "ready" }),
  github: async () => ({ installed: true, login: "ada-dev", commitName: true }),
  repos: async () => ({ onBox: 1, canPush: "shop", local: 0, firstLocal: null }),
  devices: async () => ({ pairing: true, count: 2 }),
  agents: async () => ({ started: 1, running: 0, pullRequests: 1, tickets: true }),
  leadAgents: async () => ({ started: 0, running: 0, waiting: 0, pullRequests: 0, tickets: 0, pins: 0 }),
  merged: async () => ({ count: 0 }),
  leads: async () => ({ on: true, live: 0 }),
};

describe("an existing console at the upgrade: the list as it was (hard rule)", () => {
  it("an agent record on file: no tour, every step of the old list in the old order, no new required step", async () => {
    const { s } = store({ existing: async () => true });
    const app = Fastify();
    registerSetupApi(app, { probes: () => PROBES, newInstall: true, tour: () => s.order(), onSteps: (st) => s.observe(st), log: () => {} });
    await app.ready();
    const body = (await app.inject({ method: "GET", url: "/api/setup/steps" })).json() as { steps: StepStatus[]; tour?: true };
    expect(body.tour).toBeUndefined();
    // The same probes on the list of every console before the tour: the same rows, in the same order.
    const before = await runSteps(PROBES, { steps: STEPS });
    expect(body.steps.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(body.steps.filter((r) => !r.optional).map((r) => r.id)).toEqual(before.filter((r) => !r.optional).map((r) => r.id));
    expect(await s.view()).toMatchObject({ allOpen: true, rooms: [...ROOMS] });
    await app.close();
  });

  it("a new install: the tour order, and the read of the list opens the rooms of its done steps", async () => {
    const { s } = store();
    const app = Fastify();
    registerSetupApi(app, { probes: () => PROBES, newInstall: true, tour: () => s.order(), onSteps: (st) => s.observe(st), log: () => {} });
    await app.ready();
    const body = (await app.inject({ method: "GET", url: "/api/setup/steps" })).json() as { steps: StepStatus[]; tour?: true };
    expect(body.tour).toBe(true);
    expect(body.steps.map((r) => r.id)).toEqual(TOUR_STEPS.map((r) => r.id));
    expect((await s.view()).rooms).toEqual(["setup", "usage", "github"]);
    await app.close();
  });

  it("a tour store that fails to open rooms never fails the list", async () => {
    const app = Fastify();
    const logs: string[] = [];
    registerSetupApi(app, { probes: () => PROBES, tour: () => true, onSteps: async () => { throw new Error("disk full"); }, log: (l) => logs.push(l) });
    await app.ready();
    const r = await app.inject({ method: "GET", url: "/api/setup/steps" });
    expect(r.statusCode).toBe(200);
    expect(logs.join("\n")).toMatch(/disk full/);
    await app.close();
  });
});

describe("the tour keeps its end when its facts expire (the list, the home and a restart)", () => {
  // A tour console at its end: a lead, the pin ticket of its helper, the person's answer.
  const AT_END: Partial<Probes> = {
    ...PROBES, leads: async () => ({ on: true, live: 1 }), answered: async () => ({ count: 1 }),
    leadAgents: async () => ({ started: 1, running: 0, waiting: 0, pullRequests: 0, tickets: 1, pins: 1 }),
  };
  // Later: the ticket and the helper record are deleted, and the lead is removed. Nothing merged.
  const GONE: Partial<Probes> = { ...PROBES, leads: async () => ({ on: true, live: 0 }), answered: async () => ({ count: 0 }) };
  async function setupApp(s: TourStore, probes: Partial<Probes>) {
    const app = Fastify();
    registerSetupApi(app, { probes: () => probes, newInstall: true, tour: () => s.order(), ended: () => s.ended(), onSteps: (st) => s.observe(st), log: () => {} });
    await app.ready();
    return {
      home: async () => ((await app.inject({ method: "GET", url: "/api/setup/home" })).json() as { home: boolean }).home,
      list: async () => (await app.inject({ method: "GET", url: "/api/setup/steps" })).json() as { steps: StepStatus[]; home: boolean },
      close: () => app.close(),
    };
  }
  const row = (steps: StepStatus[], id: StepId) => steps.find((r) => r.id === id)!;

  it("the end is written at the read that sees S9 done; after a restart with the facts gone, S8 and S9 stay done and the home stays false", async () => {
    const first = await setupApp(store().s, AT_END);
    const end = await first.list();
    expect(row(end.steps, "merge").state).toBe("done");
    expect(end.home).toBe(false);
    expect(onDisk().ended).toBe(1_000);
    await first.close();
    // A restart: a new store on the same file.
    const later = await setupApp(store({ existing: async () => true }).s, GONE);
    expect(await later.home()).toBe(false);
    const list = await later.list();
    expect(row(list.steps, "agent")).toMatchObject({ state: "done", text: HELPER_PR });
    expect(row(list.steps, "merge")).toMatchObject({ state: "done", text: "Answered" });
    expect(list.home).toBe(false);
    expect(onDisk().ended).toBe(1_000);
    await later.close();
  });

  it("an old tour.json with no end, and S9 done by its facts: the next read writes the end", async () => {
    writeFileSync(file, JSON.stringify({ v: 1, startedAt: 5, opened: [...ROOMS], seen: [], allOpen: true }));
    const a = await setupApp(store().s, AT_END);
    expect((await a.list()).home).toBe(false);
    expect(onDisk()).toEqual({ v: 1, startedAt: 5, opened: [...ROOMS], seen: [], allOpen: true, ended: 1_000 });
    await a.close();
  });
});

// ------------------------------------------------------------------------------ the routes

const USER = "user-token";
const HOOK = "hook-token";
type H = Record<string, string>;
const user: H = { [USER_HEADER]: USER };
const agentOf = (id: string): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: HOOK });
const KINDS: Record<string, string | undefined> = { w1: undefined, "lead-app": "lead", "fleet-master": "fleet-master", coordinator: "coordinator" };

async function routes(o: { gate?: boolean; misconfigured?: string | null; existing?: boolean; eligible?: boolean; steps?: () => Promise<unknown>; stepsWaitMs?: number } = {}) {
  const app = Fastify();
  const agents = { load: async (id: string) => (id in KINDS ? ({ id, hookToken: HOOK, ...(KINDS[id] ? { kind: KINDS[id] } : {}) } as never) : null) };
  const gate = makeGate({
    misconfigured: o.misconfigured ?? null, userAuth: "log",
    deps: { devices: { verify: async (t: string) => (t === USER ? { label: "laptop", createdAt: 1, lastUsedAt: 1 } : null) }, agents },
  });
  const { s, changes } = store({ eligible: o.eligible ?? true, existing: async () => o.existing === true });
  let reads = 0;
  registerTourApi(app, {
    ...(o.gate === false ? {} : { gate }),
    store: s,
    steps: o.steps ?? (async () => { reads++; await s.observe(rows({ claude: "done", github: "done" })); }),
    ...(o.stepsWaitMs !== undefined ? { stepsWaitMs: o.stepsWaitMs } : {}),
  });
  await app.ready();
  return { app, s, changes, reads: () => reads };
}

const TOUR_ROUTES: [method: "GET" | "POST", url: string, body?: unknown][] = [
  ["GET", "/api/setup/tour"],
  ["POST", "/api/setup/tour/open-all", {}],
  ["POST", "/api/setup/tour/seen", { room: "queue" }],
];

describe("the routes: the paired user's alone (an agent cannot change the user's view)", () => {
  it("the user reads the rooms (the read checks the steps first), opens all, marks a room seen", async () => {
    const { app, reads } = await routes();
    const r = await app.inject({ method: "GET", url: "/api/setup/tour", headers: user });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ tour: true, allOpen: false, rooms: ["setup", "usage", "github"], hints: { github: HINTS.github } });
    expect(reads()).toBe(1);
    const seen = await app.inject({ method: "POST", url: "/api/setup/tour/seen", headers: user, payload: { room: "github" } });
    expect(seen.json()).toMatchObject({ hints: {} });
    const all = await app.inject({ method: "POST", url: "/api/setup/tour/open-all", headers: user, payload: {} });
    expect(all.json()).toMatchObject({ allOpen: true, rooms: [...ROOMS] });
    // With every room open, a read checks no step.
    await app.inject({ method: "GET", url: "/api/setup/tour", headers: user });
    expect(reads()).toBe(1);
    await app.close();
  });

  it("a slow read of the steps: the answer does not wait for it (the sidebar holds its rows for this answer); its rooms come by the event", async () => {
    let end = (): void => {};
    let s: TourStore | null = null;
    const slow = () => new Promise<void>((done) => { end = done; }).then(() => s!.observe(rows({ github: "done" })));
    const r0 = await routes({ steps: slow, stepsWaitMs: 20 });
    s = r0.s;
    const t0 = Date.now();
    const r = await r0.app.inject({ method: "GET", url: "/api/setup/tour", headers: user });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.json()).toEqual({ tour: true, allOpen: false, rooms: ["setup"], hints: {} });
    expect(r0.changes).toHaveLength(0);
    end();
    await vi.waitFor(() => expect(r0.changes).toHaveLength(1));
    expect((await s.view()).rooms).toEqual(["setup", "github"]);
    await r0.app.close();
  });

  it("a read of the steps that fails: the answer is the rooms of the record, and the cause goes to the log", async () => {
    const { app } = await routes({ steps: async () => { throw new Error("probe down"); } });
    const r = await app.inject({ method: "GET", url: "/api/setup/tour", headers: user });
    expect(r.json()).toEqual({ tour: true, allOpen: false, rooms: ["setup"], hints: {} });
    await app.close();
  });

  it("a worker, a lead, the fleet master, the Coordinator and a wrong agent token: pair-required on every route, and nothing changes", async () => {
    const { app, s, reads } = await routes();
    await s.view();
    const before = readFileSync(file, "utf8");
    for (const h of [agentOf("w1"), agentOf("lead-app"), agentOf("fleet-master"), agentOf("coordinator"), { ...agentOf("w1"), [AGENT_TOKEN_HEADER]: "forged" }]) {
      for (const [method, url, payload] of TOUR_ROUTES) {
        const r = await app.inject({ method, url, headers: h, ...(payload !== undefined ? { payload: payload as object } : {}) });
        expect(r.statusCode, `${method} ${url} ${JSON.stringify(h)}`).toBe(403);
        expect(r.json()).toMatchObject({ error: CHIEF_ERR.pairRequired });
      }
    }
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(reads()).toBe(0);
    await app.close();
  });

  // Lead review F1 of #186: a device that is not paired yet (basic protection: a Telegram-mode
  // console, or a second device after the first-run lock) shows the console. A refused read gave it
  // every room, and the rooms closed after its pairing. It reads the rooms as they are: no read of
  // the steps (no probe, no GitHub call for a caller with no device), no write; the writes stay the
  // paired user's.
  it("a device that is not paired: the rooms as they are, read only; the writes are pair-required", async () => {
    const { app, s, reads } = await routes();
    await s.observe(rows({ claude: "done" }));
    const before = readFileSync(file, "utf8");
    for (const h of [{}, { [USER_HEADER]: "stolen" }]) {
      const r = await app.inject({ method: "GET", url: "/api/setup/tour", headers: h });
      expect(r.statusCode, JSON.stringify(h)).toBe(200);
      expect(r.json()).toEqual({ tour: true, allOpen: false, rooms: ["setup", "usage"], hints: {} });
      for (const [method, url, payload] of TOUR_ROUTES.slice(1)) {
        const w = await app.inject({ method, url, headers: h, payload: payload as object });
        expect(w.statusCode, `${method} ${url} ${JSON.stringify(h)}`).toBe(403);
        expect(w.json()).toMatchObject({ error: CHIEF_ERR.pairRequired });
      }
    }
    expect(reads()).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(before);
    await app.close();
  });

  it("a chief of staff that is misconfigured: 503 on every route", async () => {
    const { app } = await routes({ misconfigured: "CHIEF_CONSOLE_URL is missing" });
    for (const [method, url, payload] of TOUR_ROUTES) {
      expect((await app.inject({ method, url, headers: user, ...(payload !== undefined ? { payload: payload as object } : {}) })).statusCode).toBe(503);
    }
    await app.close();
  });

  it("no chief of staff (no pairing): the read says every room is open; the writes need a paired device", async () => {
    const { app } = await routes({ gate: false, eligible: false });
    expect((await app.inject({ method: "GET", url: "/api/setup/tour" })).json()).toEqual({ tour: false, allOpen: true, rooms: [...ROOMS], hints: {} });
    for (const [method, url, payload] of TOUR_ROUTES.slice(1)) {
      const r = await app.inject({ method, url, payload: payload as object });
      expect(r.statusCode).toBe(403);
      expect(r.json()).toEqual(NEEDS_PAIRING);
    }
    expect(existsSync(file)).toBe(false);
    await app.close();
  });

  it("seen takes only a room of the console", async () => {
    const { app } = await routes();
    for (const payload of [{}, { room: "the-roof" }, { room: 3 }, { room: "queue", more: 1 }]) {
      expect((await app.inject({ method: "POST", url: "/api/setup/tour/seen", headers: user, payload })).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const ok = await app.inject({ method: "POST", url: "/api/setup/tour/seen", headers: user, payload: { room: "queue" satisfies RoomId } });
    expect(ok.statusCode).toBe(200);
    await app.close();
  });
});

// ------------------------------------------------------------------------------ the watch

// Lead review F4 of #186: the room of the next step opens on the event that makes it, not on a
// poll of the page. One read of the steps per burst of events, at most one per gap.
describe("the watch: an event that can open the next room reads the steps once", () => {
  const HELPER = "w-helper";
  function watched(o: { start?: Partial<Record<StepId, StepState>>; next?: StepStatus[]; ticketWaits?: boolean; eligible?: boolean; gapMs?: number } = {}) {
    // The ticket comes after the start (set pr()).
    let pr = false;
    const t = store({ eligible: o.eligible ?? true, ticketWaits: async () => pr && o.ticketWaits === true });
    let kept: { steps: StepStatus[] } | null = null;
    let next = o.next ?? rows({ claude: "done", github: "done", lead: "done", agent: "done" });
    const at: number[] = [];
    let emits = 0;
    const on = watchTour({
      store: t.s,
      helper: async (id) => (id === HELPER ? { status: "running", closed: false, removed: false, waits: false } : null),
      forget: () => { kept = null; },
      read: async () => { at.push(Date.now()); await t.s.observe(next); kept = { steps: next }; return kept; },
      last: () => kept,
      emit: () => { emits++; },
      delayMs: 5, gapMs: o.gapMs ?? 50,
    });
    return {
      ...t, on,
      ready: async () => { const start = rows(o.start ?? { claude: "done", github: "done", lead: "done" }); await t.s.observe(start); t.changes.length = 0; kept = { steps: start }; },
      set: (r: StepStatus[]) => { next = r; },
      pr: () => { pr = true; },
      reads: () => at.length, at, emits: () => emits,
    };
  }
  const status = (agentId: string) => ({ type: "agent-status", agentId, status: "running" });
  const settle = () => new Promise((done) => setTimeout(done, 30));

  it("a lead's helper starts while Agents is closed: one read opens the room, and its own event tells the page", async () => {
    const w = watched();
    await w.ready();
    w.on(status(HELPER));
    await vi.waitFor(() => expect(w.reads()).toBe(1));
    await vi.waitFor(async () => expect((await w.s.view()).rooms).toContain("agents"));
    expect(w.changes).toHaveLength(1);
    // The opening sent the "tour" event (onChange): no second event for the same read.
    expect(w.emits()).toBe(0);
  });

  it("the lead, the fleet master, the Coordinator or an agent of the user: no read", async () => {
    const w = watched();
    await w.ready();
    for (const id of ["lead-app", "fleet-master", "coordinator", "w-user"]) w.on(status(id));
    await settle();
    expect(w.reads()).toBe(0);
  });

  it("a burst of events: one read; the next event waits for the gap", async () => {
    const w = watched({ next: rows({ claude: "done", github: "done", lead: "done" }), gapMs: 80 });
    await w.ready();
    for (let n = 0; n < 5; n++) w.on({ type: "agent-closed", agentId: HELPER });
    await vi.waitFor(() => expect(w.reads()).toBe(1));
    w.on({ type: "agent-reopened", agentId: HELPER });
    await vi.waitFor(() => expect(w.reads()).toBe(2));
    expect(w.at[1] - w.at[0]).toBeGreaterThanOrEqual(75);
    await settle();
    expect(w.reads()).toBe(2);
  });

  it("the helper waits for the login: no room opens, the card changes, so the page hears one \"tour\" event", async () => {
    const waits = rows({ claude: "done", github: "done", lead: "done" }).map((r) => (r.id === "agent" ? { ...r, text: "Your lead's helper waits for a Claude login." } : r));
    const w = watched({ next: waits });
    await w.ready();
    w.on(status(HELPER));
    await vi.waitFor(() => expect(w.emits()).toBe(1));
    expect(w.changes).toHaveLength(0);
    // The same answer again: nothing new for the page.
    w.on(status(HELPER));
    await vi.waitFor(() => expect(w.reads()).toBe(2));
    await settle();
    expect(w.emits()).toBe(1);
  });

  it("a pull request ticket while a room is closed: one read, and the Queue opens", async () => {
    const w = watched({ start: { claude: "done", github: "done", lead: "done", agent: "done" }, next: rows({ claude: "done", github: "done", lead: "done", agent: "done" }), ticketWaits: true });
    await w.ready();
    expect((await w.s.view()).rooms).not.toContain("queue");
    w.pr();
    w.on({ type: "queue", item: { kind: "pr" } });
    await vi.waitFor(async () => expect((await w.s.view()).rooms).toContain("queue"));
    expect(w.reads()).toBe(1);
    // Another ticket kind is no step of the tour.
    w.on({ type: "queue", item: { kind: "question" } });
    await settle();
    expect(w.reads()).toBe(1);
  });

  it("a pin ticket while a room is closed: one read, and the Queue opens", async () => {
    const w = watched({ start: { claude: "done", github: "done", lead: "done", agent: "done" }, next: rows({ claude: "done", github: "done", lead: "done", agent: "done" }), ticketWaits: true });
    await w.ready();
    w.pr();
    w.on({ type: "queue", item: { kind: "question", pin: { widget: "w" } } });
    await vi.waitFor(async () => expect((await w.s.view()).rooms).toContain("queue"));
    expect(w.reads()).toBe(1);
  });

  it("Agents is open but S8 is still to do (no ticket yet): a helper's event reads the steps, so the card stays true", async () => {
    const w = watched({ start: { claude: "done", github: "done", lead: "done" } });
    await w.ready();
    await w.s.seen("agents");
    expect((await w.s.view()).rooms).toContain("agents");
    w.on(status(HELPER));
    await vi.waitFor(() => expect(w.reads()).toBe(1));
  });

  it("once Agents is open, a helper's event reads nothing (a helper flips its state on each turn)", async () => {
    const w = watched({ start: { claude: "done", github: "done", lead: "done", agent: "done" } });
    await w.ready();
    w.on(status(HELPER));
    await settle();
    expect(w.reads()).toBe(0);
  });

  it("every room open, or a console with no tour: no read at all", async () => {
    const all = watched();
    await all.ready();
    await all.s.openAll();
    all.on(status(HELPER));
    all.on({ type: "queue", item: { kind: "pr" } });
    const off = watched({ eligible: false });
    off.on(status(HELPER));
    off.on({ type: "queue", item: { kind: "pr" } });
    await settle();
    expect(all.reads() + off.reads()).toBe(0);
  });

  it("the server watches the hub with the helper rule of the step (setup/probes.ts isLeadHelper) and the card of the helper", () => {
    const index = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "index.ts"), "utf8");
    expect(index).toContain("hub.subscribe(watchTour({");
    expect(index).toMatch(/helper: async \(id\) => \{ const r = await store\.load\(id\); return r && isLeadHelper\(r\) \? helperCard\(r\) : null; \}/);
  });
});

// Review E: once the Agents room is open (S8 still to do), only an event that changes what the S8
// card shows reads the steps: a helper made, closed or removed, its status, its login wait. Not
// each turn or hook event (the hook sends agent-status on each prompt, stop and notification).
describe("the watch with the Agents room open: a change of the helper's card reads, a repeat does not", () => {
  afterEach(() => { vi.useRealTimers(); });

  function hubWatch(o: { rooms?: RoomId[] } = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // A fake hub: what index.ts does with the real one.
    type Ev = { type: string; agentId?: string; status?: string };
    const subs: ((e: Ev) => void)[] = [];
    const hub = { subscribe: (f: (e: Ev) => void) => { subs.push(f); }, emitEvent: (e: Ev) => { for (const f of subs) f(e); } };
    const cards = new Map<string, HelperCard>([["h1", { status: "running", closed: false, removed: false, waits: false }]]);
    let reads = 0;
    const kept = { steps: rows({ claude: "done", github: "done", lead: "done" }) };
    const view = { tour: true, allOpen: false, rooms: o.rooms ?? ["agents"] };
    hub.subscribe(watchTour({
      store: { view: async () => view } as unknown as TourStore,
      helper: async (id) => cards.get(id) ?? null,
      forget: () => {}, read: async () => { reads++; return kept; }, last: () => kept, emit: () => {},
      delayMs: 5, gapMs: 10, log: () => {},
    }));
    // One event, then the watch's own timer (no real wait).
    const event = async (e: Ev): Promise<void> => {
      hub.emitEvent(e);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
    };
    const card = (id: string, c: Partial<HelperCard>) => { cards.set(id, { ...cards.get(id)!, ...c }); };
    return { event, card, cards, reads: () => reads };
  }
  const st = (agentId: string, status = "running") => ({ type: "agent-status", agentId, status });

  it("a first sight reads; the same card again (each turn, each hook event) reads nothing", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    expect(w.reads()).toBe(1);
    for (let n = 0; n < 4; n++) await w.event(st("h1"));
    expect(w.reads()).toBe(1);
  });

  it("a change of the status reads", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    w.card("h1", { status: "idle" });
    await w.event(st("h1", "idle"));
    expect(w.reads()).toBe(2);
    await w.event(st("h1", "idle"));
    expect(w.reads()).toBe(2);
  });

  it("the end of a helper's background work reads (the event agent-bg)", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    w.card("h1", { status: "idle" });
    await w.event({ type: "agent-bg", agentId: "h1" });
    expect(w.reads()).toBe(2);
    await w.event({ type: "agent-bg", agentId: "h1" });
    expect(w.reads()).toBe(2);
  });

  it("a change of the login wait reads", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    w.card("h1", { waits: true });
    await w.event(st("h1"));
    expect(w.reads()).toBe(2);
    w.card("h1", { waits: false });
    await w.event(st("h1"));
    expect(w.reads()).toBe(3);
  });

  it("a helper closed, removed, or its record gone reads once each", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    w.card("h1", { closed: true });
    await w.event({ type: "agent-closed", agentId: "h1" });
    expect(w.reads()).toBe(2);
    w.card("h1", { removed: true });
    await w.event({ type: "agent-closed", agentId: "h1" });
    expect(w.reads()).toBe(3);
    // The record is gone: one read, then the id is no helper any more.
    w.cards.delete("h1");
    await w.event({ type: "agent-closed", agentId: "h1" });
    expect(w.reads()).toBe(4);
    await w.event({ type: "agent-closed", agentId: "h1" });
    expect(w.reads()).toBe(4);
  });

  it("a second helper made reads; an agent that is no helper never does", async () => {
    const w = hubWatch();
    await w.event(st("h1"));
    w.cards.set("h2", { status: "running", closed: false, removed: false, waits: false });
    await w.event(st("h2"));
    expect(w.reads()).toBe(2);
    await w.event(st("lead-shop"));
    await w.event(st("w-user"));
    expect(w.reads()).toBe(2);
  });

  it("while the Agents room is closed: each helper event reads, as before", async () => {
    const w = hubWatch({ rooms: [] });
    await w.event(st("h1"));
    await w.event(st("h1"));
    expect(w.reads()).toBe(2);
  });

  it("the card of a record: status, closed, removed, login wait", () => {
    const r = { id: "h1", kind: "worker", status: "idle", spawnedBy: "lead-shop" } as unknown as AgentRecord;
    expect(helperCard(r)).toEqual({ status: "idle", closed: false, removed: false, waits: false });
    expect(helperCard({ ...r, bg: [{ id: "s", kind: "sub", at: Date.now() }] }).status).toBe("running");
    expect(helperCard({ ...r, closedAt: 5, removedAt: 6, waitsLogin: { until: null, prompt: "" } })).toEqual({ status: "idle", closed: true, removed: true, waits: true });
  });
});

// Lead review 4: no event comes when the mission lead's own turn ends. A change of the status or
// the turn of the lead of a first mission in state "sent" reads the steps: that read starts the
// mission's quiet window (setup/mission.ts), and its timer moves the card to "stopped".
describe("the watch: a change of the first mission's lead (state \"sent\") reads, a repeat does not", () => {
  afterEach(() => { vi.useRealTimers(); });

  function leadWatch(o: { rooms?: RoomId[] } = {}) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // A fake hub: what index.ts does with the real one.
    type Ev = { type: string; agentId?: string; status?: string };
    const subs: ((e: Ev) => void)[] = [];
    const hub = { subscribe: (f: (e: Ev) => void) => { subs.push(f); }, emitEvent: (e: Ev) => { for (const f of subs) f(e); } };
    // The card of the mission's lead while the mission is "sent" (index.ts missionLead), else null.
    let lead: LeadCard | null = { status: "running", turnAt: null };
    let reads = 0;
    const kept = { steps: rows({ claude: "done", github: "done", lead: "done" }) };
    const view = { tour: true, allOpen: false, rooms: o.rooms ?? [] };
    hub.subscribe(watchTour({
      store: { view: async () => view } as unknown as TourStore,
      helper: async () => null,
      missionLead: async (id) => (id === "lead-shop" ? lead : null),
      forget: () => {}, read: async () => { reads++; return kept; }, last: () => kept, emit: () => {},
      delayMs: 5, gapMs: 10, log: () => {},
    }));
    // One event, then the watch's own timer (no real wait).
    const event = async (e: Ev): Promise<void> => {
      hub.emitEvent(e);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(20);
    };
    return { event, set: (c: LeadCard | null) => { lead = c; }, reads: () => reads };
  }
  const st = (agentId: string, status = "running") => ({ type: "agent-status", agentId, status });

  for (const rooms of [[], ["agents"]] as RoomId[][]) {
    it(`the lead's turn ends, a new turn, a new turn time: one read each; a repeat reads nothing (rooms: ${rooms.join() || "none"})`, async () => {
      const w = leadWatch({ rooms });
      await w.event(st("lead-shop"));
      expect(w.reads()).toBe(1);
      await w.event(st("lead-shop"));
      expect(w.reads()).toBe(1);
      w.set({ status: "idle", turnAt: 5 });
      await w.event(st("lead-shop", "idle"));
      expect(w.reads()).toBe(2);
      for (let n = 0; n < 3; n++) await w.event(st("lead-shop", "idle"));
      expect(w.reads()).toBe(2);
      w.set({ status: "running", turnAt: 5 });
      await w.event(st("lead-shop"));
      expect(w.reads()).toBe(3);
      w.set({ status: "running", turnAt: 9 });
      await w.event(st("lead-shop"));
      expect(w.reads()).toBe(4);
    });
  }

  it("a lead whose mission is not \"sent\", or another agent: no read", async () => {
    const w = leadWatch();
    w.set(null);
    await w.event(st("lead-shop", "idle"));
    await w.event(st("w-user"));
    await w.event(st("lead-other"));
    expect(w.reads()).toBe(0);
  });

  it("the card of a lead record: its status and its turn time", () => {
    const r = { id: "lead-shop", kind: "lead", status: "idle" } as unknown as AgentRecord;
    expect(leadCard(r)).toEqual({ status: "idle", turnAt: null });
    expect(leadCard({ ...r, status: "running", turnAt: 7 })).toEqual({ status: "running", turnAt: 7 });
  });

  it("the server gives the watch the lead's card only for the lead of a mission in state \"sent\"", () => {
    const index = readFileSync(join(fileURLToPath(new URL("..", import.meta.url)), "index.ts"), "utf8");
    const at = index.indexOf("hub.subscribe(watchTour({");
    const part = index.slice(at, index.indexOf("}));", at));
    expect(part).toMatch(/missionLead: async \(id\) => \{/);
    expect(part).toContain('mission?.lastState() === "sent" ? await mission.current() : null');
    expect(part).toContain("rec?.leadId !== id");
    expect(part).toContain("leadCard(r)");
  });
});
