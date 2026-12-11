// server/svc/api.test.ts — the routes of the services on the real gate, the real manager and the
// real stores. An agent proposes, reads and may ask for the restart of a running service (D2);
// the person alone starts, stops and removes.
// No test calls the real systemctl, journalctl or sudo: SvcCtl gets the fake user manager
// (testdata/fake-user-manager.ts), and every folder (units, cgroups, store, queue, data, the
// agents' work folders) is in a temp folder.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, USER_HEADER } from "../chief/auth.js";
import { CHIEF_ERR, makeGate, type ChiefGate } from "../chief/gate.js";
import { QueueStore } from "../chief/queue/store.js";
import { COORDINATOR_ID } from "../coordinator/paths.js";
import { OLD_NAMES } from "../names.mjs";
import { registerSvcApi, SVC_ERR } from "./api.js";
import { SvcCtl } from "./control.js";
import type { SvcHelper } from "./helper.js";
import { RESTART_ERR, SvcManager } from "./manager.js";
import { packDir } from "./pack.js";
import { SvcStore } from "./store.js";
import { FakeUserManager } from "./testdata/fake-user-manager.js";

const N = OLD_NAMES;
// The folder that holds the temp folder of each test, by its real path.
const TMP_ROOT = realpathSync("/tmp");
const USER = "user-token";
const HOOK = "hook-token";
const WORKER = { [AGENT_HEADER]: "w1", [AGENT_TOKEN_HEADER]: HOOK };
const LEAD = { [AGENT_HEADER]: "lead-app", [AGENT_TOKEN_HEADER]: HOOK };
const MASTER = { [AGENT_HEADER]: "fleet-master", [AGENT_TOKEN_HEADER]: HOOK };
const COORDINATOR = { [AGENT_HEADER]: COORDINATOR_ID, [AGENT_TOKEN_HEADER]: HOOK };
// The console's own account (the token of its CLI), not a person.
const OWN = "own-token";
const CONSOLE = { [CONSOLE_HEADER]: OWN };
const PERSON = { [USER_HEADER]: USER };
const KINDS: Record<string, string | undefined> = { w1: undefined, w2: undefined, "lead-app": "lead", "fleet-master": "fleet-master", [COORDINATOR_ID]: "coordinator" };

const ROUTES = [
  "GET /api/svc/services",
  "GET /api/svc/services/:name",
  "GET /api/svc/services/:name/logs",
  "POST /api/svc/proposals",
  "POST /api/svc/proposals/:id/not-now",
  "POST /api/svc/proposals/:id/start",
  "POST /api/svc/services/:name/agent-restart",
  "POST /api/svc/services/:name/remove",
  "POST /api/svc/services/:name/restart",
  "POST /api/svc/services/:name/start-again",
  "POST /api/svc/services/:name/stop",
];
// The routes of the person alone, in an order that each press can follow the one before.
const PRESSES = ["restart", "stop", "start-again", "remove"] as const;

let tmp = "";
let root = "";
let unitDir = "";
let work = "";
let src = "";
let store: SvcStore;
let queue: QueueStore;
let fake: FakeUserManager;
let ctl: SvcCtl;
let mgr: SvcManager;
let app: FastifyInstance;
let routes: string[] = [];
let logs: string[] = [];
let gate: ChiefGate;

function manager(helper: SvcHelper | null = null): SvcManager {
  return new SvcManager({
    store, ctl, queue, helper,
    units: helper
      ? { strong: { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 }, basic: null }
      : { strong: null, basic: { node: "/usr/bin/node", repoDir: "/opt/app", root } },
    slice: { memMb: 512, cpuPercent: 100 },
    dataRoot: join(tmp, "data"),
    wait: async () => fake.tick(),
    watchMs: 0,
    log: () => {},
  });
}

// The app on a manager. `strong`: the helper reads the folder, so the route checks no work folder.
async function serve(m: SvcManager, o: { strong?: boolean; misconfigured?: string } = {}): Promise<FastifyInstance> {
  await app?.close();
  gate = makeGate({
    misconfigured: o.misconfigured ?? null, userAuth: "log",
    deps: {
      consoleToken: { verify: (tok: string) => tok === OWN },
      devices: { verify: async (tok: string) => (tok === USER ? { label: "laptop", createdAt: 1, lastUsedAt: 1 } : null) },
      agents: { load: async (id: string) => (id in KINDS ? { id, hookToken: HOOK, kind: KINDS[id] } as never : null) },
    },
  });
  routes = [];
  app = Fastify();
  app.addHook("onRoute", (r) => { for (const method of [r.method].flat()) if (method !== "HEAD") routes.push(`${method} ${r.url}`); });
  registerSvcApi(app, {
    gate, manager: m, log: (s) => logs.push(s),
    workDir: o.strong ? null : async (id) => (id === "w1" || id === "w2" ? join(work, id) : null),
  });
  await app.ready();
  return app;
}

beforeEach(async () => {
  tmp = mkdtempSync(join(TMP_ROOT, "svc-api-"));
  root = join(tmp, "services");
  unitDir = join(tmp, "units");
  work = join(tmp, "work");
  src = join(work, "w1", "bot");
  mkdirSync(root, { mode: 0o750 });
  chmodSync(root, 0o750);
  for (const d of [src, join(work, "w2", "bot"), join(tmp, "outside")]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "bot.py"), "print(1)\n");
  }
  logs = [];
  store = new SvcStore(root);
  store.ensureLayout();
  queue = new QueueStore(join(tmp, "queue"));
  fake = new FakeUserManager({ unitDir, cgroupRoot: join(tmp, "cgroup"), n: N, uid: process.getuid!() });
  ctl = new SvcCtl({ run: fake.run, unitDir, cgroupRoot: join(tmp, "cgroup"), n: N });
  mgr = manager();
  await serve(mgr);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  // Only the folder that this test made, where it made it.
  expect(dirname(tmp)).toBe(TMP_ROOT);
  expect(basename(tmp).startsWith("svc-api-")).toBe(true);
  rmSync(tmp, { recursive: true, force: true });
});

const body = (o: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: "web", dir: src, about: "prints prices", argv: ["python3", "bot.py"], settings: { MODE: "fast" }, update: false, ...o });
const post = (url: string, headers: Record<string, string>, payload: object = {}) => app.inject({ method: "POST", url, headers, payload });
const get = (url: string, headers: Record<string, string> = PERSON) => app.inject({ method: "GET", url, headers });
const propose = (o: Record<string, unknown> = {}, headers: Record<string, string> = WORKER) => post("/api/svc/proposals", headers, body(o));

// A proposal of the worker, and what the person's Start sends for it.
async function proposed(name = "web"): Promise<{ id: string; ticketId: string; sha256: string }> {
  const r = await propose({ name });
  expect(r.statusCode).toBe(200);
  const { id, ticketId } = r.json() as { id: string; ticketId: string };
  return { id, ticketId, sha256: store.proposal(id)!.sha256 };
}
async function running(name = "web"): Promise<void> {
  const p = await proposed(name);
  expect((await post(`/api/svc/proposals/${p.id}/start`, PERSON, { sha256: p.sha256 })).statusCode).toBe(200);
}
const unitFiles = (): string[] => (existsSync(unitDir) ? readdirSync(unitDir).filter((f) => f.endsWith(".service")) : []);

describe("the routes of the services: the list of routes", () => {
  it("registers exactly these routes; agent-restart is the one route of a restart that is not the person's", () => {
    expect([...routes].sort()).toEqual(ROUTES);
    expect(routes.filter((r) => r.includes("restart") && !r.endsWith("/:name/restart"))).toEqual(["POST /api/svc/services/:name/agent-restart"]);
  });
});

describe("the routes of the services: only the person starts, stops and removes (R1)", () => {
  it("answers 403 to a worker, a lead, the master, the Coordinator, the console's own token and a caller with no credential, and changes nothing", async () => {
    await running("web");
    // The two callers nearest to a press are what their headers say.
    const levelOf = async (headers: Record<string, string>) => (await gate.caller({ headers } as never)).level;
    expect([await levelOf(COORDINATOR), await levelOf(CONSOLE)]).toEqual(["coordinator", "console"]);
    const p = await proposed("other");
    const before = { calls: fake.calls.length, record: store.record("web"), units: unitFiles(), logs: [...logs] };
    const urls = [
      `/api/svc/proposals/${p.id}/start`, `/api/svc/proposals/${p.id}/not-now`,
      ...PRESSES.map((a) => `/api/svc/services/web/${a}`),
    ];
    for (const headers of [WORKER, LEAD, MASTER, COORDINATOR, CONSOLE, {}, { [USER_HEADER]: "not-the-token" }] as Record<string, string>[]) {
      for (const url of urls) {
        const r = await post(url, headers, { sha256: p.sha256 });
        expect([url, r.statusCode, r.json()]).toEqual([url, 403, { error: CHIEF_ERR.pairRequired, userAuth: "log" }]);
      }
    }
    expect(fake.calls.length).toBe(before.calls);
    expect(store.record("web")).toEqual(before.record);
    expect(unitFiles()).toEqual(before.units);
    expect(store.proposal(p.id)).not.toBeNull();
    expect((await queue.get(p.ticketId))!.status).toBe("open");
    // No press of the person: no line of a press.
    expect(logs).toEqual(before.logs);
  });

  it("answers 200 to the person for each press, and each press is in the log with the device and its result", async () => {
    const p = await proposed("web");
    const start = await post(`/api/svc/proposals/${p.id}/start`, PERSON, { sha256: p.sha256 });
    expect([start.statusCode, start.json()]).toMatchObject([200, { name: "web", state: "running" }]);
    expect(fake.state("web").active).toBe("active");
    const states: string[] = [];
    for (const a of PRESSES) {
      const r = await post(`/api/svc/services/web/${a}`, PERSON);
      expect([a, r.statusCode]).toEqual([a, 200]);
      states.push(a === "remove" ? String((r.json() as { dataDir: string }).dataDir) : (r.json() as { state: string }).state);
    }
    expect(states).toEqual(["running", "stopped", "running", join(tmp, "data", "web")]);
    expect(store.record("web")).toBeNull();
    expect(unitFiles()).toEqual([]);

    const q = await proposed("other");
    const notNow = await post(`/api/svc/proposals/${q.id}/not-now`, PERSON);
    expect([notNow.statusCode, notNow.json()]).toEqual([200, { ok: true }]);
    expect(store.proposal(q.id)).toBeNull();
    expect((await queue.get(q.ticketId))!.status).toBe("withdrawn");

    expect(logs).toEqual([
      `[services] start ${p.id} by laptop: ok`, "[services] restart web by laptop: ok", "[services] stop web by laptop: ok",
      "[services] start-again web by laptop: ok", "[services] remove web by laptop: ok", `[services] not-now ${q.id} by laptop: ok`,
    ]);
  });

  it("a press for a state that does not allow it is 409, and for no such service 404; the log says that it was refused", async () => {
    await running("web");
    expect((await post("/api/svc/services/web/stop", PERSON)).statusCode).toBe(200);
    const restart = await post("/api/svc/services/web/restart", PERSON);
    expect([restart.statusCode, restart.json()]).toEqual([409, { error: "STATE" }]);
    // The first line is the Start of the set-up.
    expect(logs.slice(1)).toEqual(["[services] stop web by laptop: ok", "[services] restart web by laptop: 409 STATE"]);
    for (const a of PRESSES) {
      const r = await post(`/api/svc/services/nosuch/${a}`, PERSON);
      expect([a, r.statusCode, r.json()]).toEqual([a, 404, { error: "no such service" }]);
    }
    expect((await post("/api/svc/services/Not%20A%20Name/stop", PERSON)).statusCode).toBe(404);
    expect(logs.slice(3)).toEqual([
      ...PRESSES.map((a) => `[services] ${a} nosuch by laptop: 404 no such service`),
      "[services] stop Not A Name by laptop: 404 no such service",
    ]);
  });
});

describe("the routes of the services: only agent-restart reaches a restart that is not the person's (Lead Q4)", () => {
  it("one call of every other route, as the person and as an agent, never reaches it", async () => {
    const spy = vi.spyOn(mgr, "restartNotByPerson");
    for (const headers of [WORKER, LEAD, PERSON]) {
      // What each call needs is made new for each caller: a service that runs and an open proposal.
      if (!store.record("web")) await running("web");
      const p = store.proposals()[0] ?? await proposed("other");
      const sha256 = store.proposal(p.id)!.sha256;
      // Start and Not now are for one proposal: the Start goes first, and "remove" last.
      const order = routes.filter((r) => !r.endsWith("/agent-restart")).sort((a, b) => Number(a.endsWith("/remove")) - Number(b.endsWith("/remove")) || Number(a.endsWith("/not-now")) - Number(b.endsWith("/not-now")));
      for (const r of order) {
        const [method, path] = r.split(" ");
        const url = path.replace(":name", "web").replace(":id", p.id);
        const res = await app.inject({ method: method as "GET" | "POST", url, headers, payload: method === "POST" ? (path === "/api/svc/proposals" ? body({ name: "third" }) : { sha256 }) : undefined });
        expect([r, res.statusCode < 500]).toEqual([r, true]);
      }
    }
    expect(spy).not.toHaveBeenCalled();
    expect(fake.verbs("try-restart")).toEqual([]);
  });
});

describe("the routes of the services: an agent asks for a restart (D2)", () => {
  const ask = (headers: Record<string, string>, name = "web") => post(`/api/svc/services/${name}/agent-restart`, headers);

  it("a worker's ask is a try-restart of the running service; a second one in 10 minutes, also by a lead, is 429", async () => {
    await running("web");
    fake.calls.length = 0;
    const r = await ask(WORKER);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
    expect(fake.verbs("try-restart")).toEqual([`try-restart ${N.svcUnitPrefix}web.service`]);
    expect(fake.verbs("reset-failed")).toEqual([]);
    const again = await ask(LEAD);
    expect([again.statusCode, again.json()]).toEqual([429, { error: RESTART_ERR["too-soon"] }]);
    expect(fake.verbs("try-restart")).toHaveLength(1);
    expect(logs.slice(-2)).toEqual(["[services] agent-restart web by w1: restarted", "[services] agent-restart web by lead-app: too-soon"]);
  });
  it("a lead's ask goes through for a running service", async () => {
    await running("web");
    const r = await ask(LEAD);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true }]);
  });
  it("a stopped or a failed service is refused with 409 and stays down; no such service is 404", async () => {
    await running("web");
    await running("other");
    expect((await post("/api/svc/services/web/stop", PERSON)).statusCode).toBe(200);
    for (let i = 0; i < 5; i++) fake.crash("other");
    await mgr.watch();
    fake.calls.length = 0;
    for (const name of ["web", "other"]) {
      const r = await ask(WORKER, name);
      expect([name, r.statusCode, r.json()]).toEqual([name, 409, { error: RESTART_ERR["not-running"] }]);
    }
    expect([fake.verbs("try-restart"), fake.verbs("restart"), fake.verbs("start"), fake.verbs("reset-failed")]).toEqual([[], [], [], []]);
    expect([fake.state("web").active, fake.state("other").active]).toEqual(["inactive", "failed"]);
    // A refused ask does not use the agent's one restart: the person starts it again, and the ask goes through.
    expect((await post("/api/svc/services/web/start-again", PERSON)).statusCode).toBe(200);
    expect((await ask(WORKER, "web")).statusCode).toBe(200);
    const gone = await ask(WORKER, "nosuch");
    expect([gone.statusCode, gone.json()]).toEqual([404, { error: RESTART_ERR["no-service"] }]);
  });
  it("the person, the master, the Coordinator, the console's own token and no credential cannot use it", async () => {
    await running("web");
    fake.calls.length = 0;
    for (const headers of [PERSON, MASTER, COORDINATOR]) {
      const r = await ask(headers);
      expect([r.statusCode, r.json()]).toEqual([403, { error: SVC_ERR.agentRestart }]);
    }
    for (const headers of [CONSOLE, {}] as Record<string, string>[]) {
      expect((await ask(headers)).statusCode).toBe(403);
    }
    expect(fake.verbs("try-restart")).toEqual([]);
  });
});

describe("the routes of the services: the Start of the copy that the person saw (R2)", () => {
  it("refuses another sha256 with CHANGED, a bad id and a bad body with 400, an id that is gone with 404", async () => {
    const p = await proposed();
    const start = (id: string, payload: object) => post(`/api/svc/proposals/${id}/start`, PERSON, payload);
    const other = await start(p.id, { sha256: "0".repeat(64) });
    expect([other.statusCode, other.json()]).toEqual([409, { error: "CHANGED" }]);
    const badId = await start("not-an-id", { sha256: p.sha256 });
    expect([badId.statusCode, badId.json()]).toEqual([400, { error: "id: not the id of a proposal" }]);
    for (const payload of [{}, { sha256: "abc" }, { sha256: p.sha256, more: 1 }]) {
      const r = await start(p.id, payload);
      expect([r.statusCode, r.json()]).toEqual([400, { error: "a start is { sha256 }" }]);
    }
    const gone = await start("1700000000000-0123456789ab", { sha256: p.sha256 });
    expect([gone.statusCode, gone.json()]).toEqual([404, { error: "no such proposal" }]);
    const notNowBad = await post("/api/svc/proposals/not-an-id/not-now", PERSON);
    expect(notNowBad.statusCode).toBe(400);
    expect(logs).toEqual([
      `[services] start ${p.id} by laptop: 409 CHANGED`,
      "[services] start not-an-id by laptop: 400 id: not the id of a proposal",
      ...[1, 2, 3].map(() => `[services] start ${p.id} by laptop: 400 a start is { sha256 }`),
      "[services] start 1700000000000-0123456789ab by laptop: 404 no such proposal",
      "[services] not-now not-an-id by laptop: 400 id: not the id of a proposal",
    ]);
    expect(fake.calls).toEqual([]);
    expect(store.records()).toEqual([]);
    expect(store.proposal(p.id)).not.toBeNull();
  });

  it("refuses one service more than the cap with FULL", async () => {
    for (const name of ["s1", "s2", "s3", "s4", "s5"]) await running(name);
    // The proposal of a sixth one is from before the fifth service started.
    const full = await propose({ name: "s6" });
    expect([full.statusCode, full.json()]).toEqual([409, { error: "at most 5 services; remove one first" }]);
    expect((await post("/api/svc/services/s5/remove", PERSON)).statusCode).toBe(200);
    const p = await proposed("s6");
    await running("s7");
    const r = await post(`/api/svc/proposals/${p.id}/start`, PERSON, { sha256: p.sha256 });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "FULL" }]);
  });
});

describe("the routes of the services: an old helper (R11)", () => {
  const old: SvcHelper = { version: async () => null, pack: (dir) => packDir(dir) };
  const current: SvcHelper = { version: async () => 1, pack: (dir) => packDir(dir) };

  it("a Start and a proposal answer NEEDS_UPDATE, and nothing starts", async () => {
    // The proposal and its ticket are from before; the helper that answers now is an old one.
    const { id } = await manager(current).propose(body() as never, "w1");
    await serve(manager(old), { strong: true });
    const r = await post(`/api/svc/proposals/${id}/start`, PERSON, { sha256: store.proposal(id)!.sha256 });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "NEEDS_UPDATE" }]);
    const again = await propose({ name: "other" });
    expect([again.statusCode, again.json()]).toEqual([409, { error: "NEEDS_UPDATE" }]);
    expect((await get("/api/svc/services")).json()).toMatchObject({ needsUpdate: true, basic: false, services: [] });
    expect(fake.calls).toEqual([]);
    expect(store.records()).toEqual([]);
  });
});

describe("the routes of the services: two presses at once (Review Focus 2)", () => {
  it("two Starts of one proposal: one 200, one refusal, one unit", async () => {
    const p = await proposed();
    const start = () => post(`/api/svc/proposals/${p.id}/start`, PERSON, { sha256: p.sha256 });
    const codes = (await Promise.all([start(), start()])).map((r) => r.statusCode).sort();
    expect(codes[0]).toBe(200);
    expect([404, 409]).toContain(codes[1]);
    expect(unitFiles()).toEqual(["choibot-svc-web.service"]);
    expect(fake.verbs("enable").length).toBe(1);
    expect(store.records().map((r) => r.name)).toEqual(["web"]);
    expect(fake.state("web").active).toBe("active");
  });

  it("Start and Not now of one proposal: one wins", async () => {
    for (const first of ["start", "not-now"] as const) {
      const name = first === "start" ? "one" : "two";
      const p = await proposed(name);
      const start = () => post(`/api/svc/proposals/${p.id}/start`, PERSON, { sha256: p.sha256 });
      const notNow = () => post(`/api/svc/proposals/${p.id}/not-now`, PERSON);
      const [a, b] = await Promise.all(first === "start" ? [start(), notNow()] : [notNow(), start()]);
      expect([a.statusCode, [404, 409].includes(b.statusCode)]).toEqual([200, true]);
      expect(store.proposal(p.id)).toBeNull();
      // The service is there only when the Start won.
      expect(store.record(name) !== null).toBe(first === "start");
      expect(unitFiles().includes(`choibot-svc-${name}.service`)).toBe(first === "start");
      expect((await queue.get(p.ticketId))!.status).toBe("withdrawn");
    }
  });
});

describe("the routes of the services: an agent proposes", () => {
  it("a worker's proposal makes the ticket; the whole ticket is there after the console starts again", async () => {
    const r = await propose({ settings: { MODE: "fast", ZONE: "eu" }, memoryMb: 128 });
    expect(r.statusCode).toBe(200);
    const { id, ticketId } = r.json() as { id: string; ticketId: string };
    const p = store.proposal(id)!;
    expect(p).toMatchObject({ name: "web", agentId: "w1", ticketId });
    // A new store on the same folder reads the file again.
    const item = (await new QueueStore(join(tmp, "queue")).get(ticketId))!;
    expect(item).toMatchObject({ kind: "service", status: "open" });
    expect(item.service).toEqual({
      what: "start", name: "web", proposalId: id, sha256: p.sha256, update: false, agent: "w1", argv: ["python3", "bot.py"], memoryMb: 128,
      about: "prints prices", files: { count: 1, bytes: 9, list: ["bot.py"] }, keyFiles: [],
      settings: [["MODE", "fast"], ["ZONE", "eu"]], basic: true,
    });
    expect(p.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("only a worker proposes: the person, a lead, the master and no credential get 403", async () => {
    for (const headers of [LEAD, MASTER]) {
      const r = await propose({}, headers);
      expect([r.statusCode, r.json()]).toEqual([403, { error: "only a worker agent proposes a service" }]);
    }
    for (const headers of [PERSON, {}]) expect((await propose({}, headers)).statusCode).toBe(403);
    expect(store.proposals()).toEqual([]);
    expect(await queue.list()).toEqual([]);
  });

  it("refuses a body that is not a proposal, a bad name and a folder that is not absolute", async () => {
    for (const bad of [{ name: undefined }, { argv: "python3 bot.py" }, { settings: { A: 1 } }, { update: "no" }, { more: true }, { memoryMb: "64" }]) {
      const r = await propose(bad);
      expect([r.statusCode, r.json()]).toEqual([400, { error: "a proposal is { name, dir, about, argv, settings, memoryMb?, update }" }]);
    }
    expect((await propose({ name: "Bad Name" })).statusCode).toBe(400);
    const rel = await propose({ dir: "bot" });
    expect([rel.statusCode, rel.json()]).toEqual([400, { error: "folder: an absolute path" }]);
    expect(store.proposals()).toEqual([]);
  });

  it("basic protection: the folder must be in the work folder of the agent that asks", async () => {
    symlinkSync(join(tmp, "outside"), join(work, "w1", "link"));
    for (const dir of [join(tmp, "outside"), join(work, "w2", "bot"), join(work, "w1", "link"), join(work, "w1", "..", "w2", "bot"), join(work, "w1", "nothing"), work]) {
      const r = await propose({ dir });
      expect([dir, r.statusCode, r.json()]).toEqual([dir, 400, { error: "the folder is not in your work folder" }]);
    }
    expect(store.proposals()).toEqual([]);
    // Its own work folder (with no link in it, which the copy refuses), and a folder below it.
    rmSync(join(work, "w1", "link"));
    expect((await propose({ name: "all", dir: join(work, "w1") })).statusCode).toBe(200);
    expect((await propose({ name: "web", dir: src })).statusCode).toBe(200);
    // The other worker, in its own folder.
    expect((await propose({ name: "two", dir: join(work, "w2", "bot") }, { [AGENT_HEADER]: "w2", [AGENT_TOKEN_HEADER]: HOOK })).statusCode).toBe(200);
  });

  it("strong protection: the helper reads the folder, and the route checks no work folder", async () => {
    const dirs: string[] = [];
    const helper: SvcHelper = { version: async () => 1, pack: (dir) => { dirs.push(dir); return packDir(dir); } };
    await serve(manager(helper), { strong: true });
    const r = await propose({ dir: join(tmp, "outside") });
    expect(r.statusCode).toBe(200);
    expect(dirs).toEqual([join(tmp, "outside")]);
    expect((await queue.get((r.json() as { ticketId: string }).ticketId))!.service?.basic).toBeUndefined();
  });

  it("a fourth open proposal is 409 with its line", async () => {
    for (const name of ["a1", "a2", "a3"]) await proposed(name);
    const r = await propose({ name: "a4" });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "at most 3 open proposals; approve or drop one first" }]);
  });
});

describe("the routes of the services: what an agent and the page read", () => {
  it("gives the list, one service and its last lines to the person, a worker and a lead", async () => {
    await running("web");
    const p = await proposed("other");
    for (const headers of [PERSON, WORKER, LEAD]) {
      const list = await get("/api/svc/services", headers);
      expect(list.statusCode).toBe(200);
      expect(list.json()).toMatchObject({
        services: [{ name: "web", state: "running", argv: ["python3", "bot.py"], dataDir: join(tmp, "data", "web") }],
        proposals: [{ id: p.id, name: "other", ticketId: p.ticketId, update: false }], needsUpdate: false, basic: true,
      });
      const one = await get("/api/svc/services/web", headers);
      expect([one.statusCode, one.json()]).toMatchObject([200, { name: "web", state: "running" }]);
      const lines = await get("/api/svc/services/web/logs", headers);
      expect([lines.statusCode, lines.json()]).toEqual([200, { lines: [] }]);
    }
    for (const url of ["/api/svc/services/nosuch", "/api/svc/services/nosuch/logs"]) {
      const r = await get(url);
      expect([r.statusCode, r.json()]).toEqual([404, { error: "no such service" }]);
    }
  });

  it("an error that is not a refusal is 500 with no detail, and one line in the log", async () => {
    vi.spyOn(mgr, "list").mockRejectedValue(new Error("EACCES: /srv/secret/place"));
    const r = await get("/api/svc/services");
    expect([r.statusCode, r.json()]).toEqual([500, { error: "internal error" }]);
    expect(logs).toEqual(["[services] GET /api/svc/services failed: EACCES: /srv/secret/place"]);
  });

  it("a refusal of the user manager is 500 with the step only; the words of the user manager go to the log", async () => {
    await running("web");
    fake.failNext = "restart";
    const press = await post("/api/svc/services/web/restart", PERSON);
    expect([press.statusCode, press.json()]).toEqual([500, { error: "the service manager refused (restart)" }]);
    fake.failNext = "show";
    const read = await get("/api/svc/services/web", WORKER);
    expect([read.statusCode, read.json()]).toEqual([500, { error: "the service manager refused (show)" }]);
    expect(press.body + read.body).not.toContain("a test fault");
    // The first line is the Start of the set-up.
    expect(logs.slice(1)).toEqual([
      "[services] POST /api/svc/services/:name/restart failed: the service manager refused (restart): Failed to restart unit: a test fault",
      "[services] restart web by laptop: 500 the service manager refused (restart)",
      "[services] GET /api/svc/services/:name failed: the service manager refused (show): Failed to show unit: a test fault",
    ]);
  });

  it("a console whose set-up is not complete answers 503 on every route", async () => {
    await serve(mgr, { misconfigured: "no user token" });
    for (const r of routes) {
      const [method, path] = r.split(" ");
      const res = await app.inject({ method: method as "GET" | "POST", url: path.replace(":name", "web").replace(":id", "1700000000000-0123456789ab"), headers: PERSON, payload: method === "POST" ? body() : undefined });
      expect([r, res.statusCode, res.json()]).toEqual([r, 503, { error: CHIEF_ERR.misconfigured }]);
    }
  });
});
