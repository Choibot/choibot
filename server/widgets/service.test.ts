// server/widgets/service.test.ts — a widget with "service" in its meta.json (spec services §9): the
// snapshot on the refresh script's stdin or as data.json, the refusal of an args key "service", and
// the restart route (428 with the console's text first; the confirmed press names the service of the
// console's answer). The services are a recording fake here; manager.test.ts tests the one check.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerWidgetsApi, SERVICE_ERR } from "./api.js";
import { NO_SERVICES, SERVICE_NO_ANSWER, WidgetStore, type WidgetServices } from "./store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";
import { CHIEF_ERR, makeGate } from "../chief/gate.js";
import { AgentTyper } from "./agent.js";
import { parseMeta, resolveLayout } from "./meta.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { RESTART_ERR, type RestartBy, type RestartResult, type SvcSnapshot, type SvcView } from "../svc/manager.js";
import { SvcError } from "../svc/store.js";
import { SvcCtlError } from "../svc/control.js";
import { WIDGET_CHANGED } from "./partsAction.js";

let base: string;
let app: FastifyInstance;
let agents: SessionStore;
let widgets: WidgetStore;
let writes: string[];
let services: WidgetServices | undefined;
let restarts: [string, RestartBy][];
let state: SvcView["state"];
let restartResult: RestartResult;
let snapshotFails: boolean | Error;
let unfinished: boolean;

// The real gate: the person's browser has its device token; agent a1 sends its own headers.
const USER = "user-token";
const PERSON = { [USER_HEADER]: USER };
const AGENT = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "t" };

const SNAP: SvcSnapshot = { name: "price-bot", state: "running", since: "2026-12-01T09:12:03.000Z", restarts: 2, approvedAt: "2026-12-01T09:00:00.000Z", log: ["price 41.2", "price 41.3"] };

function fakeServices(): WidgetServices {
  return {
    snapshot: async (name) => {
      if (snapshotFails) throw snapshotFails instanceof Error ? snapshotFails : new Error("show failed");
      return { ...SNAP, name };
    },
    view: async (name) => {
      if (name !== "price-bot") throw new SvcError(404, "no such service");
      return { name, state, restarts: 2, memoryMb: 256, argv: ["python3", "bot.py"], dataDir: "/d", ...(unfinished ? { unfinished: true as const } : {}) };
    },
    restartNotByPerson: async (name, by) => {
      restarts.push([name, by]);
      return restartResult;
    },
  };
}

function rec(id: string): AgentRecord {
  return { id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null, hookToken: "t", status: "idle", createdAt: 1, cwd: base };
}

async function widget(wid: string, files: Record<string, string>, exec: string[] = []): Promise<string> {
  const dir = join(widgets.root, "a1", wid);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries({ "widget.html": "<p>hi</p>", ...files })) {
    await writeFile(join(dir, name), body);
    if (exec.includes(name)) await chmod(join(dir, name), 0o755);
  }
  return dir;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "widgets-svc-"));
  agents = new SessionStore(join(base, "agents"));
  restarts = [];
  state = "running";
  restartResult = "restarted";
  snapshotFails = false;
  unfinished = false;
  services = fakeServices();
  widgets = new WidgetStore(join(base, "widgets"), { services: () => services });
  writes = [];
  const terminals = {
    has: () => true, hasSession: async () => true, inputReady: () => true, reattach: async () => null,
    write: (_id: string, d: string) => { writes.push(d); },
  };
  app = Fastify();
  const gate = makeGate({
    misconfigured: null, userAuth: "log",
    deps: { agents, devices: { verify: async (tok: string) => (tok === USER ? { label: "laptop", createdAt: 1, lastUsedAt: 1 } : null) } },
  });
  registerWidgetsApi(app, { agents, widgets, typer: new AgentTyper({ terminals, sleep: async () => {} }), workspaceDir: base, services: () => services, gate });
  await app.ready();
  await agents.save(rec("a1"));
});
afterEach(async () => {
  await app.close();
  await rm(base, { recursive: true, force: true });
});

const W = "/api/agents/a1/widgets";
const post = (url: string, payload: object = {}, headers: Record<string, string> = PERSON) => app.inject({ method: "POST", url, payload, headers });
const META = JSON.stringify({ title: "Price bot", service: "price-bot" });
// A refresh script that prints its stdin (the args as JSON) back as data.
const ECHO = "#!/bin/sh\ncat\n";

describe("meta.json service", () => {
  it("takes a name of the services' name rule and drops any other value", () => {
    expect(parseMeta(META).service).toBe("price-bot");
    for (const bad of ["Price", "a", "../x", "x/y", "bot\n", "-bot", "a%b", 7, null, ["price-bot"], `b${"x".repeat(40)}`]) {
      expect(parseMeta(JSON.stringify({ service: bad })).service).toBeUndefined();
    }
    expect(resolveLayout("w", parseMeta(META), {}).service).toBe("price-bot");
    expect(resolveLayout("w", parseMeta("{}"), {}).service).toBeNull();
  });
  it("shows in the list entry of the widget", async () => {
    await widget("svc", { "meta.json": META });
    await widget("plain", {});
    const list = (await app.inject({ method: "GET", url: W })).json().widgets as { id: string; service: string | null }[];
    expect(list.map((w) => [w.id, w.service])).toEqual([["plain", null], ["svc", "price-bot"]]);
  });
});

describe("the refresh of a widget with a service", () => {
  it("the script gets its args and the console's snapshot under the key service on stdin", async () => {
    await widget("svc", { "meta.json": META, refresh: ECHO }, ["refresh"]);
    const res = await post(`${W}/svc/refresh`, { args: { range: "1h" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ range: "1h", service: SNAP });
    expect(JSON.parse(await readFile(join(widgets.root, "a1/svc/data.json"), "utf8"))).toEqual({ range: "1h", service: SNAP });
  });
  it("an args key service is refused, and the script does not run", async () => {
    const ran = join(base, "ran");
    await widget("svc", { "meta.json": META, refresh: `#!/bin/sh\ntouch '${ran}'\necho '{}'\n` }, ["refresh"]);
    for (const args of [{ service: { name: "other", state: "running" } }, { service: null }, ["service"], "x"]) {
      const res = await post(`${W}/svc/refresh`, { args });
      expect(res.statusCode).toBe(400);
    }
    expect((await post(`${W}/svc/refresh`, { args: { service: 1 } })).json()).toEqual({ error: 'args: the key "service" is the console\'s for a widget with a service' });
    expect(existsSync(ran)).toBe(false);
  });
  it("a widget with no service keeps its args as they are, key service too", async () => {
    await widget("plain", { refresh: ECHO }, ["refresh"]);
    const res = await post(`${W}/plain/refresh`, { args: { service: "mine" } });
    expect(res.json().data).toEqual({ service: "mine" });
  });
  it("no script: the snapshot is the data.json and a history entry, and no agent is asked", async () => {
    await widget("svc", { "meta.json": META });
    const res = await post(`${W}/svc/refresh`, {});
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: "script", data: SNAP, status: { ok: true } });
    expect(JSON.parse(await readFile(join(widgets.root, "a1/svc/data.json"), "utf8"))).toEqual(SNAP);
    const got = (await app.inject({ method: "GET", url: `${W}/svc` })).json();
    expect(got.history.map((h: { data: unknown }) => h.data)).toEqual([SNAP]);
    expect(writes).toEqual([]);
    // Also the console's own (confirmed) refresh: no text to the agent.
    expect((await post(`${W}/svc/refresh`, { confirmed: true })).statusCode).toBe(200);
    expect(writes).toEqual([]);
    expect((await post(`${W}/svc/refresh`, { args: { service: 1 } })).statusCode).toBe(400);
  });
  it("a read that fails: the old data stays and the status says why", async () => {
    await widget("svc", { "meta.json": META });
    await post(`${W}/svc/refresh`, {});
    snapshotFails = true;
    const res = await post(`${W}/svc/refresh`, {});
    expect(res.json()).toMatchObject({ mode: "script", data: SNAP, status: { ok: false, error: `the state of service price-bot could not be read: ${SERVICE_NO_ANSWER}` } });
    // A refusal of the user manager: its short line only, never its stderr (paths, unit names).
    snapshotFails = new SvcCtlError("show", "Failed to connect to bus: /run/user/1000/bus");
    const ctl = await post(`${W}/svc/refresh`, {});
    expect(ctl.json().status.error).toBe("the state of service price-bot could not be read: the service manager refused (show)");
    services = undefined;
    await widget("run", { "meta.json": META, refresh: ECHO }, ["refresh"]);
    const none = await post(`${W}/run/refresh`, {});
    expect(none.json()).toMatchObject({ status: { ok: false, error: NO_SERVICES } });
    expect(existsSync(join(widgets.root, "a1/run/data.json"))).toBe(false);
  });
});

describe("choibot.service(\"restart\"): the route", () => {
  const S = `${W}/svc/service`;
  beforeEach(async () => { await widget("svc", { "meta.json": META }); });

  it("no confirmed: 428 with the console's text and the name of its record, and no restart", async () => {
    for (const body of [{ verb: "restart" }, { verb: "restart", confirmed: "true" }, { verb: "restart", name: "price-bot" }]) {
      const res = await post(S, body);
      expect([res.statusCode, res.json()]).toEqual([428, { needsConfirm: true, text: "Restart price-bot?", name: "price-bot" }]);
    }
    expect(restarts).toEqual([]);
  });
  it("the confirmed press restarts through the one check, as a widget's", async () => {
    const res = await post(S, { verb: "restart", name: "price-bot", confirmed: true });
    expect([res.statusCode, res.json()]).toEqual([200, { ok: true }]);
    expect(restarts).toEqual([["price-bot", "widget"]]);
  });
  it("the confirmed press is the person's: an agent's own call, or one with no credential, is refused and nothing restarts", async () => {
    for (const headers of [AGENT, {}]) {
      const res = await post(S, { verb: "restart", name: "price-bot", confirmed: true }, headers);
      expect([res.statusCode, res.json()]).toEqual([403, { error: CHIEF_ERR.pairRequired, userAuth: "log" }]);
    }
    expect(restarts).toEqual([]);
  });
  it("in the middle of an update: no bar, and the refusal of the check goes back", async () => {
    unfinished = true;
    const bar = await post(S, { verb: "restart" });
    expect([bar.statusCode, bar.json()]).toEqual([409, { error: RESTART_ERR.unfinished }]);
    restartResult = "unfinished";
    const res = await post(S, { verb: "restart", name: "price-bot", confirmed: true });
    expect([res.statusCode, res.json()]).toEqual([409, { error: RESTART_ERR.unfinished }]);
  });
  it("a press with a name that is not the widget's service is refused", async () => {
    for (const name of ["other", "", undefined, "Price-Bot"]) {
      const res = await post(S, { verb: "restart", name, confirmed: true });
      expect([res.statusCode, res.json()]).toEqual([409, { error: WIDGET_CHANGED }]);
    }
    expect(restarts).toEqual([]);
  });
  it("only restart: no stop, no start, no other verb", async () => {
    for (const verb of ["stop", "start", "start-again", "remove", undefined, ["restart"]]) {
      const res = await post(S, { verb, name: "price-bot", confirmed: true });
      expect([res.statusCode, res.json()]).toEqual([400, { error: SERVICE_ERR.verb }]);
    }
    expect(restarts).toEqual([]);
  });
  it("a service that does not run: no bar, and the refusal of the check goes back", async () => {
    for (const s of ["stopped", "failed", "starting", "still-running"] as const) {
      state = s;
      const res = await post(S, { verb: "restart" });
      expect([s, res.statusCode, res.json()]).toEqual([s, 409, { error: RESTART_ERR["not-running"] }]);
    }
    // It stopped after the bar opened: the check refuses at the press.
    restartResult = "not-running";
    const res = await post(S, { verb: "restart", name: "price-bot", confirmed: true });
    expect([res.statusCode, res.json()]).toEqual([409, { error: RESTART_ERR["not-running"] }]);
  });
  it("a widget with no service, an unknown service, or no services on this console", async () => {
    await widget("plain", {});
    expect((await post(`${W}/plain/service`, { verb: "restart" })).json()).toEqual({ error: SERVICE_ERR.none });
    await widget("gone", { "meta.json": JSON.stringify({ service: "gone-bot" }) });
    const gone = await post(`${W}/gone/service`, { verb: "restart" });
    expect([gone.statusCode, gone.json()]).toEqual([404, { error: RESTART_ERR["no-service"] }]);
    services = undefined;
    const none = await post(S, { verb: "restart" });
    expect([none.statusCode, none.json()]).toEqual([409, { error: NO_SERVICES }]);
    expect((await post(`${W}/nosuch/service`, { verb: "restart" })).statusCode).toBe(404);
    expect(restarts).toEqual([]);
  });
});
