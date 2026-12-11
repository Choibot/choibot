// server/slack/routes.test.ts — the routes of Settings › Add-ons › Slack with fastify inject and
// the made-up Slack server: the view, the own app's Client ID, the link, Disconnect, the USER gate,
// the add-on of a console with no chief, and no token or code in any answer, file mode or log line.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate, type ChiefGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { SlackApi } from "./api.js";
import { slackConfig } from "./app.js";
import { LINES } from "./lines.js";
import { SlackLinker } from "./link.js";
import { NOT_CLIENT_ID } from "./manifest.js";
import { registerSlackOff, registerSlackRoutes } from "./routes.js";
import type { SlackRunner } from "./runner.js";
import { CODE, REFRESH, startFakeSlack, TEAM, TOKEN, type FakeSlack } from "./slack.fixture.js";
import { SlackStore } from "./store.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const OWN = "3333.4444";
const rec: AgentRecord = { id: "a1", label: "a1", repo: "/ws/app", worktree: "/ws/wt", branch: "agent/a1", baseBranch: "main", sessionId: null, hookToken: "tok-a1", status: "idle", createdAt: 1 };
const POSTS = ["start", "finish", "cancel", "switch", "disconnect", "app", "app/remove"];

let root: string;
let fake: FakeSlack;
let store: SlackStore;
let gate: ChiefGate;
let user: Record<string, string>;
let logs: string[];
let bodies: string[];
let runner: { tick: ReturnType<typeof vi.fn>; setOn: ReturnType<typeof vi.fn> };
let app: FastifyInstance;

async function build(env: Record<string, string> = {}, o: { gate?: ChiefGate | null } = {}): Promise<FastifyInstance> {
  const cfg = slackConfig({ CHOIBOT_SLACK_API: fake.base, ...env });
  const api = new SlackApi(cfg, fake.fetch);
  const a = Fastify();
  registerSlackRoutes(a, {
    gate: o.gate === undefined ? gate : o.gate, cfg, store, api, runner: runner as unknown as SlackRunner, tz: "UTC",
    linker: new SlackLinker({ cfg, env: {}, api, store }), log: (l) => logs.push(l),
  });
  // Every answer body, for the "no token, no code" checks.
  a.addHook("onSend", async (_req, _reply, payload) => { if (typeof payload === "string") bodies.push(payload); return payload; });
  await a.ready();
  return a;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "slack-routes-"));
  fake = await startFakeSlack();
  store = new SlackStore(join(root, "chief", "slack.json"));
  const devices = new DeviceStore(join(root, "devices.json"));
  user = { [USER_HEADER]: await devices.add("device-1") };
  gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents: { load: async (id: string) => (id === "a1" ? rec : null) } } });
  logs = []; bodies = [];
  runner = { tick: vi.fn(async () => {}), setOn: vi.fn(async () => {}) };
  app = await build();
});
afterEach(async () => {
  await app.close();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

const post = (path: string, payload: object = {}, headers: Record<string, string> = user, a = app) =>
  a.inject({ method: "POST", url: `/api/settings/slack/${path}`, headers, payload });
const view = async (a = app) => (await a.inject({ method: "GET", url: "/api/settings/slack" })).json();
const filePath = () => join(root, "chief", "slack.json");
// Every file under the test's data dir, as text.
const allFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name);
  return e.isDirectory() ? allFiles(p) : [readFileSync(p, "utf8")];
});
// A link through the routes: start (local return), then finish with the state of Slack's address.
async function link(o: { origin?: string; host?: string } = {}): Promise<LightMyRequestResponse> {
  const s = await post("start", o.origin ? { origin: o.origin } : {}, { ...user, host: o.host ?? "localhost:3100" });
  expect(s.statusCode).toBe(200);
  const state = new URL(s.json().url).searchParams.get("state")!;
  const f = await post("finish", { code: CODE, state });
  expect(f.statusCode).toBe(200);
  return f;
}

describe("GET /api/settings/slack", () => {
  it("is the view with no-store, before a link", async () => {
    const r = await app.inject({ method: "GET", url: "/api/settings/slack" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toEqual({
      chief: true, available: true, builtIn: true, ownApp: null, linked: false, workspace: null, on: false, lastRead: null, problem: null, waiting: null,
    });
  });
  it("shows a waiting start by its kind and time only", async () => {
    const s = await post("start", {}, { ...user, host: "localhost:3100" });
    expect(s.headers["cache-control"]).toBe("no-store");
    const state = new URL(s.json().url).searchParams.get("state")!;
    const r = await app.inject({ method: "GET", url: "/api/settings/slack" });
    expect(r.json().waiting).toEqual({ kind: "local", at: expect.any(Number) });
    expect(r.body).not.toContain(state);
  });
});

describe("the own Slack app's Client ID", () => {
  it("a Client ID is kept and shows in the view", async () => {
    const r = await post("app", { clientId: " 1234.5678 " });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.json()).toMatchObject({ ownApp: "1234.5678", available: true, builtIn: true, linked: false });
    expect((await store.read()).app).toEqual({ clientId: "1234.5678", at: expect.any(Number) });
  });
  it("a Client Secret or a token is refused with the one line, and is in no file and no log line", async () => {
    for (const clientId of [SECRET, `${TOKEN}-${SECRET}`, `1234.5678 ${SECRET}`, 1234.5678, null]) {
      const r = await post("app", { clientId });
      expect(r.statusCode, String(clientId)).toBe(400);
      expect(r.json()).toEqual({ error: "This is not a Client ID. Do not paste the Client Secret." });
      expect(r.json().error).toBe(NOT_CLIENT_ID);
      expect(r.body).not.toContain(SECRET);
    }
    // Other keys too: the one line, nothing kept.
    expect((await post("app", { clientId: "1234.5678", secret: SECRET })).json()).toEqual({ error: NOT_CLIENT_ID });
    expect(existsSync(filePath())).toBe(false);
    for (const text of allFiles(root)) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(TOKEN);
    }
    expect(logs.join("\n")).not.toContain(SECRET);
    expect(fake.requests).toEqual([]);
  });
  it("is refused while Slack is linked", async () => {
    await store.update((d) => { d.link = { team: TEAM, userId: "U1", access: TOKEN, linkedAt: 1 }; });
    for (const p of ["app", "app/remove"]) {
      const r = await post(p, { clientId: "1234.5678" });
      expect(r.statusCode, p).toBe(409);
      expect(r.json()).toEqual({ error: "Disconnect Slack first." });
    }
    expect((await store.read()).app).toBeUndefined();
  });
  it("app/remove goes back to ChoiBot's app", async () => {
    await post("app", { clientId: OWN });
    const r = await post("app/remove");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ builtIn: true, ownApp: null, available: true });
    expect((await store.read()).app).toBeUndefined();
  });
  it("a new Client ID ends a waiting start", async () => {
    const s = await post("start", {}, { ...user, host: "localhost:3100" });
    const state = new URL(s.json().url).searchParams.get("state")!;
    await post("app", { clientId: OWN });
    expect((await view()).waiting).toBeNull();
    const f = await post("finish", { code: CODE, state });
    expect(f.statusCode).toBe(400);
    expect(f.json()).toEqual({ error: LINES.old });
  });
});

describe("the code step", () => {
  it("a copied text with no state keeps the start; cancel ends it and shows Connect Slack again", async () => {
    const s = await post("start", { copy: true }, { ...user, host: "localhost:3100" });
    const state = new URL(s.json().url).searchParams.get("state")!;
    expect(state.startsWith("p.")).toBe(true);
    expect((await view()).waiting).toMatchObject({ kind: "copy" });
    const alone = await post("finish", { code: CODE });
    expect(alone.statusCode).toBe(400);
    expect(alone.json()).toEqual({ error: LINES.wholeCode });
    expect((await view()).waiting).toMatchObject({ kind: "copy" });
    expect(fake.requests).toEqual([]);
    expect((await post("cancel", { x: 1 })).statusCode).toBe(400);
    const c = await post("cancel");
    expect(c.statusCode).toBe(200);
    expect(c.json()).toMatchObject({ waiting: null, linked: false });
    const late = await post("finish", { code: CODE, state });
    expect(late.json()).toEqual({ error: LINES.old });
    expect(fake.requests).toEqual([]);
  });
});

describe("with no built-in Client ID", () => {
  it("and no own app: not available, and a start gets 503", async () => {
    const off = await build({ CHOIBOT_SLACK_CLIENT_ID: "" });
    try {
      expect(await view(off)).toMatchObject({ available: false, builtIn: false, ownApp: null });
      const r = await post("start", {}, user, off);
      expect(r.statusCode).toBe(503);
      expect(r.json()).toEqual({ error: LINES.noApp });
      // The own app makes it available.
      await post("app", { clientId: OWN }, user, off);
      expect(await view(off)).toMatchObject({ available: true, builtIn: false, ownApp: OWN });
      const s = await post("start", { origin: "http://localhost:3100" }, user, off);
      expect(s.statusCode).toBe(200);
      expect(new URL(s.json().url).searchParams.get("client_id")).toBe(OWN);
    } finally { await off.close(); }
  });
});

describe("link and Disconnect", () => {
  it("finish links, shows the workspace and starts a read", async () => {
    const f = await link();
    expect(f.json()).toEqual({ workspace: TEAM.name });
    expect(f.headers["cache-control"]).toBe("no-store");
    expect(await view()).toMatchObject({ linked: true, workspace: TEAM.name, on: true, waiting: null });
    expect(runner.tick).toHaveBeenCalledTimes(1);
    expect(logs).toEqual(["[slack] linked by device device-1"]);
  });
  it("Disconnect revokes the token and forgets it, and keeps the own Client ID", async () => {
    await post("app", { clientId: OWN });
    await link({ origin: "http://localhost:3100" });
    expect(readFileSync(filePath(), "utf8")).toContain(TOKEN);
    const r = await post("disconnect");
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ linked: false, workspace: null, ownApp: OWN, available: true });
    expect(fake.calls("auth.revoke").map((c) => c.auth)).toEqual([`Bearer ${TOKEN}`]);
    const text = readFileSync(filePath(), "utf8");
    for (const s of [TOKEN, REFRESH, "xox", "access", "refresh"]) expect(text).not.toContain(s);
    const d = await store.read();
    expect(d.link).toBeUndefined();
    expect(d.app?.clientId).toBe(OWN);
    expect(d.todos).toEqual([]);
    expect(logs.at(-1)).toBe("[slack] disconnected by device device-1");
  });
  it("Disconnect with ChoiBot's app removes the file", async () => {
    await link();
    await post("disconnect");
    expect(existsSync(filePath())).toBe(false);
    expect(await view()).toMatchObject({ linked: false, ownApp: null });
  });
  it("Disconnect forgets the tokens when Slack refuses the revoke", async () => {
    fake.answer("auth.revoke", () => ({ body: { ok: false, error: "invalid_auth" } }));
    await post("app", { clientId: OWN });
    await link({ origin: "http://localhost:3100" });
    const r = await post("disconnect");
    expect(r.statusCode).toBe(200);
    // Slack ended the token already: no step for the person.
    expect(r.json()).not.toHaveProperty("notice");
    expect(readFileSync(filePath(), "utf8")).not.toContain(TOKEN);
  });
  it("Disconnect with a revoke that fails: the tokens go, and the answer tells the step in Slack", async () => {
    for (const fail of [{ body: { ok: false, error: "fatal_error" } }, { status: 500, body: {} }]) {
      fake.answer("auth.revoke", () => fail);
      await link();
      const r = await post("disconnect");
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ linked: false, notice: LINES.revokeFailed });
      expect(existsSync(filePath())).toBe(false);
      expect(logs.at(-1)).toBe("[slack] disconnected by device device-1 (Slack did not end the token)");
      // The next view has no notice: the line is the answer of this one press.
      expect(await view()).not.toHaveProperty("notice");
    }
  });
  it("switch needs a link", async () => {
    const r = await post("switch", { on: false });
    expect(r.statusCode).toBe(409);
    await link();
    expect((await post("switch", { on: false })).statusCode).toBe(200);
    expect(runner.setOn).toHaveBeenCalledWith(false);
  });
});

describe("the USER gate", () => {
  const payloads: Record<string, object> = { start: {}, finish: { code: CODE, state: "x" }, cancel: {}, switch: { on: true }, disconnect: {}, app: { clientId: OWN }, "app/remove": {} };
  it("refuses every POST that is not the person's, and nothing changes", async () => {
    const others: Record<string, string>[] = [{}, { [USER_HEADER]: "not-a-device-token" }, { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" }];
    for (const p of POSTS) for (const h of others) {
      const r = await post(p, payloads[p], h);
      expect(r.statusCode, `${p} ${JSON.stringify(h)}`).toBe(403);
      expect(r.json()).toEqual({ error: "pair-required", userAuth: "log" });
    }
    expect(existsSync(filePath())).toBe(false);
    expect(fake.requests).toEqual([]);
    expect(runner.tick).not.toHaveBeenCalled();
    expect(runner.setOn).not.toHaveBeenCalled();
  });
  it("with no gate every POST is refused", async () => {
    const a = await build({}, { gate: null });
    try {
      for (const p of POSTS) {
        const r = await post(p, payloads[p], user, a);
        expect(r.statusCode, p).toBe(403);
        expect(r.json()).toEqual(NEEDS_CHIEF);
      }
    } finally { await a.close(); }
  });
});

describe("registerSlackOff", () => {
  it("GET says no chief; every POST is 403", async () => {
    const a = Fastify();
    registerSlackOff(a);
    await a.ready();
    try {
      const g = await a.inject({ method: "GET", url: "/api/settings/slack" });
      expect(g.headers["cache-control"]).toBe("no-store");
      expect(g.json()).toEqual({ chief: false, available: false, builtIn: false, ownApp: null, linked: false, workspace: null, on: false, lastRead: null, problem: null, waiting: null });
      for (const p of POSTS) {
        const r = await a.inject({ method: "POST", url: `/api/settings/slack/${p}`, headers: user, payload: {} });
        expect(r.statusCode, p).toBe(403);
        expect(r.json()).toEqual(NEEDS_CHIEF);
      }
    } finally { await a.close(); }
  });
});

describe("no token and no code leave the console", () => {
  it("slack.json is 0600 in a 0700 folder after a link", async () => {
    await link();
    expect(statSync(filePath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "chief")).mode & 0o777).toBe(0o700);
  });
  it("the view, every error line of start and finish, and the log lines hold no token and no code", async () => {
    const leaks = [TOKEN, REFRESH, CODE, "xox"];
    // Errors of finish: no start, a wrong state, Slack's errors, an error text that is a token.
    expect((await post("finish", { code: CODE, state: "x" })).statusCode).toBe(400);
    let s = await post("start", {}, { ...user, host: "localhost:3100" });
    expect((await post("finish", { code: CODE, state: "wrong" })).statusCode).toBe(400);
    expect((await post("finish", { error: TOKEN, state: new URL(s.json().url).searchParams.get("state")! })).statusCode).toBe(400);
    for (const error of ["invalid_code", TOKEN, "ratelimited"]) {
      fake.answer("oauth.v2.access", () => (error === "ratelimited"
        ? { status: 429, headers: { "retry-after": "30" }, body: { ok: false, error } }
        : { body: { ok: false, error } }));
      s = await post("start", {}, { ...user, host: "localhost:3100" });
      const f = await post("finish", { code: CODE, state: new URL(s.json().url).searchParams.get("state")! });
      expect(f.statusCode, error).toBe(400);
    }
    // Errors of start: the own app with a bad origin.
    await post("app", { clientId: OWN });
    expect((await post("start", { origin: "ftp://box.example.com" })).json()).toEqual({ error: LINES.appRefused });
    await post("app/remove");
    // A link, then the view with a problem line.
    fake.answer("oauth.v2.access", () => ({ body: { ok: true, team: TEAM, authed_user: { id: "U1", scope: "todos:read,todos:write", access_token: TOKEN, refresh_token: REFRESH, expires_in: 43200 } } }));
    await link();
    await store.update((d) => { d.problem = { kind: "other", at: 1, error: "fatal_error" }; });
    const v = await app.inject({ method: "GET", url: "/api/settings/slack" });
    expect(v.json()).toMatchObject({ linked: true, problem: { line: "Slack said: fatal_error.", lost: false } });
    await store.update((d) => { d.problem = { kind: "lost", at: 1 }; });
    expect((await view()).problem).toEqual({ line: LINES.lost, lost: true });

    const errors = bodies.map((b) => JSON.parse(b) as { error?: string }).filter((b) => b.error).map((b) => b.error);
    expect(errors).toEqual([
      LINES.old, LINES.old, LINES.denied,
      LINES.badCode, "Slack said: bad_answer. Press Connect Slack again.", "Slack said: ratelimited. Press Connect Slack again.",
      LINES.appRefused,
    ]);
    for (const b of bodies) for (const x of leaks) expect(b).not.toContain(x);
    for (const l of logs) for (const x of leaks) expect(l).not.toContain(x);
    // The made-up Slack got the code (only in the exchange) and the token (only in a header).
    expect(fake.requests.every((r) => r.path === "/api/oauth.v2.access")).toBe(true);
  });
});
