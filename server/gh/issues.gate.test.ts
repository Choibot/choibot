// The caller gate of the four issues routes (gh/issues.ts): the paired user for any agent, an agent
// (or lead) for itself only; never the master, another agent, a Recurring task (cron:<job>, no
// record) or a request with no identity. With no chief gate the route runs as for the user. A real
// gate over a real SessionStore; gh is a fake, and no request here reaches git or gh (the records
// have no repo).
import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_NO_REPO, ISSUES_CALLER_ONLY, LEAD_NO_REPO, registerGhIssuesApi, resetIssueLimits } from "./issues.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";

const USER_TOKEN = "u".repeat(43);
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const agent = (id: string, token = `tok-${id}`) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: token });
const user = { [USER_HEADER]: USER_TOKEN };

let app: FastifyInstance | undefined;
let root: string | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
  resetIssueLimits();
});

type Route = { name: string; method: "GET" | "POST"; path: (id: string) => string; payload?: object };
const ROUTES: Route[] = [
  { name: "list", method: "GET", path: (id) => `/api/agents/${id}/issues` },
  { name: "show", method: "GET", path: (id) => `/api/agents/${id}/issues/7` },
  { name: "comment", method: "POST", path: (id) => `/api/agents/${id}/issues/7/comments`, payload: { body: "x" } },
  { name: "new", method: "POST", path: (id) => `/api/agents/${id}/issues`, payload: { title: "T" } },
];

async function setup(o: { chief?: { misconfigured: string | null } } = {}) {
  root = await mkdtemp(join(tmpdir(), "issues-gate-"));
  const store = new SessionStore(join(root, "store"));
  for (const r of [rec("w1"), rec("w2"), rec("lead1", { kind: "lead" }), rec("fleet-master", { kind: "fleet-master" }), rec("coordinator", { kind: "coordinator" })]) await store.save(r);
  const ghCalls: string[][] = [];
  const chief = o.chief && makeGate({
    misconfigured: o.chief.misconfigured, userAuth: "log",
    deps: { devices: { verify: async (t: string) => (t === USER_TOKEN ? { label: "laptop", createdAt: 1, lastUsedAt: 1 } : null) }, agents: store },
  });
  app = Fastify();
  registerGhIssuesApi(app, {
    store, chief, gh: async (a) => { ghCalls.push(a); return ""; }, ghCwd: join(root, "gh-work"), workspaceDir: join(root, "ws"),
  });
  const call = async (route: Route, id: string, headers: Record<string, string> = {}) => {
    const r = await app!.inject({ method: route.method, url: route.path(id), headers, ...(route.payload ? { payload: route.payload } : {}) });
    return [r.statusCode, r.json()] as const;
  };
  return { call, ghCalls };
}

describe("the issues routes: who may call", () => {
  it("with the gate: the user and the agent itself pass; another agent, a lead for another, the master, a wrong token and a Recurring task are refused; no header must pair", async () => {
    const { call, ghCalls } = await setup({ chief: { misconfigured: null } });
    for (const route of ROUTES) {
      // Passed the gate: the records have no repo, so the repo rule refuses with no gh call.
      expect([route.name, ...(await call(route, "w1", user))]).toEqual([route.name, 400, { error: AGENT_NO_REPO }]);
      expect([route.name, ...(await call(route, "w1", agent("w1")))]).toEqual([route.name, 400, { error: AGENT_NO_REPO }]);
      expect([route.name, ...(await call(route, "lead1", agent("lead1")))]).toEqual([route.name, 400, { error: LEAD_NO_REPO }]);
      expect([route.name, ...(await call(route, "lead1", user))]).toEqual([route.name, 400, { error: LEAD_NO_REPO }]);
      for (const h of [agent("w2"), agent("lead1"), agent("fleet-master"), agent("coordinator"), agent("w1", "wrong"), agent("cron:j1", "x")]) {
        expect([route.name, h[AGENT_HEADER], ...(await call(route, "w1", h))]).toEqual([route.name, h[AGENT_HEADER], 403, { error: ISSUES_CALLER_ONLY }]);
      }
      expect([route.name, ...(await call(route, "w2", agent("lead1")))]).toEqual([route.name, 403, { error: ISSUES_CALLER_ONLY }]);
      // The fleet master and the Coordinator: refused also for their own id.
      for (const id of ["fleet-master", "coordinator"]) {
        expect([route.name, id, ...(await call(route, id, agent(id)))]).toEqual([route.name, id, 403, { error: ISSUES_CALLER_ONLY }]);
      }
      expect([route.name, ...(await call(route, "w1"))]).toEqual([route.name, 403, { error: "pair-required", userAuth: "log" }]);
    }
    expect(ghCalls).toEqual([]);
  });

  it("a misconfigured gate answers 503; with no gate (chief off) the route runs", async () => {
    const off = await setup({ chief: { misconfigured: "x" } });
    for (const route of ROUTES) expect([route.name, (await off.call(route, "w1", user))[0]]).toEqual([route.name, 503]);
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
    const none = await setup();
    for (const route of ROUTES) expect([route.name, ...(await none.call(route, "w1"))]).toEqual([route.name, 400, { error: AGENT_NO_REPO }]);
    expect(none.ghCalls).toEqual([]);
  });
});
