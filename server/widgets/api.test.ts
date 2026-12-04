// server/widgets/api.test.ts — HTTP routes for agent widgets, driven with fastify inject.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_GONE, registerWidgetsApi, UNPIN_FIRST } from "./api.js";
import { WidgetStore } from "./store.js";
import { AgentTyper } from "./agent.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { PinStore } from "../pages/store.js";
import { envKey } from "../names.mjs";
import { LEVEL_RULES, NONE_ROUTES } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER } from "../chief/auth.js";
import { registerCodeRouteGate } from "../chief/coderoutes.js";
import { makeGate } from "../chief/gate.js";
import { partsReference } from "./reference.js";

let base: string;
let app: FastifyInstance;
let agents: SessionStore;
let widgets: WidgetStore;
let writes: string[];

function rec(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null,
    hookToken: "t", status: "idle", createdAt: 1, cwd: base, ...over,
  };
}

async function widget(agentId: string, wid: string, files: Record<string, string> = {}, exec: string[] = []): Promise<string> {
  const dir = join(widgets.root, agentId, wid);
  await mkdir(dir, { recursive: true });
  for (const [name, body] of Object.entries({ "widget.html": "<p>hi</p>", ...files })) {
    await mkdir(join(dir, name, ".."), { recursive: true });
    await writeFile(join(dir, name), body);
    if (exec.includes(name)) await chmod(join(dir, name), 0o755);
  }
  return dir;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "widgets-api-"));
  agents = new SessionStore(join(base, "agents"));
  widgets = new WidgetStore(join(base, "widgets"));
  writes = [];
  const terminals = {
    has: () => true, hasSession: async () => true, inputReady: () => true, reattach: async () => null,
    write: (_id: string, d: string) => { writes.push(d); },
  };
  app = Fastify();
  registerWidgetsApi(app, { agents, widgets, typer: new AgentTyper({ terminals, sleep: async () => {} }), workspaceDir: base });
  await app.ready();
  await agents.save(rec("a1"));
});
afterEach(async () => {
  await app.close();
  await rm(base, { recursive: true, force: true });
});

const W = "/api/agents/a1/widgets";
const post = (url: string, payload: object = {}) => app.inject({ method: "POST", url, payload });
const put = (url: string, payload: object) => app.inject({ method: "PUT", url, payload });

describe("GET /api/agents/:id/widgets", () => {
  it("lists the agent's widgets", async () => {
    await widget("a1", "w1", { "meta.json": JSON.stringify({ title: "T" }) });
    const res = await app.inject({ method: "GET", url: W });
    expect(res.statusCode).toBe(200);
    expect(res.json().widgets).toMatchObject([{ id: "w1", title: "T", hasRefresh: false }]);
  });
  it("404s a lead", async () => {
    await agents.save(rec("lead-app-shop", { kind: "lead" }));
    expect((await app.inject({ method: "GET", url: "/api/agents/lead-app-shop/widgets" })).statusCode).toBe(404);
  });

  it("404s an unknown agent, a master agent and a malformed id", async () => {
    await agents.save(rec("fleet-master", { kind: "fleet-master" }));
    expect((await app.inject({ method: "GET", url: "/api/agents/nope/widgets" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/agents/fleet-master/widgets" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/agents/%2E%2E/widgets" })).statusCode).toBe(404);
  });
});

describe("GET /api/agents/:id/widgets/:wid", () => {
  it("returns html, data, history and state; ?since leaves out html", async () => {
    await widget("a1", "w1", { "data.json": '{"n":1}', "history.jsonl": '{"at":1,"data":1}\n{"at":2,"data":2}\n' });
    const full = (await app.inject({ method: "GET", url: `${W}/w1` })).json();
    expect(full).toEqual({ kind: "html", html: "<p>hi</p>", data: { n: 1 }, history: [{ at: 1, data: 1 }, { at: 2, data: 2 }], state: {} });
    const part = (await app.inject({ method: "GET", url: `${W}/w1?since=1` })).json();
    expect(part).toEqual({ data: { n: 1 }, history: [{ at: 2, data: 2 }], state: {} });
  });
  it("a parts widget: kind and the checked parts, no html", async () => {
    await widget("a1", "p", { "parts.json": JSON.stringify({ parts: [{ type: "state", from: "s" }] }), "data.json": '{"s":"ok"}' });
    const res = await app.inject({ method: "GET", url: `${W}/p` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ kind: "parts", parts: { ok: true, columns: 1, parts: [{ ok: true, part: { type: "state", from: "s" } }] }, data: { s: "ok" } });
    expect("html" in body).toBe(false);
    expect((await app.inject({ method: "GET", url: W })).json().widgets).toMatchObject([{ id: "p", kind: "parts" }]);
  });
  it("404s an unknown or malformed widget id; 413 for widget.html over 1 MB", async () => {
    expect((await app.inject({ method: "GET", url: `${W}/nope` })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `${W}/Bad` })).statusCode).toBe(404);
    await widget("a1", "big", { "widget.html": "x".repeat(1024 * 1024 + 1) });
    expect((await app.inject({ method: "GET", url: `${W}/big` })).statusCode).toBe(413);
  });
});

describe("POST refresh", () => {
  it("script mode: runs the script and answers with data and status", async () => {
    await widget("a1", "w1", { refresh: "#!/bin/sh\necho '{\"n\":5}'\n" }, ["refresh"]);
    const res = await post(`${W}/w1/refresh`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ mode: "script", data: { n: 5 }, status: { ok: true, mode: "script" } });
  });
  it("agent mode: 428 with the exact text and nothing typed until confirmed", async () => {
    await widget("a1", "w1");
    const res = await post(`${W}/w1/refresh`);
    expect(res.statusCode).toBe(428);
    expect(res.json()).toEqual({
      needsConfirm: true,
      text: `[widget w1] Refresh: get fresh data and write it as JSON to ${join(widgets.root, "a1", "w1")}/data.json.`,
    });
    expect(writes).toEqual([]);
  });
  it("agent mode confirmed: types the text; a second one within 10 s is 429", async () => {
    await widget("a1", "w1");
    const res = await post(`${W}/w1/refresh`, { confirmed: true, args: { d: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ mode: "agent" });
    expect(writes[0]).toContain("[widget w1] Refresh: get fresh data");
    expect(writes[0]).toContain(' Args: {"d":1}');
    expect((await post(`${W}/w1/refresh`, { confirmed: true })).statusCode).toBe(429);
  });
  it("409 for an issue agent and for an agent that is not running, before any confirm", async () => {
    await agents.save(rec("i1", { kind: "issue" }));
    await agents.save(rec("d1", { status: "done" }));
    await widget("i1", "w1");
    await widget("d1", "w1");
    const issue = await post("/api/agents/i1/widgets/w1/refresh");
    expect(issue.statusCode).toBe(409);
    expect(issue.json().error).toBe("not for issue agents");
    const done = await post("/api/agents/d1/widgets/w1/refresh");
    expect(done.statusCode).toBe(409);
    expect(done.json().error).toBe("agent not running");
  });
  it("agent mode: 400 when the args make the message too long; nothing typed", async () => {
    await widget("a1", "w1");
    const res = await post(`${W}/w1/refresh`, { confirmed: true, args: { s: "x".repeat(2000) } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("args too long");
    expect(writes).toEqual([]);
  });
  it("agent mode: the 428 text is exactly the typed text", async () => {
    await widget("a1", "w1");
    const args = { note: "a\n\nb" };
    const first = await post(`${W}/w1/refresh`, { args });
    expect(first.statusCode).toBe(428);
    await post(`${W}/w1/refresh`, { args, confirmed: true });
    expect(writes[0]).toBe(`\x1b[200~${first.json().text}\x1b[201~`);
  });
  it("a parts widget: the refresh script gets {} on stdin, even when the call sends args", async () => {
    const echo = "#!/bin/sh\nprintf '{\"stdin\":'; cat; printf '}'\n";
    await widget("a1", "p", { "parts.json": JSON.stringify({ parts: [{ type: "state", from: "s" }] }), refresh: echo }, ["refresh"]);
    const res = await post(`${W}/p/refresh`, { args: { d: 1 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ stdin: {} });
    // An html widget: the args reach the script, as before.
    await widget("a1", "h", { refresh: echo }, ["refresh"]);
    expect((await post(`${W}/h/refresh`, { args: { d: 1 } })).json().data).toEqual({ stdin: { d: 1 } });
  });
  it("a parts widget in agent mode: the typed text has no args", async () => {
    await widget("a1", "p", { "parts.json": JSON.stringify({ parts: [{ type: "state", from: "s" }] }) });
    const res = await post(`${W}/p/refresh`, { args: { d: 1 } });
    expect(res.statusCode).toBe(428);
    expect(res.json().text).not.toContain("Args:");
  });
  it("415 for a text/plain body", async () => {
    await widget("a1", "w1");
    const res = await app.inject({
      method: "POST", url: `${W}/w1/refresh`, headers: { "content-type": "text/plain" }, payload: "{}",
    });
    expect(res.statusCode).toBe(415);
  });
});

describe("POST ask", () => {
  it("428 with the text, then types it once confirmed", async () => {
    await widget("a1", "w1");
    const first = await post(`${W}/w1/ask`, { text: "hello" });
    expect(first.statusCode).toBe(428);
    expect(first.json()).toEqual({ needsConfirm: true, text: "[widget w1] hello" });
    const ok = await post(`${W}/w1/ask`, { text: "hello", confirmed: true });
    expect(ok.json()).toEqual({ ok: true });
    expect(writes[0]).toBe("\x1b[200~[widget w1] hello\x1b[201~");
  });
  it("400 without text", async () => {
    await widget("a1", "w1");
    expect((await post(`${W}/w1/ask`, { text: "  " })).statusCode).toBe(400);
  });
  it("the 428 text is exactly the typed text, whitespace collapsed", async () => {
    await widget("a1", "w1");
    const text = "line 1\n\n\n\n\n\nhidden line\t\tend";
    const first = await post(`${W}/w1/ask`, { text });
    expect(first.json().text).toBe("[widget w1] line 1 hidden line end");
    await post(`${W}/w1/ask`, { text, confirmed: true });
    expect(writes[0]).toBe(`\x1b[200~${first.json().text}\x1b[201~`);
  });
});

describe("POST action", () => {
  it("returns the result; bad name 400; missing script 400 not runnable", async () => {
    await widget("a1", "w1", { "actions/echo": "#!/bin/sh\ncat\n" }, ["actions/echo"]);
    const res = await post(`${W}/w1/action`, { name: "echo", args: { a: 1 } });
    expect(res.json()).toEqual({ result: { a: 1 } });
    expect((await post(`${W}/w1/action`, { name: "../x" })).statusCode).toBe(400);
    const missing = await post(`${W}/w1/action`, { name: "nope" });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toBe("not runnable");
  });
  it("an html widget of another agent: no confirm, and the script gets body.args, as before", async () => {
    await agents.save(rec("b1"));
    await widget("b1", "w1", { "actions/echo": ECHO }, ["actions/echo"]);
    const res = await post("/api/agents/b1/widgets/w1/action", { name: "echo", args: { a: 1, extra: "x" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: { text: { a: 1, extra: "x" } } });
  });
  it("an html widget with confirmed in the body: 409 the widget changed, and the script does not run", async () => {
    const ran = join(base, "ran");
    await widget("a1", "w1", { "actions/echo": marker(ran) }, ["actions/echo"]);
    for (const confirmed of [true, false]) {
      const res = await post(`${W}/w1/action`, { name: "echo", confirmed });
      expect([res.statusCode, res.json()]).toEqual([409, { error: "the widget changed" }]);
    }
    expect(existsSync(ran)).toBe(false);
    const res = await post(`${W}/w1/action`, { name: "echo" });
    expect(res.statusCode).toBe(200);
    expect(existsSync(ran)).toBe(true);
  });
});

// An action script that prints its stdin (the args as JSON) back as {"text": <stdin>}.
const ECHO = "#!/bin/sh\nprintf '{\"text\":'; cat; printf '}'\n";
// An action script that leaves a mark file, then prints {}.
const marker = (path: string) => `#!/bin/sh\ntouch '${path}'\necho '{}'\n`;

describe("POST action, kind parts (spec widget-parts §4)", () => {
  const PARTS = JSON.stringify({
    parts: [
      { type: "state", from: "s", acts: [{ label: "Restart", action: "restart", args: { n: 1 } }] },
      { type: "buttons", items: [{ label: "Deploy", action: "deploy", args: { env: "staging" } }] },
      { type: "form", action: "send", submit: "Send", fields: [{ name: "count", label: "Count", kind: "number", min: 1, max: 5 }] },
    ],
  });
  const parts = (agentId: string, files: Record<string, string> = {}, exec: string[] = []) =>
    widget(agentId, "p", { "parts.json": PARTS, ...files }, exec);
  const P = `${W}/p/action`;

  it("no confirmed: 428 and the script does not run", async () => {
    const ran = join(base, "ran");
    await parts("a1", { "actions/restart": marker(ran) }, ["actions/restart"]);
    for (const body of [{ name: "restart", args: { n: 1 } }, { name: "restart", args: { n: 1 }, confirmed: "true" }]) {
      const res = await post(P, body);
      expect([res.statusCode, res.json()]).toEqual([428, { error: "needs a confirm" }]);
    }
    expect(existsSync(ran)).toBe(false);
  });
  it("confirmed and declared: the script gets the declared args; other args are 400", async () => {
    await parts("a1", { "actions/deploy": ECHO }, ["actions/deploy"]);
    const extra = await post(P, { name: "deploy", confirmed: true, args: { env: "staging", other: "x" } });
    expect([extra.statusCode, extra.json()]).toEqual([400, { error: "args do not match parts.json" }]);
    const res = await post(P, { name: "deploy", confirmed: true, args: { env: "staging" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ result: { text: { env: "staging" } } });
  });
  it("a form: the script gets the checked fields; a field out of range is 400", async () => {
    await parts("a1", { "actions/send": ECHO }, ["actions/send"]);
    expect((await post(P, { name: "send", confirmed: true, args: { count: 2 } })).json()).toEqual({ result: { text: { count: 2 } } });
    const bad = await post(P, { name: "send", confirmed: true, args: { count: 9 } });
    expect([bad.statusCode, bad.json()]).toEqual([400, { error: "Count: over 5" }]);
  });
  it("a file in actions/ that parts.json does not declare: 400 not declared, and it does not run", async () => {
    const ran = join(base, "ran");
    await parts("a1", { "actions/other": marker(ran) }, ["actions/other"]);
    const res = await post(P, { name: "other", confirmed: true });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "not declared" }]);
    expect(existsSync(ran)).toBe(false);
  });
  it("declared but no file: 400 not runnable", async () => {
    await parts("a1");
    const res = await post(P, { name: "deploy", confirmed: true, args: { env: "staging" } });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "not runnable" }]);
  });
  it("a bad name is 400", async () => {
    await parts("a1");
    const res = await post(P, { name: "../x", confirmed: true });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "bad action name" }]);
  });
  it("parts.json made wrong after the first GET: every action is refused", async () => {
    const ran = join(base, "ran");
    const dir = await parts("a1", { "actions/deploy": marker(ran) }, ["actions/deploy"]);
    expect((await app.inject({ method: "GET", url: `${W}/p` })).json().parts.ok).toBe(true);
    await writeFile(join(dir, "parts.json"), "{not json");
    const res = await post(P, { name: "deploy", confirmed: true, args: { env: "staging" } });
    expect([res.statusCode, res.json()]).toEqual([400, { error: "not declared" }]);
    // A wrong part: what it declares does not count either.
    await writeFile(join(dir, "parts.json"), JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Merge", action: "deploy" }] }] }));
    expect((await post(P, { name: "deploy", confirmed: true })).json()).toEqual({ error: "not declared" });
    expect(existsSync(ran)).toBe(false);
  });
  it("another agent's widget with the same id: each URL checks its own parts.json and runs its own script", async () => {
    await parts("a1", { "actions/restart": ECHO }, ["actions/restart"]);
    await agents.save(rec("b1"));
    const other = JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Restart", action: "restart", args: { n: 2 } }] }] });
    await widget("b1", "p", { "parts.json": other, "actions/restart": "#!/bin/sh\nprintf '{\"text\":{\"by\":\"b1\",\"args\":'; cat; printf '}}'\n" }, ["actions/restart"]);
    const a = await post(P, { name: "restart", confirmed: true, args: { n: 2 } });
    expect([a.statusCode, a.json()]).toEqual([400, { error: "args do not match parts.json" }]);
    const b = await post("/api/agents/b1/widgets/p/action", { name: "restart", confirmed: true, args: { n: 2 } });
    expect(b.json()).toEqual({ result: { text: { by: "b1", args: { n: 2 } } } });
  });
  it("another agent's widget with the same id: B's confirm, B's declared names and B's refresh rule", async () => {
    // A declares deploy; B does not, but B has the file.
    await parts("a1", { "actions/deploy": ECHO }, ["actions/deploy"]);
    await agents.save(rec("b1"));
    const ranRestart = join(base, "b1-restart");
    const ranDeploy = join(base, "b1-deploy");
    const bParts = JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Restart", action: "restart", args: { n: 2 } }] }] });
    const echoStdin = "#!/bin/sh\nprintf '{\"stdin\":'; cat; printf '}'\n";
    await widget(
      "b1", "p",
      { "parts.json": bParts, "actions/restart": marker(ranRestart), "actions/deploy": marker(ranDeploy), refresh: echoStdin },
      ["actions/restart", "actions/deploy", "refresh"],
    );
    const B = "/api/agents/b1/widgets/p";
    const noConfirm = await post(`${B}/action`, { name: "restart", args: { n: 2 } });
    expect([noConfirm.statusCode, noConfirm.json()]).toEqual([428, { error: "needs a confirm" }]);
    expect(existsSync(ranRestart)).toBe(false);
    const notDeclared = await post(`${B}/action`, { name: "deploy", confirmed: true, args: { env: "staging" } });
    expect([notDeclared.statusCode, notDeclared.json()]).toEqual([400, { error: "not declared" }]);
    expect(existsSync(ranDeploy)).toBe(false);
    const refresh = await post(`${B}/refresh`, { args: { d: 1 } });
    expect([refresh.statusCode, refresh.json().data]).toEqual([200, { stdin: {} }]);
  });
  it("two runs in flight: the third is 429", async () => {
    const marks = join(base, "marks");
    const gate = join(base, "gate");
    await mkdir(marks);
    const wait = `#!/bin/sh\ntouch '${marks}'/run.$$\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\necho '{}'\n`;
    await parts("a1", { "actions/deploy": wait }, ["actions/deploy"]);
    const body = { name: "deploy", confirmed: true, args: { env: "staging" } };
    const first = [post(P, body), post(P, body)];
    await vi.waitFor(async () => expect((await readdir(marks)).length).toBe(2), { timeout: 5000, interval: 20 });
    const third = await post(P, body);
    expect([third.statusCode, third.json()]).toEqual([429, { error: "too many actions running" }]);
    await writeFile(gate, "");
    expect((await Promise.all(first)).map((r) => r.statusCode)).toEqual([200, 200]);
  });

  // confirmed is not a log-in: the route does not ask who calls. This test is at
  // the code route gate level only (USER_ONLY does not list this route), so a
  // caller with agent headers, confirmed true and a declared action runs it. On a
  // hardened server, registerStrongAccess (server/chief/access.ts) refuses agent
  // callers before the route. The reference tells agents that a run is no proof
  // of a person.
  it("a caller with agent headers and confirmed true runs a declared action: confirmed is no proof of a person", async () => {
    const HARD = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices: { verify: async () => null }, agents } });
    const gated = Fastify();
    try {
      registerCodeRouteGate(gated, { gate, agents, env: HARD });
      // A USER_ONLY route: it shows that the gate is on and sees the agent headers.
      gated.post("/api/services", async () => ({ ok: true }));
      registerWidgetsApi(gated, { agents, widgets, typer: new AgentTyper({ terminals: { has: () => true, hasSession: async () => true, inputReady: () => true, reattach: async () => null, write: () => {} }, sleep: async () => {} }), workspaceDir: base });
      await gated.ready();
      const headers = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "t" };
      const svc = await gated.inject({ method: "POST", url: "/api/services", headers, payload: {} });
      expect([svc.statusCode, svc.json().error]).toEqual([403, "pair-required"]);
      const ran = join(base, "ran");
      await parts("a1", { "actions/deploy": marker(ran) }, ["actions/deploy"]);
      const res = await gated.inject({ method: "POST", url: P, headers, payload: { name: "deploy", confirmed: true, args: { env: "staging" } } });
      expect(res.statusCode).toBe(200);
      expect(existsSync(ran)).toBe(true);
    } finally {
      await gated.close();
    }
  });
  it("the reference says a run is no proof of a person and no approval, and shows the question with both names in quotes", () => {
    const ref = partsReference().replace(/\s+/g, " ");
    expect(ref).toContain("A run is never a proof that a person pressed and never an approval: a decision goes through the queue.");
    expect(ref).toContain('asks "Run "<action>" by "<agent>"?"');
  });
});

describe("PUT state and ui", () => {
  it("saves state; 400 without state; 413 over 64 KB; 404 unknown widget", async () => {
    await widget("a1", "w1");
    expect((await put(`${W}/w1/state`, { state: { tab: 2 } })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: "GET", url: `${W}/w1` })).json().state).toEqual({ tab: 2 });
    expect((await put(`${W}/w1/state`, {})).statusCode).toBe(400);
    expect((await put(`${W}/w1/state`, { state: "x".repeat(70_000) })).statusCode).toBe(413);
    expect((await put(`${W}/nope/state`, { state: {} })).statusCode).toBe(404);
  });
  it("saves ui overrides that the list applies", async () => {
    await widget("a1", "w1");
    expect((await put(`${W}/w1/ui`, { width: "wide", autoRefresh: null })).json()).toEqual({ ok: true });
    const [w] = (await app.inject({ method: "GET", url: W })).json().widgets;
    expect(w).toMatchObject({ width: "wide", autoRefresh: null });
  });
});

describe("PUT faults", () => {
  const report = { size: "box", theme: "dark", width: 260, height: 180, faults: [{ kind: "cut", part: "stats", n: 1, over: 12 }] };
  const kept = async (dir: string) => JSON.parse(await readFile(join(dir, "faults.json"), "utf8"));
  const older = (dir: string) => utimes(join(dir, "faults.json"), new Date(Date.now() - 11_000), new Date(Date.now() - 11_000));

  it("writes one fixed file of the widget in the address, whatever ids and names the body holds", async () => {
    const dir = await widget("a1", "w1"), other = await widget("a1", "w2");
    const t = Date.now();
    const r = await put(`${W}/w1/faults`, { ...report, at: 1, agentId: "a2", widgetId: "w2", file: "../w2/widget.html", data: { orders: 41 } });
    expect(r.json()).toEqual({ ok: true });
    const file = await kept(dir);
    expect(file).toEqual({ ...report, at: expect.any(Number) });
    expect(file.at).toBeGreaterThanOrEqual(t);
    expect((await readdir(dir)).sort()).toEqual(["faults.json", "widget.html"]);
    expect(await readdir(other)).toEqual(["widget.html"]);
  });
  it("one report in 10 seconds (429), then the new one takes the place of the old one", async () => {
    const dir = await widget("a1", "w1");
    const next = { ...report, faults: [] };
    expect((await put(`${W}/w1/faults`, report)).statusCode).toBe(200);
    expect((await put(`${W}/w1/faults`, next)).statusCode).toBe(429);
    expect((await Promise.all([1, 2, 3].map(() => put(`${W}/w1/faults`, next)))).map((r) => r.statusCode)).toEqual([429, 429, 429]);
    expect((await kept(dir)).faults).toHaveLength(1);
    await older(dir);
    expect((await put(`${W}/w1/faults`, next)).statusCode).toBe(200);
    expect((await kept(dir)).faults).toEqual([]);
  });
  it("two reports at the same moment: one file, one 429", async () => {
    await widget("a1", "w1");
    const codes = (await Promise.all([1, 2].map(() => put(`${W}/w1/faults`, report)))).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([200, 429]);
  });
  it("the file is 4 KB or less, also for the largest report; a body over 16 KB is refused", async () => {
    const dir = await widget("a1", "w1");
    const many = [...Array(60)].flatMap(() => [{ kind: "script", pageText: '"'.repeat(60) }, { kind: "cut", part: "river", n: 999, over: 99_999 }]);
    expect((await put(`${W}/w1/faults`, { ...report, faults: many })).statusCode).toBe(200);
    expect((await stat(join(dir, "faults.json"))).size).toBeLessThanOrEqual(4096);
    expect((await put(`${W}/w1/faults`, { ...report, faults: [{ kind: "script", pageText: "x".repeat(17_000) }] })).statusCode).toBe(413);
  });
  it("replaces a link in place of the file, and does not write through it", async () => {
    const dir = await widget("a1", "w1"), far = join(base, "far.txt");
    await writeFile(far, "mine");
    await utimes(far, new Date(0), new Date(0));
    await symlink(far, join(dir, "faults.json"));
    expect((await put(`${W}/w1/faults`, report)).statusCode).toBe(200);
    expect(await readFile(far, "utf8")).toBe("mine");
    expect((await lstat(join(dir, "faults.json"))).isFile()).toBe(true);
  });
  it("has the checks of the state route: JSON only, a known agent, a known widget; no report is a 400", async () => {
    const dir = await widget("a1", "w1");
    const plain = await app.inject({ method: "PUT", url: `${W}/w1/faults`, headers: { "content-type": "text/plain" }, payload: JSON.stringify(report) });
    expect(plain.statusCode).toBe(415);
    expect((await put(`${W}/nope/faults`, report)).statusCode).toBe(404);
    expect((await put(`${W}/..%2Fw1/faults`, report)).statusCode).toBe(404);
    expect((await put("/api/agents/gone/widgets/w1/faults", report)).statusCode).toBe(404);
    expect((await put(`${W}/w1/faults`, { faults: [] })).statusCode).toBe(400);
    expect(await readdir(dir)).toEqual(["widget.html"]);
  });
  it("gives no agent a right: in strong protection no level but the user's holds the route", () => {
    const route = "PUT /api/agents/:id/widgets/:wid/faults";
    for (const rules of Object.values(LEVEL_RULES)) expect(rules.has(route)).toBe(false);
    expect(NONE_ROUTES.has(route)).toBe(false);
    for (const rules of Object.values(LEVEL_RULES)) expect(rules.has(route.replace("faults", "state"))).toBe(false);
  });
});

describe("DELETE", () => {
  it("removes the widget folder, then 404s", async () => {
    const dir = await widget("a1", "w1");
    expect((await app.inject({ method: "DELETE", url: `${W}/w1` })).json()).toEqual({ ok: true });
    expect(existsSync(dir)).toBe(false);
    expect((await app.inject({ method: "DELETE", url: `${W}/w1` })).statusCode).toBe(404);
  });
});

// A widget pinned as a page outlives its agent: its routes answer with no agent record, a script
// runs in the workspace folder, and nothing is typed to a deleted agent.
describe("kept widgets (pinned as pages)", () => {
  let kapp: FastifyInstance;
  let pages: PinStore;
  let ws: string;
  const kinject = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) =>
    kapp.inject({ method, url, ...(payload ? { payload } : {}) });
  const pinIt = async (agentId: string, widgetId: string) => {
    const r = await pages.pin({ agentId, widgetId, title: widgetId, agentTitle: agentId, device: "laptop" });
    if (!r.ok) throw new Error(r.error);
  };

  beforeEach(async () => {
    ws = join(base, "ws");
    await mkdir(ws);
    pages = new PinStore(join(base, "pages", "pages.json"));
    const terminals = {
      has: () => true, hasSession: async () => true, inputReady: () => true, reattach: async () => null,
      write: (_id: string, d: string) => { writes.push(d); },
    };
    kapp = Fastify();
    registerWidgetsApi(kapp, { agents, widgets, typer: new AgentTyper({ terminals, sleep: async () => {} }), workspaceDir: ws, pages, pagesOn: true });
    await kapp.ready();
    await agents.save(rec("a2"));
  });
  afterEach(async () => { await kapp.close(); });

  it("with the pages off (no chief), a kept widget answers 404 as on main, runs no script, and its folder stays", async () => {
    const ran = join(base, "ran");
    const script = `#!/bin/sh\ntouch '${ran}'\necho '{}'\n`;
    const dir = await widget("a2", "w1", { refresh: script, "actions/go": script }, ["refresh", "actions/go"]);
    await pinIt("a2", "w1");
    await agents.delete("a2");
    const off = Fastify();
    const terminals = {
      has: () => true, hasSession: async () => true, inputReady: () => true, reattach: async () => null,
      write: (_id: string, d: string) => { writes.push(d); },
    };
    registerWidgetsApi(off, { agents, widgets, typer: new AgentTyper({ terminals, sleep: async () => {} }), workspaceDir: ws, pages });
    await off.ready();
    const u = "/api/agents/a2/widgets/w1";
    const send = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object) => off.inject({ method, url, ...(payload ? { payload } : {}) });
    const res = [
      await send("GET", u), await send("POST", `${u}/refresh`, {}), await send("POST", `${u}/refresh`, { confirmed: true }),
      await send("POST", `${u}/action`, { name: "go" }), await send("POST", `${u}/ask`, { text: "hi", confirmed: true }),
      await send("PUT", `${u}/state`, { state: {} }), await send("PUT", `${u}/ui`, { width: "wide" }), await send("DELETE", u),
      await send("PUT", `${u}/faults`, { size: "box", theme: "dark", width: 260, height: 180, faults: [] }),
    ];
    expect(res.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404, 404, 404, 404]);
    expect((await send("GET", "/api/agents/a2/widgets")).statusCode).toBe(404);
    expect(existsSync(ran)).toBe(false);
    expect(writes).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    // The same store with the pages on: the kept widget answers (the pin was not lost).
    expect((await kinject("GET", u)).statusCode).toBe(200);
    await off.close();
  });

  it("a kept widget answers when its agent record is gone", async () => {
    await widget("a2", "w1", { "meta.json": JSON.stringify({ title: "Kept" }) });
    await widget("a2", "w2");
    await pinIt("a2", "w1");
    await agents.delete("a2");
    const one = await kinject("GET", "/api/agents/a2/widgets/w1");
    expect(one.statusCode).toBe(200);
    expect(one.json().html).toBe("<p>hi</p>");
    const list = await kinject("GET", "/api/agents/a2/widgets");
    expect(list.statusCode).toBe(200);
    expect(list.json().widgets.map((w: { id: string }) => w.id)).toEqual(["w1"]);
    expect((await kinject("PUT", "/api/agents/a2/widgets/w1/state", { state: { tab: 1 } })).statusCode).toBe(200);
    expect((await kinject("PUT", "/api/agents/a2/widgets/w1/ui", { width: "wide" })).statusCode).toBe(200);
  });

  it("a widget of a gone agent that is not pinned is still 404", async () => {
    await widget("a2", "w1", { refresh: "#!/bin/sh\necho '{}'\n", "actions/go": "#!/bin/sh\necho '{}'\n" }, ["refresh", "actions/go"]);
    await widget("a2", "w2");
    await pinIt("a2", "w2");
    await agents.delete("a2");
    // A lead's widget is never kept, even with a pin record.
    await agents.save(rec("lead-x", { kind: "lead" }));
    await widget("lead-x", "w1");
    await pinIt("lead-x", "w1");
    for (const a of ["a2", "lead-x", "nobody"]) {
      const u = `/api/agents/${a}/widgets/w1`;
      const res = [
        await kinject("GET", u), await kinject("POST", `${u}/refresh`, { confirmed: true }), await kinject("POST", `${u}/action`, { name: "go" }),
        await kinject("POST", `${u}/ask`, { text: "hi", confirmed: true }), await kinject("PUT", `${u}/state`, { state: {} }),
        await kinject("PUT", `${u}/ui`, { width: "wide" }), await kinject("DELETE", u),
      ];
      expect(res.map((r) => r.statusCode), a).toEqual([404, 404, 404, 404, 404, 404, 404]);
    }
    expect((await kinject("GET", "/api/agents/nobody/widgets")).statusCode).toBe(404);
    expect((await kinject("GET", "/api/agents/lead-x/widgets")).statusCode).toBe(404);
    expect(writes).toEqual([]);
  });

  it("a pinned widget whose record file cannot be read is not kept: its routes answer 404, as for any widget of that record", async () => {
    await widget("a2", "w1", { refresh: "#!/bin/sh\necho '{}'\n", "actions/go": "#!/bin/sh\necho '{}'\n" }, ["refresh", "actions/go"]);
    await pinIt("a2", "w1");
    await writeFile(join(base, "agents", "a2.json"), "{not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const u = "/api/agents/a2/widgets/w1";
    const res = [
      await kinject("GET", u), await kinject("POST", `${u}/refresh`, { confirmed: true }), await kinject("POST", `${u}/action`, { name: "go" }),
      await kinject("POST", `${u}/ask`, { text: "hi", confirmed: true }), await kinject("PUT", `${u}/state`, { state: {} }),
      await kinject("PUT", `${u}/ui`, { width: "wide" }), await kinject("DELETE", u),
    ];
    expect(res.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404, 404]);
    expect((await kinject("GET", "/api/agents/a2/widgets")).statusCode).toBe(404);
    expect(writes).toEqual([]);
    warn.mockRestore();
  });

  it("a kept script runs in the workspace folder", async () => {
    const script = `#!/bin/sh\nprintf '{"cwd":"%s","dir":"%s"}' "$(pwd)" "$${envKey("WIDGET_DIR")}"\n`;
    const dir = await widget("a2", "w1", { refresh: script, "actions/where": script }, ["refresh", "actions/where"]);
    await pinIt("a2", "w1");
    await agents.delete("a2");
    const res = await kinject("POST", "/api/agents/a2/widgets/w1/refresh", {});
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ cwd: ws, dir });
    expect((await kinject("POST", "/api/agents/a2/widgets/w1/action", { name: "where" })).json().result).toEqual({ cwd: ws, dir });
  });

  it("a script runs in the workspace folder when its agent's record is there but its folder is gone", async () => {
    const script = `#!/bin/sh\nprintf '{"cwd":"%s"}' "$(pwd)"\n`;
    await widget("a2", "w1", { refresh: script, "actions/where": script }, ["refresh", "actions/where"]);
    await pinIt("a2", "w1");
    const gone = join(base, "gone-tree");
    await mkdir(gone);
    await agents.save(rec("a2", { repo: "r", worktree: gone, cwd: gone }));
    rmSync(gone, { recursive: true, force: true });
    const res = await kinject("POST", "/api/agents/a2/widgets/w1/refresh", {});
    expect([res.statusCode, res.json().status.ok, res.json().data]).toEqual([200, true, { cwd: ws }]);
    const act = await kinject("POST", "/api/agents/a2/widgets/w1/action", { name: "where" });
    expect([act.statusCode, act.json().result]).toEqual([200, { cwd: ws }]);
  });

  it("a script of a record with a live folder runs in that folder", async () => {
    const script = `#!/bin/sh\nprintf '{"cwd":"%s"}' "$(pwd)"\n`;
    await widget("a2", "w1", { refresh: script, "actions/where": script }, ["refresh", "actions/where"]);
    await pinIt("a2", "w1");
    const live = join(base, "live-tree");
    await mkdir(live);
    await agents.save(rec("a2", { repo: "r", worktree: live, cwd: live }));
    const res = await kinject("POST", "/api/agents/a2/widgets/w1/refresh", {});
    expect([res.statusCode, res.json().status.ok, res.json().data]).toEqual([200, true, { cwd: live }]);
    expect((await kinject("POST", "/api/agents/a2/widgets/w1/action", { name: "where" })).json().result).toEqual({ cwd: live });
  });

  it("agent refresh and ask of a kept widget say the agent is deleted", async () => {
    await widget("a2", "w1");
    await pinIt("a2", "w1");
    await agents.delete("a2");
    for (const [url, body] of [["refresh", { confirmed: true }], ["refresh", {}], ["ask", { text: "hi", confirmed: true }], ["ask", { text: "hi" }]] as const) {
      const res = await kinject("POST", `/api/agents/a2/widgets/w1/${url}`, body);
      expect([res.statusCode, res.json()]).toEqual([409, { error: AGENT_GONE }]);
    }
    expect(AGENT_GONE).toBe("The agent of this page is deleted.");
    expect(writes).toEqual([]);
  });

  it("a kept parts widget: an action is 409 and does not run; its refresh script still runs", async () => {
    const ran = join(base, "ran");
    const declared = JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Restart", action: "restart" }] }] });
    await widget("a2", "p", { "parts.json": declared, "actions/restart": marker(ran), refresh: "#!/bin/sh\necho '{\"n\":1}'\n" }, ["actions/restart", "refresh"]);
    await pinIt("a2", "p");
    await agents.delete("a2");
    for (const body of [{ name: "restart", confirmed: true }, { name: "restart" }]) {
      const res = await kinject("POST", "/api/agents/a2/widgets/p/action", body);
      expect([res.statusCode, res.json()]).toEqual([409, { error: AGENT_GONE }]);
    }
    expect(existsSync(ran)).toBe(false);
    const refresh = await kinject("POST", "/api/agents/a2/widgets/p/refresh", {});
    expect([refresh.statusCode, refresh.json().data]).toEqual([200, { n: 1 }]);
  });

  it("the person cannot remove a pinned widget from the strip", async () => {
    const kept = await widget("a2", "w1");
    const plain = await widget("a2", "w2");
    await pinIt("a2", "w1");
    const res = await kinject("DELETE", "/api/agents/a2/widgets/w1");
    expect([res.statusCode, res.json()]).toEqual([409, { error: UNPIN_FIRST }]);
    expect(UNPIN_FIRST).toBe("Unpin this page first.");
    expect(existsSync(kept)).toBe(true);
    expect((await kinject("DELETE", "/api/agents/a2/widgets/w2")).statusCode).toBe(200);
    expect(existsSync(plain)).toBe(false);
    // The same for a kept widget whose agent is deleted.
    await agents.delete("a2");
    expect((await kinject("DELETE", "/api/agents/a2/widgets/w1")).statusCode).toBe(409);
    expect(existsSync(kept)).toBe(true);
  });
});
