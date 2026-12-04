import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAgentApi } from "./api.js";
import { registerAuth } from "../auth.js";
import { makeSessionValue } from "../session.js";
import { SessionStore, type AgentRecord } from "./store.js";
import { SubList } from "./sublist.js";
import { clearSubagentSummaries } from "./subagents.js";
import type { ChiefGate } from "../chief/gate.js";
import { configureMask } from "../secrets/mask.js";
import { SecretStore } from "../secrets/store.js";

let base: string;
let root: string;
let store: SessionStore;
let subs: SubList;
let app: FastifyInstance;

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const A = "a521e7a16e68e274c";
const B = "a60f72618901508d2";
const C = "a70f72618901508d3";
const rec = (over: Partial<AgentRecord>): AgentRecord => ({
  id: "a1", label: "", repo: "/r", worktree: "/w/tree", branch: "b", baseBranch: "m",
  sessionId: "sess-1", hookToken: "t", status: "idle", createdAt: 1, ...over,
});
const sessionPath = (id: string): string => join(root, "-w-tree", `${id}.jsonl`);
const subDir = (id: string): string => join(root, "-w-tree", id, "subagents");

// A sub-agent's own file: a start, and (finished) a closing message.
async function subFile(id: string, over: { done?: boolean; model?: string } = {}, session = "sess-1"): Promise<void> {
  const d = subDir(session);
  await mkdir(d, { recursive: true });
  const line = (o: object, ms: number): string => JSON.stringify({ parentUuid: null, isSidechain: true, agentId: id, timestamp: ago(ms), ...o });
  const lines = [
    line({ type: "user", uuid: `${id}-u`, message: { role: "user", content: "brief" } }, 60_000),
    line({ type: "assistant", uuid: `${id}-t`, message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: `tu-${id}`, name: "Read", input: { description: "Read store.ts" } }] } }, 30_000),
    ...(over.done ? [
      line({ type: "user", uuid: `${id}-r`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tu-${id}`, content: "x" }] } }, 20_000),
      line({ type: "assistant", uuid: `${id}-s`, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }, 10_000),
    ] : []),
  ];
  await writeFile(join(d, `agent-${id}.jsonl`), lines.join("\n") + "\n");
  await writeFile(join(d, `agent-${id}.meta.json`), JSON.stringify({ agentType: "general-purpose", description: `Task ${id.slice(1, 4)}`, ...(over.model ? { model: over.model } : {}) }));
}

function build(chief?: ChiefGate): FastifyInstance {
  const a = Fastify();
  registerAuth(a);
  registerAgentApi(a, {
    terminals: { has: () => false, kill: () => {} } as never, store, subs,
    hub: { emitEvent: () => {} } as never, workspaceDir: base, projectsRoot: root,
    ...(chief ? { chief } : {}),
  });
  return a;
}
const get = (url: string, a = app) => a.inject({ method: "GET", url });
const hook = (id: string, payload: object) => app.inject({ method: "POST", url: `/api/agents/${id}/hook?token=t`, payload });
const start = (id: string, session = "sess-1") => ({ hook_event_name: "SubagentStart", agent_id: id, agent_type: "general-purpose", session_id: session });

beforeAll(async () => {
  process.env.CONSOLE_COOKIE_SECRET = "x".repeat(32);
  base = await mkdtemp(join(tmpdir(), "subsroute-"));
  root = join(base, "projects");
  store = new SessionStore(join(base, "agents"));
  subs = new SubList(join(base, "agents", "subs"));
  await mkdir(join(root, "-w-tree"), { recursive: true });
  await writeFile(sessionPath("sess-1"), "");
  await writeFile(sessionPath("sess-2"), "");
  app = build();
  await app.ready();
});
afterAll(async () => { await app.close(); await rm(base, { recursive: true, force: true }); });
beforeEach(async () => {
  clearSubagentSummaries();
  await rm(subDir("sess-1"), { recursive: true, force: true });
  for (const id of ["a1", "lead1", "nofile"]) await subs.drop(id);
  await store.save(rec({}));
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("hook route: the list", () => {
  it("notes SubagentStart and SubagentStop, and a Stop with a list closes the lost ones", async () => {
    await hook("a1", start(A));
    await hook("a1", start(B));
    expect((await subs.read("a1", "sess-1")).map((e) => [e.id, e.end === undefined])).toEqual([[B, true], [A, true]]);
    await hook("a1", { hook_event_name: "SubagentStop", agent_id: A, session_id: "sess-1" });
    await hook("a1", { hook_event_name: "Stop", session_id: "sess-1", background_tasks: [] });
    expect((await subs.read("a1", "sess-1")).every((e) => e.end !== undefined)).toBe(true);
  });

  it("a Stop with no background_tasks ends nothing", async () => {
    await hook("a1", start(A));
    await hook("a1", { hook_event_name: "Stop", session_id: "sess-1" });
    expect((await subs.read("a1", "sess-1"))[0]!.end).toBeUndefined();
  });

  it("the delete route drops the file of the agent", async () => {
    await store.save(rec({ id: "del1", status: "done", worktree: "/tmp/does-not-exist-wt" }));
    await hook("del1", start(A));
    await subs.read("del1", "sess-1"); // the note is not waited for by the hook: a read waits for it
    expect(await readdir(join(base, "agents", "subs"))).toContain("del1.json");
    expect((await app.inject({ method: "POST", url: "/api/agents/del1/delete" })).statusCode).toBe(202);
    expect(await readdir(join(base, "agents", "subs"))).not.toContain("del1.json");
  });

  it("the thread route gives the number of entries of the session as subsTotal", async () => {
    await store.save(rec({ id: "nofile", sessionId: "sess-none" }));
    expect(await get("/api/agents/a1/thread").then((r) => r.json())).not.toHaveProperty("subsTotal");
    await hook("a1", start(A));
    await hook("a1", start(B));
    expect((await get("/api/agents/a1/thread")).json().subsTotal).toBe(2);
    await hook("nofile", start(A, "sess-none"));
    expect((await get("/api/agents/nofile/thread")).json()).toMatchObject({ ok: false, subsTotal: 1 });
  });
});

describe("GET /api/agents/:id/subagents", () => {
  it("names the session by a short hash that changes with the session (not the id itself)", async () => {
    const one = (await get("/api/agents/a1/subagents")).json();
    expect(one.session).toMatch(/^[0-9a-f]{12}$/);
    expect(one.session).not.toContain("sess-1");
    await store.save(rec({ sessionId: "sess-2" }));
    expect((await get("/api/agents/a1/subagents")).json().session).not.toBe(one.session);
  });

  it("gives rows: at work first, then ended; the state follows the agent and the file", async () => {
    await subFile(A, { model: "Opus 5.5" });
    await subFile(B, { done: true });
    await subFile(C);
    await subs.note("a1", start(A), 1000);
    await subs.note("a1", start(B), 2000);
    await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: B, session_id: "sess-1" }, 3000);
    await subs.note("a1", start(C), 4000);
    await store.patch("a1", { bg: [{ id: A, kind: "sub", at: Date.now() }] });
    const res = await get("/api/agents/a1/subagents");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json();
    expect(body).toMatchObject({ ok: true, total: 3, running: 1, from: 0, later: false });
    const by = Object.fromEntries(body.rows.map((r: any) => [r.id, r]));
    expect(by[A]).toMatchObject({ state: "running", model: "Opus 5.5", description: `Task ${A.slice(1, 4)}` });
    expect(by[B].state).toBe("done");
    expect(by[B].end - by[B].start).toBe(50_000); // both times come from its file
    expect(by[C].state).toBe("stopped"); // open entry, the agent waits and holds no such work
    expect(body.rows.map((r: any) => r.id)).toEqual([C, A, B]); // open (newest start) first, then ended
  });

  it("an agent that runs has its open sub-agents at work; one whose file says done is done", async () => {
    await subFile(A);
    await subFile(B, { done: true });
    await subs.note("a1", start(A), 1000);
    await subs.note("a1", start(B), 2000);
    await store.patch("a1", { status: "running" });
    const rows = (await get("/api/agents/a1/subagents")).json().rows;
    expect(Object.fromEntries(rows.map((r: any) => [r.id, r.state]))).toEqual({ [A]: "running", [B]: "done" });
  });

  it("on a running agent an entry that a hook ended is done, and its row is kept (no read again)", async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `f${String(i).padStart(7, "0")}`);
    for (const [i, id] of ids.entries()) {
      await subFile(id); // no closing message
      await subs.note("a1", start(id), 1000 + i);
      await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: id, session_id: "sess-1" }, 2000 + i);
    }
    await store.patch("a1", { status: "running" });
    const first = (await get("/api/agents/a1/subagents")).json().rows;
    expect(first.map((r: any) => [r.state, r.end])).toEqual([...ids].reverse().map((_, i) => ["done", 2004 - i]));
    await rm(subDir("sess-1"), { recursive: true, force: true });
    const again = (await get("/api/agents/a1/subagents")).json().rows;
    expect(again.map((r: any) => r.description)).toEqual(first.map((r: any) => r.description));
    expect(again[0].description).not.toBe("");
  });

  it("an open entry that is not at work (stopped) is not kept: the next answer reads again", async () => {
    await subFile(A);
    await subs.note("a1", start(A), 1000);
    expect((await get("/api/agents/a1/subagents")).json().rows[0]).toMatchObject({ state: "stopped" });
    await rm(subDir("sess-1"), { recursive: true, force: true });
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe("");
  });

  it("an ended entry with no readable file is not kept: it is read again later", async () => {
    await subs.note("a1", start(A), 1000);
    await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: A, session_id: "sess-1" }, 2000);
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe("");
    await subFile(A, { done: true });
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe(`Task ${A.slice(1, 4)}`);
  });

  it("a sub-agent with no readable file still shows, from its entry", async () => {
    await subs.note("a1", start(A), 1000);
    await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: A, session_id: "sess-1", agent_type: "x" }, 5000);
    const rows = (await get("/api/agents/a1/subagents")).json().rows;
    expect(rows).toEqual([{ id: A, description: "", agentType: "general-purpose", state: "done", last: 5000, end: 5000, start: 1000 }]);
  });

  it("gives only the entries of the session of the record", async () => {
    await subs.note("a1", start(A, "sess-old"), 1000);
    await subs.note("a1", start(B), 2000);
    const body = (await get("/api/agents/a1/subagents")).json();
    expect(body.rows.map((r: any) => r.id)).toEqual([B]);
    expect(body.total).toBe(1);
  });

  it("an ended one read one time costs no read in the next answer", async () => {
    await subFile(B, { done: true });
    await subs.note("a1", start(B), 1000);
    await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: B, session_id: "sess-1" }, 2000);
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe(`Task ${B.slice(1, 4)}`);
    await rm(subDir("sess-1"), { recursive: true, force: true });
    clearSubagentSummaries();
    expect((await get("/api/agents/a1/subagents")).json().rows[0]).toMatchObject({ description: `Task ${B.slice(1, 4)}`, state: "done" });
    // A new start of the id drops the copy: the row follows the file (gone) again.
    await subs.note("a1", start(B), 3000);
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe("");
  });

  it("pages: the first has the open ones and 24 ended ones, later ones 24 more", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `d${String(i).padStart(7, "0")}`);
    for (const [i, id] of ids.entries()) {
      await subs.note("a1", start(id), 1000 + i);
      await subs.note("a1", { hook_event_name: "SubagentStop", agent_id: id, session_id: "sess-1" }, 2000 + i);
    }
    await subs.note("a1", start(A), 9000);
    const p0 = (await get("/api/agents/a1/subagents")).json();
    expect(p0.rows).toHaveLength(25);
    expect(p0).toMatchObject({ total: 31, from: 0 });
    const p1 = (await get("/api/agents/a1/subagents?from=24")).json();
    expect(p1.from).toBe(24);
    expect(p1.rows.map((r: any) => r.id)).toEqual([ids[5], ids[4], ids[3], ids[2], ids[1], ids[0]]);
  });

  it("refuses a bad from, an unknown agent, and a record with no session file", async () => {
    for (const bad of ["abc", "-1", "1.5", "99999999999"]) expect((await get(`/api/agents/a1/subagents?from=${bad}`)).statusCode).toBe(400);
    expect((await get("/api/agents/ghost/subagents")).statusCode).toBe(404);
    await store.save(rec({ id: "nofile", sessionId: "sess-none" }));
    expect((await get("/api/agents/nofile/subagents")).json()).toMatchObject({ ok: false, reason: "no-file" });
  });

  it("sits behind the session cookie, and a lead's list needs the paired user when hardened", async () => {
    const remote = "203.0.113.7";
    expect((await app.inject({ method: "GET", url: "/api/agents/a1/subagents", remoteAddress: remote })).statusCode).toBe(401);
    const cookie = app.signCookie(makeSessionValue(60_000));
    expect((await app.inject({ method: "GET", url: "/api/agents/a1/subagents", remoteAddress: remote, cookies: { session: cookie } })).statusCode).toBe(200);
    const gate = (level: "user" | "none"): ChiefGate =>
      ({ misconfigured: null, userAuth: "log", caller: async () => ({ level }) }) as unknown as ChiefGate;
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:1", CHIEF_AGENT_UID: "1001" })) vi.stubEnv(k, v);
    await store.save(rec({ id: "lead1", kind: "lead", area: "console" }));
    const anon = build(gate("none"));
    await anon.ready();
    const denied = await get("/api/agents/lead1/subagents", anon);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: "pair-required" });
    await anon.close();
  });
});

describe("GET /api/agents/:id/subagents: the mask of secrets", () => {
  afterEach(() => configureMask(null));

  it("masks the rows; with the mask off they are as before", async () => {
    const V = "fake-dune-value-0003";
    const secrets = join(await mkdtemp(join(tmpdir(), "subsroute-secrets-")), "secrets");
    await new SecretStore(secrets).add({ name: "DUNE_API_KEY", value: V, by: "device:Test phone" });
    await subFile(A);
    await writeFile(join(subDir("sess-1"), `agent-${A}.meta.json`), JSON.stringify({ agentType: "general-purpose", description: `Query ${V}` }));
    await subs.note("a1", start(A), 1000);
    expect((await get("/api/agents/a1/subagents")).json().rows[0].description).toBe(`Query ${V}`);
    configureMask(secrets);
    const res = await get("/api/agents/a1/subagents");
    expect(res.body).not.toContain(V);
    expect(res.json().rows[0]).toMatchObject({ id: A, description: "Query [secret DUNE_API_KEY]" });
  });
});
