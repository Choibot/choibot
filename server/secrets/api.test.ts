// The secrets routes (api.ts): who passes each guard, the limits, the run pass, and that no answer,
// log line or audit line holds a value. A real chief core (its gate, its devices, its token file), a
// real SecretStore and RunPassStore in a temp folder, the Queue routes beside them, and the
// Coordinator's gate as index.ts registers it; with and without strong protection.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { registerStrongAccess } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, USER_HEADER } from "../chief/auth.js";
import { makeChiefCore, type ChiefCore } from "../chief/boot.js";
import { ClaimLinks } from "../chief/claimlink.js";
import { BoxCodes, registerFirstRun } from "../chief/firstrun.js";
import { chiefPaths } from "../chief/paths.js";
import type { QueueActions } from "../chief/queue/actions.js";
import { registerQueueApi } from "../chief/queue/api.js";
import { registerCoordinatorGate } from "../coordinator/gate.js";
import { COORDINATOR_ID } from "../coordinator/paths.js";
import { listenerKind } from "../frontproxy.js";
import { FLEET_MASTER_ID } from "../master/paths.js";
import { SECRETS_API_ERR, registerSecretsApi, type SecretsApiDeps } from "./api.js";
import { PASS_LIMITS, RunPassStore } from "./pass.js";
import { SECRET_ERR } from "./rules.js";
import { SecretStore, secretsDirOf } from "./store.js";

// The real answer, until a test says that a request came over the front proxy.
vi.mock("../frontproxy.js", async (load) => {
  const real = await load<typeof import("../frontproxy.js")>();
  return { ...real, listenerKind: vi.fn(real.listenerKind) };
});
const realKind = (await vi.importActual<typeof import("../frontproxy.js")>("../frontproxy.js")).listenerKind;

type H = Record<string, string>;
type Method = "GET" | "HEAD" | "POST" | "PUT" | "DELETE";
const PLAIN = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" };
const STRONG = { ...PLAIN, CHIEF_AGENT_UID: "1234" };
const MIN = 60_000;
const HOUR = 60 * MIN;

// Made-up values: each one says "fake" or "test".
const V1 = "fake-rpc-value-0001";
const V2 = "test-coingecko-key-0002";
const V3 = "fake-dune-value-0003";
const V4 = "test-alchemy-value-0004";
const V5 = "fake-new-rpc-value-0005";
const VALUES = [V1, V2, V3, V4, V5];
const NAMES = ["COINGECKO_API_KEY", "DUNE_API_KEY", "HELIUS_RPC_URL"];

const rec = (id: string, label: string, kind?: string): AgentRecord => ({
  id, label, repo: "/ws/app", worktree: "/w", branch: "b", baseBranch: "main", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...(kind ? { kind: kind as AgentRecord["kind"] } : {}),
});
const RECORDS: Record<string, AgentRecord> = {
  a1: rec("a1", "Price watcher"), a2: rec("a2", "Other worker"), "lead-app": rec("lead-app", "App lead", "lead"),
  [FLEET_MASTER_ID]: rec(FLEET_MASTER_ID, "Fleet master", "fleet-master"), [COORDINATOR_ID]: rec(COORDINATOR_ID, "Coordinator", "coordinator"),
};
const agents = { load: async (id: string) => RECORDS[id] ?? null };
const AGENT_IDS = ["a1", "lead-app", FLEET_MASTER_ID, COORDINATOR_ID];
const agentHdr = (id: string, tok = `tok-${id}`): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: tok });

let root: string;
let app: FastifyInstance;
let core: ChiefCore;
let store: SecretStore;
let passes: RunPassStore;
let t: number;
let logs: string[];
let device: string;
let own: string;
let seen: { key: string; status: number; text: string }[];
let consoleOut: string[];

async function start(env: H = PLAIN, o: { token?: boolean; lock?: boolean; store?: SecretsApiDeps["store"]; hasJob?: (name: string) => Promise<boolean> } = {}) {
  await app?.close();
  root = mkdtempSync(join(tmpdir(), "secrets-api-"));
  core = makeChiefCore({ ...env, CHIEF_DATA_DIR: root }, { agents, log: (s) => { logs.push(s); } });
  core.writeConsoleToken();
  device = o.lock ? "" : await core.devices.add("desk");
  const file = chiefPaths(root).consoleToken;
  own = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  store = new SecretStore(secretsDirOf(root), { now: () => t });
  passes = new RunPassStore({ now: () => t });
  app = Fastify();
  if (o.lock) {
    registerFirstRun(app, {
      devices: core.devices, codes: new BoxCodes(core.paths.pairCode),
      links: new ClaimLinks({ firstStart: core.paths.firstStart, state: core.paths.claimLink }), caller: (req) => core.gate.caller(req), pageRoute: "/*",
    });
  }
  registerCoordinatorGate(app);
  const queue = core.queue;
  registerStrongAccess(app, { gate: core.gate, agents, queue, pageRoute: "/*", env });
  registerQueueApi(app, {
    gate: core.gate, undoMs: 1, store: queue, actions: {} as QueueActions, agents,
    add: async () => { throw new Error("no add here"); }, events: { addQueue: async () => {} },
    weekMetrics: async () => ({ decisions: 0, corrections: 0 }), hardened: () => false,
    prWatch: { refreshSoon: () => {} }, previewEnabled: false, now: () => t, log: (s) => { logs.push(s); },
  });
  registerSecretsApi(app, {
    gate: core.gate, store: o.store ?? store, passes, agents,
    runner: { devices: core.devices, token: () => (o.token === false ? undefined : core.noticeToken), ...(o.hasJob ? { hasJob: o.hasJob } : {}) },
    now: () => t, log: (s) => { logs.push(s); },
  });
  await app.ready();
}

beforeEach(async () => {
  t = 9_000_000_000;
  logs = [];
  seen = [];
  consoleOut = [];
  vi.mocked(listenerKind).mockImplementation(realKind);
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { consoleOut.push(a.map(String).join(" ")); });
  }
  await start();
});

// Each test: no answer (but the 200 of a use), no log line, no console line and no audit line holds
// a value. The temp folders stay (no recursive remove on a variable path).
afterEach(async () => {
  for (const s of seen) {
    if (s.key === "POST /api/secrets/use" && s.status === 200) continue;
    for (const v of VALUES) expect(s.text, `${s.key} ${s.status}`).not.toContain(v);
  }
  const audit = join(secretsDirOf(root), "audit.jsonl");
  const auditText = existsSync(audit) ? readFileSync(audit, "utf8") : "";
  for (const v of VALUES) {
    expect(logs.join("\n")).not.toContain(v);
    expect(consoleOut.join("\n")).not.toContain(v);
    expect(auditText).not.toContain(v);
  }
  vi.restoreAllMocks();
  await app.close();
});

async function ask(method: Method, url: string, headers: H = {}, payload?: unknown, o: Partial<InjectOptions> = {}) {
  const r = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }), ...o });
  seen.push({ key: `${method} ${url.split("?")[0].replace(/^\/api\/secrets\/(?!names$|use$|pass$)[^/]+$/, "/api/secrets/:name")}`, status: r.statusCode, text: r.body });
  return r;
}
const user = (): H => ({ [USER_HEADER]: device });
const consoleHdr = (): H => ({ [CONSOLE_HEADER]: own });
const add = (name: string, value: string, note?: string, h: H = user()) => ask("POST", "/api/secrets", h, { name, value, ...(note === undefined ? {} : { note }) });
const use = (names: string[], h: H, o: Partial<InjectOptions> = {}) => ask("POST", "/api/secrets/use", h, { names }, o);
const names = (h: H, o: Partial<InjectOptions> = {}) => ask("GET", "/api/secrets/names", h, undefined, o);
const askPass = (body: unknown, h: H = consoleHdr(), o: Partial<InjectOptions> = {}) => ask("POST", "/api/secrets/pass", h, body, o);
const auditOf = async () => (await store.auditLines()).map((l) => `${l.act} ${l.name} ${l.by}`);
const valuesNow = async (want: string[]) => {
  const r = await store.use(want, "test:check");
  return r.ok ? r.values : null;
};
async function seed() {
  for (const [n, v] of [["HELIUS_RPC_URL", V1], ["COINGECKO_API_KEY", V2], ["DUNE_API_KEY", V3]] as const) {
    expect((await add(n, v, `note of ${n}`)).statusCode).toBe(201);
  }
  logs.length = 0;
}

// Every caller that is not the paired device, as headers (and how the request comes).
const NOT_USER: [string, () => H][] = [
  ["a worker", () => agentHdr("a1")],
  ["a lead", () => agentHdr("lead-app")],
  ["the fleet master", () => agentHdr(FLEET_MASTER_ID)],
  ["the Coordinator", () => agentHdr(COORDINATOR_ID)],
  ["the console token", () => consoleHdr()],
  ["a cookie alone", () => ({ cookie: "choibot_session=test-cookie-0001" })],
  ["no caller", () => ({})],
  ["a wrong device token", () => ({ [USER_HEADER]: "x".repeat(43) })],
  ["an agent that also sends the device token", () => ({ ...agentHdr("a1"), [USER_HEADER]: device })],
];

// ---------------------------------------------------------------- the write routes

describe("the write routes: the paired device alone", () => {
  it("POST adds: 201 { secret } with no value; the audit and the log name the device and the name", async () => {
    const r = await add("HELIUS_RPC_URL", V1, "RPC of the test net");
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ secret: { name: "HELIUS_RPC_URL", note: "RPC of the test net", createdAt: t, changedAt: t, changedBy: "device:desk", usedAt: null, usedBy: null } });
    expect(await auditOf()).toEqual(["add HELIUS_RPC_URL device:desk"]);
    expect(logs).toEqual(["[settings] secret added by device desk: HELIUS_RPC_URL"]);
    expect(await valuesNow(["HELIUS_RPC_URL"])).toEqual({ HELIUS_RPC_URL: V1 });
  });

  it("PUT replaces the value, the note, or both; DELETE deletes; each with its audit and log line", async () => {
    await seed();
    t += 1000;
    const v = await ask("PUT", "/api/secrets/HELIUS_RPC_URL", user(), { value: V5 });
    expect([v.statusCode, v.json().secret.changedAt, v.json().secret.changedBy]).toEqual([200, t, "device:desk"]);
    expect(v.json().secret).not.toHaveProperty("value");
    const n = await ask("PUT", "/api/secrets/DUNE_API_KEY", user(), { note: "new note" });
    expect([n.statusCode, n.json().secret.note]).toEqual([200, "new note"]);
    const both = await ask("PUT", "/api/secrets/COINGECKO_API_KEY", user(), { value: V4, note: "both" });
    expect([both.statusCode, both.json().secret.note]).toEqual([200, "both"]);
    const d = await ask("DELETE", "/api/secrets/DUNE_API_KEY", user());
    expect([d.statusCode, d.json()]).toEqual([200, { ok: true }]);
    expect((await auditOf()).slice(3)).toEqual([
      "replace HELIUS_RPC_URL device:desk", "note DUNE_API_KEY device:desk", "replace COINGECKO_API_KEY device:desk", "delete DUNE_API_KEY device:desk",
    ]);
    expect(logs).toEqual([
      "[settings] secret replaced by device desk: HELIUS_RPC_URL",
      "[settings] secret note changed by device desk: DUNE_API_KEY",
      "[settings] secret replaced by device desk: COINGECKO_API_KEY",
      "[settings] secret deleted by device desk: DUNE_API_KEY",
    ]);
    expect(await valuesNow(["HELIUS_RPC_URL", "COINGECKO_API_KEY"])).toEqual({ HELIUS_RPC_URL: V5, COINGECKO_API_KEY: V4 });
  });

  it.each(NOT_USER)("%s: 403 on POST, PUT and DELETE, and nothing changes", async (_n, hdr) => {
    await seed();
    const before = await store.list();
    const auditBefore = await auditOf();
    expect((await add("ALCHEMY_API_KEY", V4, undefined, hdr())).statusCode).toBe(403);
    expect((await ask("PUT", "/api/secrets/HELIUS_RPC_URL", hdr(), { value: V5, note: "x" })).statusCode).toBe(403);
    expect((await ask("DELETE", "/api/secrets/DUNE_API_KEY", hdr())).statusCode).toBe(403);
    expect(await store.list()).toEqual(before);
    expect(await auditOf()).toEqual(auditBefore);
    expect(logs).toEqual([]);
    expect(await valuesNow(["HELIUS_RPC_URL", "DUNE_API_KEY"])).toEqual({ HELIUS_RPC_URL: V1, DUNE_API_KEY: V3 });
  });

  it("a cookie alone gets 403 pair-required", async () => {
    const r = await add("ALCHEMY_API_KEY", V4, undefined, { cookie: "choibot_session=test-cookie-0001" });
    expect([r.statusCode, r.json()]).toEqual([403, { error: "pair-required", userAuth: "log" }]);
  });

  it("the store's refusals give its own fixed text", async () => {
    await seed();
    const cases: [unknown, number, string][] = [
      [{ name: "HELIUS_RPC_URL", value: V4 }, 409, SECRET_ERR.nameInUse],
      [{ name: "helius", value: V4 }, 400, SECRET_ERR.namePattern],
      [{ name: "PATH", value: V4 }, 400, SECRET_ERR.nameReserved],
      [{ name: "ALCHEMY_API_KEY", value: "short" }, 400, SECRET_ERR.value],
      [{ name: "ALCHEMY_API_KEY", value: `${V4}\n${V4}` }, 400, SECRET_ERR.value],
      [{ name: "ALCHEMY_API_KEY", value: V4, note: "two\nlines" }, 400, SECRET_ERR.note],
    ];
    for (const [body, code, error] of cases) {
      const r = await ask("POST", "/api/secrets", user(), body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([code, { error }]);
    }
    const unknown = await ask("PUT", "/api/secrets/ALCHEMY_API_KEY", user(), { value: V4 });
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: SECRET_ERR.unknown }]);
    const notAName = await ask("PUT", "/api/secrets/helius", user(), { value: V4 });
    expect([notAName.statusCode, notAName.json()]).toEqual([404, { error: SECRET_ERR.unknown }]);
    const gone = await ask("DELETE", "/api/secrets/ALCHEMY_API_KEY", user());
    expect([gone.statusCode, gone.json()]).toEqual([404, { error: SECRET_ERR.unknown }]);
    expect(logs).toEqual([]);
  });

  it("a body that is not understood: one fixed text, never a part of the body", async () => {
    const bad = { error: SECRETS_API_ERR.bad };
    for (const body of [
      { name: "ALCHEMY_API_KEY", value: V4, extra: V4 },
      { name: "ALCHEMY_API_KEY", value: 12345678 },
      { name: "ALCHEMY_API_KEY" },
      { value: V4 },
      [V4],
    ]) {
      const r = await ask("POST", "/api/secrets", user(), body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, bad]);
    }
    for (const body of [{}, { value: V4, name: "X_Y" }, { note: 5 }]) {
      const r = await ask("PUT", "/api/secrets/HELIUS_RPC_URL", user(), body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, bad]);
    }
    // JSON that does not parse: the parser's own text quotes the body; the answer never does.
    const broken = await ask("POST", "/api/secrets", { ...user(), "content-type": "application/json" }, `{"name":"ALCHEMY_API_KEY","value":${V4}}`);
    expect([broken.statusCode, broken.json()]).toEqual([400, bad]);
    const empty = await ask("POST", "/api/secrets", { ...user(), "content-type": "application/json" }, "");
    expect([empty.statusCode, empty.json()]).toEqual([400, bad]);
    const text = await ask("POST", "/api/secrets", { ...user(), "content-type": "text/plain" }, V4);
    expect([text.statusCode, text.json()]).toEqual([400, bad]);
    expect(await store.list()).toEqual([]);
  });

  it("a body over 8 KiB: 413 with a fixed text", async () => {
    const r = await add("ALCHEMY_API_KEY", `${V4}${"x".repeat(8 * 1024)}`);
    expect([r.statusCode, r.json()]).toEqual([413, { error: SECRETS_API_ERR.tooLarge }]);
    // Under the limit, the value rule speaks (a value over 4096 bytes).
    const r2 = await add("ALCHEMY_API_KEY", `${V4}${"x".repeat(5000)}`);
    expect([r2.statusCode, r2.json()]).toEqual([400, { error: SECRET_ERR.value }]);
    expect(await store.list()).toEqual([]);
  });

  it("a damaged file: each write gives the store's fixed 500, and the file stays as it is", async () => {
    mkdirSync(secretsDirOf(root), { recursive: true, mode: 0o700 });
    const file = join(secretsDirOf(root), "secrets.json");
    writeFileSync(file, `{"v":1,"secrets":{"X": "${V4}"`);
    const r = await add("ALCHEMY_API_KEY", V5);
    expect([r.statusCode, r.json()]).toEqual([500, { error: SECRET_ERR.damaged }]);
    expect(readFileSync(file, "utf8")).toBe(`{"v":1,"secrets":{"X": "${V4}"`);
    expect(logs).toEqual([]);
  });

  it("a damaged file, or one that cannot be read: the list of Settings and the use routes give the same 500, never an empty list", async () => {
    const file = join(secretsDirOf(root), "secrets.json");
    const all = async () => [
      await ask("GET", "/api/secrets", user()), await names(agentHdr("a1")), await use(["HELIUS_RPC_URL"], agentHdr("a1")),
      await ask("PUT", "/api/secrets/HELIUS_RPC_URL", user(), { note: "n" }), await ask("DELETE", "/api/secrets/HELIUS_RPC_URL", user()),
    ];
    mkdirSync(secretsDirOf(root), { recursive: true, mode: 0o700 });
    writeFileSync(file, `{"v":1,"secrets":{"HELIUS_RPC_URL":{"value":"${V1}"`);
    for (const r of await all()) expect([r.statusCode, r.json()]).toEqual([500, { error: SECRET_ERR.damaged }]);
    // The name of the file is a folder: a read error that is not "no file".
    rmSync(file);
    mkdirSync(file);
    for (const r of await all()) expect([r.statusCode, r.json()]).toEqual([500, { error: SECRET_ERR.damaged }]);
    expect(logs.join("\n")).not.toContain("EISDIR");
  });

  it("a value with a space at an end, and a note that holds the value: 400 with the fixed text, nothing stored", async () => {
    for (const v of [` ${V4}`, `${V4} `, `${V4}\t`, " ".repeat(10)]) {
      const r = await add("ALCHEMY_API_KEY", v);
      expect([r.statusCode, r.json()], JSON.stringify(v)).toEqual([400, { error: SECRET_ERR.valueSpace }]);
    }
    const n = await add("ALCHEMY_API_KEY", V4, `the key is ${V4}`);
    expect([n.statusCode, n.json()]).toEqual([400, { error: SECRET_ERR.noteHasValue }]);
    expect(await store.list()).toEqual([]);
    expect((await add("ALCHEMY_API_KEY", V4, "paid plan")).statusCode).toBe(201);
    const put = (body: unknown) => ask("PUT", "/api/secrets/ALCHEMY_API_KEY", user(), body);
    for (const body of [{ note: V4 }, { value: V5, note: `was ${V4}, is ${V5}` }, { value: `${V5} ` }]) {
      const r = await put(body);
      expect(r.statusCode, JSON.stringify(Object.keys(body))).toBe(400);
      expect([SECRET_ERR.noteHasValue, SECRET_ERR.valueSpace]).toContain((r.json() as { error: string }).error);
    }
    expect(await valuesNow(["ALCHEMY_API_KEY"])).toEqual({ ALCHEMY_API_KEY: V4 });
    expect((await store.list())[0].note).toBe("paid plan");
    expect(await auditOf()).toEqual(["add ALCHEMY_API_KEY device:desk", "use ALCHEMY_API_KEY test:check"]);
  });

  it("rate: 30 writes in an hour per device, then 429; another device has its own count; an hour later it is free again", async () => {
    const laptop = await core.devices.add("laptop");
    for (let i = 0; i < 10; i++) {
      expect((await add(`KEY_${i}`, V1)).statusCode).toBe(201);
      expect((await ask("PUT", `/api/secrets/KEY_${i}`, user(), { note: "n" })).statusCode).toBe(200);
      t += MIN;
    }
    // Refused bodies count too.
    for (let i = 0; i < 9; i++) expect((await add("helius", V1)).statusCode).toBe(400);
    expect((await ask("DELETE", "/api/secrets/KEY_0", user())).statusCode).toBe(200);
    const r = await ask("DELETE", "/api/secrets/KEY_1", user());
    expect([r.statusCode, r.json()]).toEqual([429, { error: "Too many requests. Try again later." }]);
    expect((await add("OTHER_KEY", V2)).statusCode).toBe(429);
    expect((await add("OTHER_KEY", V2, undefined, { [USER_HEADER]: laptop })).statusCode).toBe(201);
    // The refused delete changed nothing; the delete before it did.
    const names = (await store.list()).map((s) => s.name);
    expect(names).toContain("KEY_1");
    expect(names).not.toContain("KEY_0");
    // One hour after the first two writes (same time), two writes are free again.
    t += HOUR - 10 * MIN - 1;
    expect((await ask("DELETE", "/api/secrets/KEY_1", user())).statusCode).toBe(429);
    t += 1;
    expect((await ask("DELETE", "/api/secrets/KEY_1", user())).statusCode).toBe(200);
    expect((await ask("DELETE", "/api/secrets/KEY_2", user())).statusCode).toBe(200);
    expect((await ask("DELETE", "/api/secrets/KEY_3", user())).statusCode).toBe(429);
  });
});

// ---------------------------------------------------------------- the list of Settings

describe("GET /api/secrets", () => {
  it("names, notes, dates and who used each one last, as a label; never a value", async () => {
    await seed();
    t += 1000;
    expect((await use(["HELIUS_RPC_URL"], agentHdr("a1"))).statusCode).toBe(200);
    const task = passes.make("task:price-check", 5 * MIN);
    expect((await use(["COINGECKO_API_KEY"], { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: task })).statusCode).toBe(200);
    const r = await ask("GET", "/api/secrets", user());
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      secrets: [
        { name: "COINGECKO_API_KEY", note: "note of COINGECKO_API_KEY", createdAt: t - 1000, changedAt: t - 1000, changedBy: "device:desk", usedAt: t, usedBy: "task:price-check", usedByLabel: "price-check" },
        { name: "DUNE_API_KEY", note: "note of DUNE_API_KEY", createdAt: t - 1000, changedAt: t - 1000, changedBy: "device:desk", usedAt: null, usedBy: null, usedByLabel: null },
        { name: "HELIUS_RPC_URL", note: "note of HELIUS_RPC_URL", createdAt: t - 1000, changedAt: t - 1000, changedBy: "device:desk", usedAt: t, usedBy: "agent:a1", usedByLabel: "Price watcher" },
      ],
    });
    // A widget's pass, and an agent that is gone.
    const widget = passes.make("widget:a1/prices", 30_000);
    expect((await use(["DUNE_API_KEY"], { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: widget })).statusCode).toBe(200);
    await store.use(["HELIUS_RPC_URL"], "agent:gone-agent");
    const labels = Object.fromEntries((await ask("GET", "/api/secrets", user())).json().secrets.map((s: { name: string; usedByLabel: string }) => [s.name, s.usedByLabel]));
    expect(labels).toEqual({ COINGECKO_API_KEY: "price-check", DUNE_API_KEY: "widget prices", HELIUS_RPC_URL: "gone-agent" });
  });

  // With strong rules the wall answers first: 401 pair-required for a caller with no level (no
  // credential, a run pass), 403 for an agent of a level and the console's account; the
  // Coordinator (it reads all) reaches the route, and the route gives it 403 pair-required.
  it.each([["no strong protection", PLAIN], ["strong protection", STRONG]] as [string, H][])("the paired device only (%s): an agent, a run pass, the console token and no credential are refused", async (_n, env) => {
    await start(env);
    await seed();
    const strong = env === STRONG;
    const task = passes.make("task:price-check", 5 * MIN);
    const widget = passes.make("widget:a1/prices", 30_000);
    const callers: [string, H, number][] = [
      ...AGENT_IDS.map((id): [string, H, number] => [id, agentHdr(id), 403]),
      ["a task pass", { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: task }, strong ? 401 : 403],
      ["a widget pass", { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: widget }, strong ? 401 : 403],
      ["the console token", consoleHdr(), 403],
      ["no credential", {}, strong ? 401 : 403],
    ];
    for (const [who, h, code] of callers) {
      const r = await ask("GET", "/api/secrets", h);
      expect([who, r.statusCode], who).toEqual([who, code]);
      expect(r.json().error, who).toBeTypeOf("string");
      expect(r.body, who).not.toContain("HELIUS_RPC_URL");
    }
    if (!strong) {
      for (const [who, h] of callers) expect([who, (await ask("GET", "/api/secrets", h)).json()]).toEqual([who, { error: "pair-required", userAuth: "log" }]);
    }
    expect((await ask("GET", "/api/secrets", user())).statusCode).toBe(200);
  });

  it("503 while the chief is misconfigured", async () => {
    await start({ CHIEF_ENABLED: "1" });
    const r = await ask("GET", "/api/secrets", user());
    expect([r.statusCode, r.json()]).toEqual([503, { error: "chief-misconfigured" }]);
    expect((await names(agentHdr("a1"))).statusCode).toBe(503);
  });
});

// ---------------------------------------------------------------- the use routes

describe("the use routes: an agent or a run pass, on true loopback", () => {
  it.each(AGENT_IDS)("the agent %s: the names and notes; then the values of the names it asks, no-store; audit by agent:<id>", async (id) => {
    await seed();
    const n = await names(agentHdr(id));
    expect([n.statusCode, n.json()]).toEqual([200, { secrets: NAMES.map((name) => ({ name, note: `note of ${name}` })) }]);
    const r = await use(["HELIUS_RPC_URL", "DUNE_API_KEY"], agentHdr(id));
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toEqual({ values: { HELIUS_RPC_URL: V1, DUNE_API_KEY: V3 } });
    expect(r.body).not.toContain(V2);
    expect((await auditOf()).slice(3)).toEqual([`use HELIUS_RPC_URL agent:${id}`, `use DUNE_API_KEY agent:${id}`]);
  });

  const REFUSED: [string, () => H, Partial<InjectOptions>?][] = [
    ["the paired device's token", () => user()],
    ["the console token", () => consoleHdr()],
    ["a cookie alone", () => ({ cookie: "choibot_session=test-cookie-0001" })],
    ["no caller", () => ({})],
    ["an agent with a wrong token", () => agentHdr("a1", "tok-a2")],
    ["an agent id with no token", () => ({ [AGENT_HEADER]: "a1" })],
    ["an agent with x-forwarded-for", () => ({ ...agentHdr("a1"), "x-forwarded-for": "203.0.113.7" })],
    ["an agent with forwarded", () => ({ ...agentHdr("a1"), forwarded: "for=203.0.113.7" })],
    ["an agent with x-real-ip", () => ({ ...agentHdr("a1"), "x-real-ip": "203.0.113.7" })],
    ["an agent from a peer that is not loopback", () => agentHdr("a1"), { remoteAddress: "203.0.113.7" }],
  ];
  it.each(REFUSED)("%s: 403 with one fixed text on both routes; no value", async (_n, hdr, o = {}) => {
    await seed();
    const n = await names(hdr(), o);
    expect([n.statusCode, n.json()]).toEqual([403, { error: SECRETS_API_ERR.useOnly }]);
    const r = await use(["HELIUS_RPC_URL"], hdr(), o);
    expect([r.statusCode, r.json()]).toEqual([403, { error: SECRETS_API_ERR.useOnly }]);
    expect((await auditOf()).slice(3)).toEqual([]);
  });

  it("a request over the front proxy's listener is not loopback: 403", async () => {
    await seed();
    vi.mocked(listenerKind).mockImplementation(() => "proxy");
    expect((await use(["HELIUS_RPC_URL"], agentHdr("a1"))).statusCode).toBe(403);
    expect((await names(agentHdr("a1"))).statusCode).toBe(403);
  });

  it("a live run pass of a task: with the task's own id it passes, and `by` is the task", async () => {
    await seed();
    const p = passes.make("task:price-check", 5 * MIN);
    const h = { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: p };
    expect((await names(h)).statusCode).toBe(200);
    const r = await use(["COINGECKO_API_KEY"], h);
    expect([r.statusCode, r.json(), r.headers["cache-control"]]).toEqual([200, { values: { COINGECKO_API_KEY: V2 } }, "no-store"]);
    expect((await auditOf()).slice(3)).toEqual(["use COINGECKO_API_KEY task:price-check"]);
  });

  it("a live run pass of a widget: with its agent's id it passes, and `by` is the widget", async () => {
    await seed();
    const p = passes.make("widget:a1/prices", 30_000);
    const r = await use(["HELIUS_RPC_URL"], { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: p });
    expect([r.statusCode, r.json()]).toEqual([200, { values: { HELIUS_RPC_URL: V1 } }]);
    expect((await auditOf()).slice(3)).toEqual(["use HELIUS_RPC_URL widget:a1/prices"]);
  });

  it("a dead pass, an ended pass, and a pass with an id that does not fit: 403", async () => {
    await seed();
    const task = passes.make("task:price-check", 5 * MIN);
    const widget = passes.make("widget:a1/prices", 30_000);
    const refused = async (h: H) => {
      const r = await use(["HELIUS_RPC_URL"], h);
      expect([r.statusCode, r.json()], JSON.stringify(Object.keys(h))).toEqual([403, { error: SECRETS_API_ERR.useOnly }]);
    };
    // Not its owner's id.
    await refused({ [AGENT_HEADER]: "cron:other-task", [AGENT_TOKEN_HEADER]: task });
    await refused({ [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: task });
    await refused({ [AGENT_HEADER]: "cron:price-check/x", [AGENT_TOKEN_HEADER]: task });
    await refused({ [AGENT_HEADER]: "a2", [AGENT_TOKEN_HEADER]: widget });
    await refused({ [AGENT_HEADER]: "cron:prices", [AGENT_TOKEN_HEADER]: widget });
    await refused({ [AGENT_TOKEN_HEADER]: task });
    // Not in the agent's header: the device's header or the console's.
    await refused({ [USER_HEADER]: task });
    await refused({ [CONSOLE_HEADER]: task });
    // Ended.
    expect(passes.end(widget)).toBe(true);
    await refused({ [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: widget });
    // Dead.
    t += 5 * MIN;
    await refused({ [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: task });
    expect((await auditOf()).slice(3)).toEqual([]);
  });

  it("a run pass opens nothing else: not a write, not the list of Settings, not an agent route", async () => {
    await seed();
    const p = passes.make("task:price-check", 5 * MIN);
    const h = { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: p };
    expect((await add("ALCHEMY_API_KEY", V4, undefined, h)).statusCode).toBe(403);
    expect((await ask("PUT", "/api/secrets/HELIUS_RPC_URL", h, { value: V5 })).statusCode).toBe(403);
    expect((await ask("DELETE", "/api/secrets/HELIUS_RPC_URL", h)).statusCode).toBe(403);
    expect((await askPass({ job: "price-check", minutes: 5 }, h)).statusCode).toBe(403);
    expect((await ask("GET", "/api/secrets", h)).statusCode).toBe(403);
    const q = await ask("POST", "/api/queue", h, { kind: "question", title: "t", body: "b" });
    expect([q.statusCode, q.json()]).toEqual([403, { error: "agents only" }]);
    // The same pass in a widget's shape: the same.
    const w = passes.make("widget:a1/prices", 30_000);
    const wh = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: w };
    expect((await add("ALCHEMY_API_KEY", V4, undefined, wh)).statusCode).toBe(403);
    expect((await ask("GET", "/api/secrets", wh)).statusCode).toBe(403);
    expect((await ask("POST", "/api/queue", { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: w }, { kind: "question", title: "t", body: "b" })).statusCode).toBe(403);
    expect((await store.list()).map((s) => s.name)).toEqual(NAMES);
    expect(await valuesNow(["HELIUS_RPC_URL"])).toEqual({ HELIUS_RPC_URL: V1 });
  });

  it("a run pass with x-forwarded-for: 403 (task and widget)", async () => {
    await seed();
    const task = passes.make("task:price-check", 5 * MIN);
    const widget = passes.make("widget:a1/prices", 30_000);
    for (const h of [{ [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: task }, { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: widget }]) {
      const r = await use(["HELIUS_RPC_URL"], { ...h, "x-forwarded-for": "203.0.113.7" });
      expect([r.statusCode, r.json()]).toEqual([403, { error: SECRETS_API_ERR.useOnly }]);
      expect((await names({ ...h, "x-forwarded-for": "127.0.0.1" })).statusCode).toBe(403);
    }
    expect((await auditOf()).slice(3)).toEqual([]);
  });

  it("HEAD of the names: 200 with a pass, 403 with no credential", async () => {
    await seed();
    const p = passes.make("task:price-check", 5 * MIN);
    expect((await ask("HEAD", "/api/secrets/names", { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: p })).statusCode).toBe(200);
    expect((await ask("HEAD", "/api/secrets/names")).statusCode).toBe(403);
  });

  it("the same name two times: 200 with one value", async () => {
    await seed();
    const r = await use(["HELIUS_RPC_URL", "HELIUS_RPC_URL"], agentHdr("a1"));
    expect([r.statusCode, r.json()]).toEqual([200, { values: { HELIUS_RPC_URL: V1 } }]);
  });

  it("an unknown name: 404 with the missing names and all names, no value; one refused line; all or nothing", async () => {
    await seed();
    const r = await use(["HELIUS_RPC_URL", "ALCHEMY_API_KEY"], agentHdr("a1"));
    expect([r.statusCode, r.json()]).toEqual([404, { error: SECRET_ERR.unknown, missing: ["ALCHEMY_API_KEY"], names: NAMES }]);
    expect((await auditOf()).slice(3)).toEqual(["refused ALCHEMY_API_KEY agent:a1"]);
    expect((await store.list()).find((s) => s.name === "HELIUS_RPC_URL")?.usedAt).toBeNull();
  });

  it("a body that is not understood: one fixed text; over 4 KiB: 413", async () => {
    await seed();
    const bad = { error: SECRETS_API_ERR.bad };
    const many = Array.from({ length: 21 }, (_v, i) => `NAME_${i}`);
    for (const body of [{ names: [] }, { names: many }, { names: ["helius"] }, { names: [V1] }, { names: ["HELIUS_RPC_URL"], extra: 1 }, { names: "HELIUS_RPC_URL" }, {}]) {
      const r = await ask("POST", "/api/secrets/use", agentHdr("a1"), body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, bad]);
    }
    expect((await use(many.slice(0, 20), agentHdr("a1"))).statusCode).toBe(404);
    const broken = await ask("POST", "/api/secrets/use", { ...agentHdr("a1"), "content-type": "application/json" }, `{"names":[${V1}]}`);
    expect([broken.statusCode, broken.json()]).toEqual([400, bad]);
    const big = await ask("POST", "/api/secrets/use", agentHdr("a1"), { names: ["HELIUS_RPC_URL"], pad: "x".repeat(4 * 1024) });
    expect([big.statusCode, big.json()]).toEqual([413, { error: SECRETS_API_ERR.tooLarge }]);
  });

  it("rate: 120 uses in a minute per caller, then 429; another caller has its own count; a minute later it is free again", async () => {
    await seed();
    for (let i = 0; i < 120; i++) {
      const r = await app.inject({ method: "POST", url: "/api/secrets/use", headers: agentHdr("a1"), payload: { names: ["HELIUS_RPC_URL"] } });
      expect(r.statusCode).toBe(200);
      // 10 at a time, 5 s apart: the last 10 come 55 s after the first.
      if (i % 10 === 9 && i < 119) t += 5_000;
    }
    const r = await use(["HELIUS_RPC_URL"], agentHdr("a1"));
    expect([r.statusCode, r.json()]).toEqual([429, { error: "Too many requests. Try again later." }]);
    expect((await names(agentHdr("a1"))).statusCode).toBe(200);
    expect((await use(["HELIUS_RPC_URL"], agentHdr("lead-app"))).statusCode).toBe(200);
    // The first 10 were 60 s ago: 10 are free.
    t += 5_000;
    expect((await use(["HELIUS_RPC_URL"], agentHdr("a1"))).statusCode).toBe(200);
  });

  it("rate with a run pass: the key is the pass's owner, not the id header", async () => {
    await seed();
    const widget = passes.make("widget:a1/prices", 30_000);
    const wh = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: widget };
    for (let i = 0; i < 120; i++) {
      const r = await app.inject({ method: "POST", url: "/api/secrets/use", headers: wh, payload: { names: ["HELIUS_RPC_URL"] } });
      expect(r.statusCode).toBe(200);
    }
    expect((await use(["HELIUS_RPC_URL"], wh)).statusCode).toBe(429);
    // A second pass of the same owner: the same count.
    const again = passes.make("widget:a1/prices", 30_000);
    expect((await use(["HELIUS_RPC_URL"], { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: again })).statusCode).toBe(429);
    // The agent a1 with its own token (the same id header): a count of its own.
    expect((await use(["HELIUS_RPC_URL"], agentHdr("a1"))).statusCode).toBe(200);
    // A task pass: its own count too.
    const task = passes.make("task:price-check", 5 * MIN);
    expect((await use(["HELIUS_RPC_URL"], { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: task })).statusCode).toBe(200);
  });

  it("every refusal of use and pass has no-store too: 400, 403, 404, 413, 429", async () => {
    await seed();
    const noStore = (r: { headers: Record<string, unknown>; statusCode: number }, code: number, what: string) =>
      expect([what, r.statusCode, r.headers["cache-control"]]).toEqual([what, code, "no-store"]);
    noStore(await ask("POST", "/api/secrets/use", agentHdr("a1"), { names: [] }), 400, "use 400");
    noStore(await use(["HELIUS_RPC_URL"], {}), 403, "use 403");
    noStore(await use(["ALCHEMY_API_KEY"], agentHdr("a1")), 404, "use 404");
    noStore(await ask("POST", "/api/secrets/use", agentHdr("a1"), { names: ["HELIUS_RPC_URL"], pad: "x".repeat(4 * 1024) }), 413, "use 413");
    for (let i = 0; i < 118; i++) await app.inject({ method: "POST", url: "/api/secrets/use", headers: agentHdr("a1"), payload: { names: ["HELIUS_RPC_URL"] } });
    noStore(await use(["HELIUS_RPC_URL"], agentHdr("a1")), 429, "use 429");
    noStore(await askPass({ job: "price-check", minutes: 0 }), 400, "pass 400");
    noStore(await askPass({ job: "price-check", minutes: 5 }, {}), 403, "pass 403");
    noStore(await askPass({ job: "price-check", minutes: 5, pad: "x".repeat(4 * 1024) }), 413, "pass 413");
    for (let i = 0; i < PASS_LIMITS.max; i++) passes.make(`task:job-${i}`, MIN);
    noStore(await askPass({ job: "price-check", minutes: 5 }), 429, "pass 429");
  });
});

// ---------------------------------------------------------------- the run pass route

describe("POST /api/secrets/pass: the console's own account, on true loopback", () => {
  it("gives a pass for one run (no-store); the pass is the task's; { end } ends it", async () => {
    await seed();
    const r = await askPass({ job: "price-check", minutes: 10 });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    const { pass } = r.json() as { pass: string };
    expect(pass).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(passes.ownerOf(pass)).toBe("task:price-check");
    expect(logs.join("\n")).not.toContain(pass);
    const h = { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: pass };
    expect((await use(["DUNE_API_KEY"], h)).statusCode).toBe(200);
    const e = await askPass({ end: pass });
    expect([e.statusCode, e.json(), e.headers["cache-control"]]).toEqual([200, { ok: true }, "no-store"]);
    expect((await use(["DUNE_API_KEY"], h)).statusCode).toBe(403);
    expect((await askPass({ end: pass })).json()).toEqual({ ok: false });
  });

  it("with a check of the task's name: no pass for a name with no task (404), a pass for a task that is there; { end } needs no task", async () => {
    const asked: string[] = [];
    await start(PLAIN, { hasJob: async (name) => { asked.push(name); return name === "price-check"; } });
    const no = await askPass({ job: "not-a-task", minutes: 5 });
    expect([no.statusCode, no.json(), no.headers["cache-control"]]).toEqual([404, { error: SECRETS_API_ERR.passJob }, "no-store"]);
    const yes = await askPass({ job: "price-check", minutes: 5 });
    expect(yes.statusCode).toBe(200);
    const { pass } = yes.json() as { pass: string };
    expect(passes.ownerOf(pass)).toBe("task:price-check");
    expect(asked).toEqual(["not-a-task", "price-check"]);
    // The check comes after the caller check: no other caller learns which tasks are there.
    expect((await askPass({ job: "not-a-task", minutes: 5 }, agentHdr("a1"))).statusCode).toBe(403);
    expect((await askPass({ end: pass })).json()).toEqual({ ok: true });
    expect(asked).toEqual(["not-a-task", "price-check"]);
  });

  it("the pass lives the job's limit plus one minute", async () => {
    const { pass } = (await askPass({ job: "price-check", minutes: 10 })).json() as { pass: string };
    t += 11 * MIN - 1;
    expect(passes.ownerOf(pass)).toBe("task:price-check");
    t += 1;
    expect(passes.ownerOf(pass)).toBeNull();
    const long = (await askPass({ job: "price-check", minutes: 720 })).json() as { pass: string };
    t += PASS_LIMITS.maxMs - 1;
    expect(passes.ownerOf(long.pass)).toBe("task:price-check");
  });

  it.each([
    ["a worker", () => agentHdr("a1")],
    ["a lead", () => agentHdr("lead-app")],
    ["the fleet master", () => agentHdr(FLEET_MASTER_ID)],
    ["the Coordinator", () => agentHdr(COORDINATOR_ID)],
    ["the paired device", () => user()],
    ["no caller", () => ({})],
    ["a cookie alone", () => ({ cookie: "choibot_session=test-cookie-0001" })],
    ["a wrong console token", () => ({ [CONSOLE_HEADER]: "x".repeat(43) })],
    ["the console token with an agent header", () => ({ ...consoleHdr(), [AGENT_HEADER]: "a1" })],
    ["the console token with x-forwarded-for", () => ({ ...consoleHdr(), "x-forwarded-for": "203.0.113.7" })],
  ] as [string, () => H][])("%s: 403", async (_n, hdr) => {
    const r = await askPass({ job: "price-check", minutes: 5 }, hdr());
    expect(r.statusCode).toBe(403);
    expect(await askPass({ end: "x".repeat(43) }, hdr()).then((x) => x.statusCode)).toBe(403);
  });

  it("the console token from a peer that is not loopback, or over the front proxy: 403", async () => {
    expect((await askPass({ job: "price-check", minutes: 5 }, consoleHdr(), { remoteAddress: "203.0.113.7" })).json()).toEqual({ error: SECRETS_API_ERR.passOnly });
    vi.mocked(listenerKind).mockImplementation(() => "proxy");
    expect((await askPass({ job: "price-check", minutes: 5 })).statusCode).toBe(403);
  });

  it("a console with no token: 403 for a request with no token, 503 for one that sends a token", async () => {
    await start(PLAIN, { token: false });
    expect([(await askPass({ job: "price-check", minutes: 5 }, {})).statusCode]).toEqual([403]);
    const r = await askPass({ job: "price-check", minutes: 5 }, { [CONSOLE_HEADER]: "x".repeat(43) });
    expect([r.statusCode, r.json()]).toEqual([503, { error: SECRETS_API_ERR.passOff }]);
  });

  it("a body that is not understood: one fixed text", async () => {
    for (const body of [
      { job: "Price Check", minutes: 5 }, { job: "price-check", minutes: 0 }, { job: "price-check", minutes: 721 }, { job: "price-check", minutes: 1.5 },
      { job: "price-check" }, { job: "price-check", minutes: 5, end: "x".repeat(43) }, { end: "short" }, { end: "x".repeat(43), extra: 1 }, {}, [],
    ]) {
      const r = await askPass(body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, { error: SECRETS_API_ERR.bad }]);
    }
  });

  it("at most PASS_LIMITS.max live passes: then 429", async () => {
    for (let i = 0; i < PASS_LIMITS.max; i++) passes.make("task:price-check", MIN);
    const r = await askPass({ job: "price-check", minutes: 5 });
    expect([r.statusCode, r.json()]).toEqual([429, { error: "Too many requests. Try again later." }]);
  });
});

// ---------------------------------------------------------------- strong protection

describe("strong protection: the wall and the routes together", () => {
  beforeEach(async () => { await start(STRONG); await seed(); });

  it("a run pass reaches the two use routes and nothing else", async () => {
    const p = passes.make("task:price-check", 5 * MIN);
    const h = { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: p };
    expect((await names(h)).statusCode).toBe(200);
    expect((await use(["HELIUS_RPC_URL"], h)).statusCode).toBe(200);
    for (const [m, url, body] of [["GET", "/api/secrets"], ["POST", "/api/secrets", { name: "ALCHEMY_API_KEY", value: V4 }], ["DELETE", "/api/secrets/HELIUS_RPC_URL"], ["POST", "/api/secrets/pass", { job: "price-check", minutes: 5 }], ["GET", "/api/queue"], ["POST", "/api/queue", {}]] as [Method, string, unknown?][]) {
      const r = await ask(m, url, h, body);
      expect([m, url, r.statusCode, r.json()]).toEqual([m, url, 401, { error: "pair-required" }]);
    }
  });

  it("the agents: the use routes; not the list of Settings (not the Coordinator either), not a write", async () => {
    for (const id of AGENT_IDS) {
      expect((await use(["HELIUS_RPC_URL"], agentHdr(id))).statusCode, id).toBe(200);
      expect((await ask("GET", "/api/secrets", agentHdr(id))).statusCode, id).toBe(403);
      expect((await add("ALCHEMY_API_KEY", V4, undefined, agentHdr(id))).statusCode, id).toBe(403);
      expect((await ask("DELETE", "/api/secrets/HELIUS_RPC_URL", agentHdr(id))).statusCode, id).toBe(403);
    }
    expect((await store.list()).map((s) => s.name)).toEqual(NAMES);
  });

  it("the console's account: the pass route; not the use routes, not a write", async () => {
    expect((await askPass({ job: "price-check", minutes: 5 })).statusCode).toBe(200);
    expect((await use(["HELIUS_RPC_URL"], consoleHdr())).statusCode).toBe(403);
    expect((await names(consoleHdr())).statusCode).toBe(403);
    expect((await add("ALCHEMY_API_KEY", V4, undefined, consoleHdr())).statusCode).toBe(403);
    expect((await ask("GET", "/api/secrets", consoleHdr())).statusCode).toBe(403);
  });

  it("the paired device: the list and the writes; never a value", async () => {
    expect((await ask("GET", "/api/secrets", user())).statusCode).toBe(200);
    expect((await add("ALCHEMY_API_KEY", V4)).statusCode).toBe(201);
    expect((await use(["HELIUS_RPC_URL"], user())).statusCode).toBe(403);
    expect((await names(user())).statusCode).toBe(403);
    expect((await askPass({ job: "price-check", minutes: 5 }, user())).statusCode).toBe(403);
  });
});

// ---------------------------------------------------------------- the first start's lock

describe("the lock of a first start (firstrun.ts), as it is", () => {
  it("the console's agents keep the use routes; a run pass and the pass route wait for the first device", async () => {
    await start(PLAIN, { lock: true });
    await store.add({ name: "HELIUS_RPC_URL", value: V1, by: "test:seed" });
    expect((await use(["HELIUS_RPC_URL"], agentHdr("a1"))).statusCode).toBe(200);
    const p = passes.make("task:price-check", 5 * MIN);
    const r = await use(["HELIUS_RPC_URL"], { [AGENT_HEADER]: "cron:price-check", [AGENT_TOKEN_HEADER]: p });
    expect([r.statusCode, r.json().locked]).toEqual([403, true]);
    expect((await askPass({ job: "price-check", minutes: 5 })).json().locked).toBe(true);
  });
});

// ---------------------------------------------------------------- other errors

describe("an error that is not the store's own", () => {
  it("gives a fixed 500, and the log line has no text of the error", async () => {
    const boom = () => Promise.reject(Object.assign(new Error(`disk said ${V1}`), { code: "EIO" }));
    const broken = { list: boom, add: boom, replace: boom, remove: boom, use: boom } as unknown as SecretsApiDeps["store"];
    await start(PLAIN, { store: broken });
    for (const [m, url, h, body] of [
      ["GET", "/api/secrets", user()], ["POST", "/api/secrets", user(), { name: "HELIUS_RPC_URL", value: V2 }],
      ["PUT", "/api/secrets/HELIUS_RPC_URL", user(), { value: V2 }], ["DELETE", "/api/secrets/HELIUS_RPC_URL", user()],
      ["GET", "/api/secrets/names", agentHdr("a1")], ["POST", "/api/secrets/use", agentHdr("a1"), { names: ["HELIUS_RPC_URL"] }],
    ] as [Method, string, H, unknown?][]) {
      const r = await ask(m, url, h, body);
      expect([m, url, r.statusCode, r.json()]).toEqual([m, url, 500, { error: SECRETS_API_ERR.internal }]);
    }
    expect(logs.length).toBe(6);
    for (const l of logs) expect(l).toMatch(/^\[settings\] secrets (GET|POST|PUT|DELETE) \/api\/secrets[^ ]* failed: EIO$/);
  });
});
