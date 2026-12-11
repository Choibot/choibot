// The secret ticket (POST /api/queue/:id/secret, secrets/api.ts; QueueActions.saveSecret): the
// paired device alone saves; the value goes to the secrets store and nowhere else (no queue file,
// answer, event, log line, refusal text or agent line holds it); the checks and the store call of
// Settings; the ticket closes in the same step; the asking agent can still withdraw it. A real
// chief core, a real QueueActions and SecretStore in a temp folder, the strong walls as index.ts
// registers them; on a local console and on a hosted one (the request over the front proxy).
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { registerStrongAccess } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, USER_HEADER } from "../chief/auth.js";
import { makeChiefCore, type ChiefCore } from "../chief/boot.js";
import { QueueActions, SECRET_NO_UNDO } from "../chief/queue/actions.js";
import { registerQueueApi } from "../chief/queue/api.js";
import { formatAnswerLine } from "../chief/queue/lines.js";
import { SECRET_SAVE_ROUTE } from "../chief/queue/schema.js";
import type { NewItem } from "../chief/queue/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { registerCoordinatorGate } from "../coordinator/gate.js";
import { COORDINATOR_ID } from "../coordinator/paths.js";
import { listenerKind } from "../frontproxy.js";
import { FLEET_MASTER_ID } from "../master/paths.js";
import { SECRETS_API_ERR, SECRETS_API_LIMITS, registerSecretsApi } from "./api.js";
import { RunPassStore } from "./pass.js";
import { SECRET_ERR } from "./rules.js";
import { SecretStore, secretsDirOf } from "./store.js";

vi.mock("../frontproxy.js", async (load) => {
  const real = await load<typeof import("../frontproxy.js")>();
  return { ...real, listenerKind: vi.fn(real.listenerKind) };
});
const realKind = (await vi.importActual<typeof import("../frontproxy.js")>("../frontproxy.js")).listenerKind;

type H = Record<string, string>;
const PLAIN = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" };
const STRONG = { ...PLAIN, CHIEF_AGENT_UID: "1234" };

// The made-up value of every test.
const VALUE = "example-value";
const VALUE_2 = "example-value-2";
const NAME = "WEATHER_API_KEY";
const NOTE = "For the daily digest";

const rec = (id: string, label: string, kind?: string): AgentRecord => ({
  id, label, repo: "/ws/app", worktree: "/w", branch: "b", baseBranch: "main", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...(kind ? { kind: kind as AgentRecord["kind"] } : {}),
});
const RECORDS: Record<string, AgentRecord> = {
  a1: rec("a1", "Daily weather digest"), a2: rec("a2", "Other worker"), "lead-app": rec("lead-app", "App lead", "lead"),
  [FLEET_MASTER_ID]: rec(FLEET_MASTER_ID, "Fleet master", "fleet-master"), [COORDINATOR_ID]: rec(COORDINATOR_ID, "Coordinator", "coordinator"),
};
const agents = { load: async (id: string) => RECORDS[id] ?? null };
const agentHdr = (id: string): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });

let root: string;
let app: FastifyInstance;
let core: ChiefCore;
let store: SecretStore;
let actions: QueueActions;
let t: number;
let logs: string[];
let consoleOut: string[];
let written: QueueItem[];
let kicks: string[];
let answers: string[];
let device: string;
let own: string;

async function start(env: H = PLAIN) {
  await app?.close();
  root = mkdtempSync(join(tmpdir(), "secret-ticket-"));
  core = makeChiefCore({ ...env, CHIEF_DATA_DIR: root }, { agents, log: (s) => { logs.push(s); } });
  core.writeConsoleToken();
  device = await core.devices.add("desk");
  own = readFileSync(core.paths.consoleToken, "utf8").trim();
  store = new SecretStore(secretsDirOf(root), { now: () => t });
  // Every item the queue writes (its events carry the same item: store.ts onChange).
  const write = core.queue.write.bind(core.queue);
  core.queue.write = async (item) => { written.push(item); await write(item); };
  actions = new QueueActions({
    store: core.queue, rules: core.rules, decisions: core.decisions, agents,
    deliverer: { kick: (id) => { kicks.push(id); } }, inbox: { cancel: () => "absent" }, audit: { append: async () => {} },
    undoMs: 600_000, now: () => t, log: (s) => { logs.push(s); },
    mergeState: async () => ({ state: "not-merged", detail: "open" }),
  });
  app = Fastify();
  registerCoordinatorGate(app);
  registerStrongAccess(app, { gate: core.gate, agents, queue: core.queue, pageRoute: "/*", env });
  registerQueueApi(app, {
    gate: core.gate, undoMs: 600_000, store: core.queue, actions, agents,
    add: async () => { throw new Error("no add here"); }, events: { addQueue: async () => {} },
    weekMetrics: async () => ({ decisions: 0, corrections: 0 }), hardened: () => false,
    prWatch: { refreshSoon: () => {} }, previewEnabled: false, now: () => t, log: (s) => { logs.push(s); },
  });
  registerSecretsApi(app, {
    gate: core.gate, store, passes: new RunPassStore({ now: () => t }), agents,
    runner: { devices: core.devices, token: () => core.noticeToken },
    ticket: actions, now: () => t, log: (s) => { logs.push(s); },
  });
  await app.ready();
}

beforeEach(async () => {
  t = 9_000_000_000;
  logs = [];
  consoleOut = [];
  written = [];
  kicks = [];
  answers = [];
  vi.mocked(listenerKind).mockImplementation(realKind);
  for (const m of ["log", "warn", "error", "info"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { consoleOut.push(a.map(String).join(" ")); });
  }
  await start();
});

// Every file under the data folder but the secrets store's own folder.
function filesOutsideStore(): string[] {
  const keep = secretsDirOf(root);
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (p === keep) continue;
      if (e.isDirectory()) walk(p);
      else out.push(readFileSync(p, "utf8"));
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}

// R1, each test: no answer, log line, console line, written item, agent line or file (outside the
// secrets store) holds a value. The audit of the store names the name only.
afterEach(async () => {
  const audit = join(secretsDirOf(root), "audit.jsonl");
  const places: [string, string][] = [
    ["answers", answers.join("\n")], ["logs", logs.join("\n")], ["console", consoleOut.join("\n")],
    ["written items", JSON.stringify(written)],
    ["agent lines", written.flatMap((i) => (i.answer ? [formatAnswerLine(i, i.answer)] : [])).join("\n")],
    ["files", filesOutsideStore().join("\n")], ["audit", existsSync(audit) ? readFileSync(audit, "utf8") : ""],
  ];
  for (const [where, text] of places) expect(text, where).not.toContain(VALUE);
  vi.restoreAllMocks();
  await app.close();
});

async function ask(method: "GET" | "POST", url: string, headers: H = {}, payload?: unknown, o: Partial<InjectOptions> = {}) {
  const r = await app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }), ...o });
  answers.push(r.body);
  return r;
}
const user = (): H => ({ [USER_HEADER]: device });
const save = (id: string, body: unknown, h: H = user(), o: Partial<InjectOptions> = {}) => ask("POST", `/api/queue/${id}/secret`, h, body, o);
const question: NewItem = { agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app", area: "app", kind: "question", title: "Weather key", body: "The digest reads the weather.", blocking: true };
const ticket = async (secret: { name: string; note?: string } = { name: NAME, note: NOTE }) => (await core.queue.add({ ...question, secret })).id;
const valueOf = async (name: string) => {
  const r = await store.use([name], "test:check");
  return r.ok ? r.values[name] : null;
};
const fileOf = (id: string) => readFileSync(join(core.paths.queueDir, `${id}.json`), "utf8");

describe("Save secret: the value goes to the store, the ticket closes in the same step", () => {
  for (const [where, over] of [["a local console", false], ["a hosted console (over the front proxy)", true]] as const) {
    it(`${where}: 200; the store has the value; the answer, the log line and the agent line name the secret only`, async () => {
      if (over) vi.mocked(listenerKind).mockImplementation(() => "proxy");
      const id = await ticket();
      t += 1000;
      const r = await save(id, { value: VALUE });
      expect(r.statusCode).toBe(200);
      const item = r.json() as QueueItem;
      expect(item.status).toBe("answered");
      expect(item.answer).toEqual({ value: "saved", text: `Saved ${NAME}`, by: "user", via: "tab", at: t });
      expect(item.delivery?.state).toBe("pending");
      expect(kicks).toEqual([id]);
      expect(await valueOf(NAME)).toBe(VALUE);
      expect((await store.list()).find((s) => s.name === NAME)).toMatchObject({ note: NOTE, changedBy: "device:desk" });
      expect(logs).toEqual([`[settings] secret added from ticket ${id}: ${NAME}`]);
      expect(formatAnswerLine(item, item.answer!)).toBe(`[queue ${id}] secret: Saved ${NAME}`);
      expect(fileOf(id)).not.toContain(VALUE);
    });
  }

  it("No: the ticket closes with No; nothing goes to the store; the agent line says No", async () => {
    const id = await ticket();
    const r = await ask("POST", `/api/queue/${id}/answer`, user(), { value: "no" });
    expect(r.statusCode).toBe(200);
    expect(r.json().answer).toMatchObject({ value: "no", by: "user" });
    expect(formatAnswerLine(r.json(), r.json().answer)).toBe(`[queue ${id}] secret: No`);
    expect(await store.list()).toEqual([]);
  });

  it("the name in use: without replace the store's 409 and the ticket stays open; with replace only the value changes", async () => {
    await store.add({ name: NAME, value: VALUE_2, note: "set in Settings", by: "device:desk" });
    const id = await ticket();
    const before = fileOf(id);
    const r = await save(id, { value: VALUE });
    expect([r.statusCode, r.json()]).toEqual([409, { error: SECRET_ERR.nameInUse }]);
    expect(fileOf(id)).toBe(before);
    expect(await valueOf(NAME)).toBe(VALUE_2);
    const again = await save(id, { value: VALUE, replace: true });
    expect(again.statusCode).toBe(200);
    expect(await valueOf(NAME)).toBe(VALUE);
    expect((await store.list()).find((s) => s.name === NAME)?.note).toBe("set in Settings");
    expect(logs).toEqual([`[settings] secret replaced from ticket ${id}: ${NAME}`]);
  });

  it("replace of a name that is not in use: the store's 404; the ticket stays open", async () => {
    const id = await ticket();
    const r = await save(id, { value: VALUE, replace: true });
    expect([r.statusCode, r.json()]).toEqual([404, { error: SECRET_ERR.unknown }]);
    expect((await core.queue.get(id))?.status).toBe("open");
  });

  it("two saves at once: the item lock takes one; the other gets 409 and the store keeps the first value", async () => {
    const id = await ticket();
    const [a, b] = await Promise.all([save(id, { value: VALUE }), save(id, { value: VALUE_2 })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    expect(await valueOf(NAME)).toBe(a.statusCode === 200 ? VALUE : VALUE_2);
    expect(kicks).toEqual([id]);
  });

  it("a ticket write that fails after the store took a new name: 500 with the fixed text; the name goes out again; the ticket stays open; a retry saves", async () => {
    const id = await ticket();
    const write = core.queue.write;
    core.queue.write = async () => { throw Object.assign(new Error(`disk full ${VALUE}`), { code: "ENOSPC" }); };
    const r = await save(id, { value: VALUE });
    core.queue.write = write;
    expect([r.statusCode, r.json()]).toEqual([500, { error: SECRETS_API_ERR.internal }]);
    expect((await core.queue.get(id))?.status).toBe("open");
    expect(await store.list()).toEqual([]);
    expect(logs).toEqual(["[settings] secrets POST /api/queue/:id/secret failed: ENOSPC"]);
    expect((await save(id, { value: VALUE })).statusCode).toBe(200);
  });

  it("a ticket write that fails after a replace: 500; the ticket stays open; a log line says the secret is replaced (no value)", async () => {
    await store.add({ name: NAME, value: VALUE_2, by: "device:desk" });
    const id = await ticket();
    const write = core.queue.write;
    core.queue.write = async () => { throw Object.assign(new Error(`disk full ${VALUE}`), { code: "ENOSPC" }); };
    const r = await save(id, { value: VALUE, replace: true });
    core.queue.write = write;
    expect([r.statusCode, r.json()]).toEqual([500, { error: SECRETS_API_ERR.internal }]);
    expect((await core.queue.get(id))?.status).toBe("open");
    expect(logs).toEqual([`[queue] ${id}: the secret is replaced, the ticket did not close`, "[settings] secrets POST /api/queue/:id/secret failed: ENOSPC"]);
    expect((await save(id, { value: VALUE, replace: true })).statusCode).toBe(200);
  });

  it("a ticket that is not a secret ticket: 400; an unknown ticket: 404; nothing goes to the store", async () => {
    const { id } = await core.queue.add(question);
    expect((await save(id, { value: VALUE })).statusCode).toBe(400);
    expect((await save("q00000000", { value: VALUE })).statusCode).toBe(404);
    expect(await store.list()).toEqual([]);
  });
});

describe("R3: the checks of Settings, a small body limit, one fixed text", () => {
  it("a value of 7 bytes, of 4097 bytes or of two lines: the store's own text; the ticket stays open", async () => {
    const id = await ticket();
    for (const value of ["exampl7", `${VALUE}${"x".repeat(4097 - VALUE.length)}`, `${VALUE}\n${VALUE}`]) {
      const r = await save(id, { value });
      expect([r.statusCode, r.json()]).toEqual([400, { error: SECRET_ERR.value }]);
    }
    expect((await save(id, { value: `${VALUE}${"x".repeat(4096 - VALUE.length)}` })).statusCode).toBe(200);
  });

  it("a body that is not understood: one fixed text; a body over the limit: 413", async () => {
    const id = await ticket();
    for (const body of [{ value: VALUE, name: "OTHER_KEY" }, { value: VALUE, replace: false }, { value: 12345678 }, {}, [VALUE]]) {
      const r = await save(id, body);
      expect([r.statusCode, r.json()], JSON.stringify(body)).toEqual([400, { error: SECRETS_API_ERR.bad }]);
    }
    const broken = await save(id, `{"value":"${VALUE}"`, user(), { headers: { ...user(), "content-type": "application/json" } });
    expect([broken.statusCode, broken.json()]).toEqual([400, { error: SECRETS_API_ERR.bad }]);
    const big = await save(id, { value: VALUE.repeat(Math.ceil(SECRETS_API_LIMITS.writeBytes / VALUE.length) + 1) });
    expect([big.statusCode, big.json()]).toEqual([413, { error: SECRETS_API_ERR.tooLarge }]);
    expect((await core.queue.get(id))?.status).toBe("open");
    expect(await store.list()).toEqual([]);
  });
});

describe("R2: the paired device alone", () => {
  const NOT_USER: [string, () => H][] = [
    ["the asking worker", () => agentHdr("a1")],
    ["a lead", () => agentHdr("lead-app")],
    ["the fleet master", () => agentHdr(FLEET_MASTER_ID)],
    ["the Coordinator", () => agentHdr(COORDINATOR_ID)],
    ["the console token", () => ({ [CONSOLE_HEADER]: own })],
    ["a cookie alone", () => ({ cookie: "choibot_session=test-cookie-0001" })],
    ["no caller", () => ({})],
    ["a wrong device token", () => ({ [USER_HEADER]: "x".repeat(43) })],
    ["an agent that also sends the device token", () => ({ ...agentHdr("a1"), [USER_HEADER]: device })],
  ];
  const NO_CREDENTIAL = new Set(["a cookie alone", "no caller", "a wrong device token"]);
  for (const [env, e] of [["plain", PLAIN], ["strong protection", STRONG]] as const) {
    it.each(NOT_USER)(`${env}: %s is refused, and nothing changes`, async (_n, hdr) => {
      if (e === STRONG) await start(STRONG);
      const id = await ticket();
      const before = fileOf(id);
      const r = await save(id, { value: VALUE }, hdr());
      // The strong wall answers a request with no valid credential 401 before the route; else 403.
      expect(r.statusCode).toBe(e === STRONG && NO_CREDENTIAL.has(_n) ? 401 : 403);
      expect(fileOf(id)).toBe(before);
      expect(await store.list()).toEqual([]);
      expect(kicks).toEqual([]);
    });
  }
});

describe("R5: the person only, and no undo after a save", () => {
  it("the answer route takes No only: a saved value, or any text, is refused there", async () => {
    const id = await ticket();
    for (const body of [{ value: "saved" }, { value: "saved", text: VALUE }, { value: VALUE }, { value: "approve" }]) {
      const r = await ask("POST", `/api/queue/${id}/answer`, user(), body);
      expect(r.statusCode, JSON.stringify(body)).toBe(400);
    }
    const saved = await ask("POST", `/api/queue/${id}/answer`, user(), { value: "saved" });
    expect(saved.json()).toEqual({ error: SECRET_SAVE_ROUTE });
    expect((await core.queue.get(id))?.status).toBe("open");
  });

  it("undo after a save is refused; after No the ticket opens again", async () => {
    const id = await ticket();
    expect((await save(id, { value: VALUE })).statusCode).toBe(200);
    const u = await ask("POST", `/api/queue/${id}/undo`, user());
    expect(u.statusCode).toBe(409);
    expect(u.json().error).toBe(SECRET_NO_UNDO);
    const other = await ticket({ name: "OTHER_API_KEY" });
    expect((await ask("POST", `/api/queue/${other}/answer`, user(), { value: "no" })).statusCode).toBe(200);
    expect((await ask("POST", `/api/queue/${other}/undo`, user())).statusCode).toBe(200);
    expect((await core.queue.get(other))?.status).toBe("open");
  });
});

describe("withdraw: the asking agent can still take its ticket back", () => {
  it("the worker withdraws its open secret ticket; a save after it gets 409 and stores nothing", async () => {
    const id = await ticket();
    const w = await ask("POST", `/api/queue/${id}/withdraw`, agentHdr("a1"));
    expect(w.statusCode).toBe(200);
    expect((await core.queue.get(id))?.status).toBe("withdrawn");
    expect((await save(id, { value: VALUE })).statusCode).toBe(409);
    expect(await store.list()).toEqual([]);
  });
});
