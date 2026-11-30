// server/widgets/api.test.ts — HTTP routes for agent widgets, driven with fastify inject.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_GONE, registerWidgetsApi, UNPIN_FIRST } from "./api.js";
import { WidgetStore } from "./store.js";
import { AgentTyper } from "./agent.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { PinStore } from "../pages/store.js";
import { envKey } from "../names.mjs";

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
    expect(full).toEqual({ html: "<p>hi</p>", data: { n: 1 }, history: [{ at: 1, data: 1 }, { at: 2, data: 2 }], state: {} });
    const part = (await app.inject({ method: "GET", url: `${W}/w1?since=1` })).json();
    expect(part).toEqual({ data: { n: 1 }, history: [{ at: 2, data: 2 }], state: {} });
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
    ];
    expect(res.map((r) => r.statusCode)).toEqual([404, 404, 404, 404, 404, 404, 404, 404]);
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
