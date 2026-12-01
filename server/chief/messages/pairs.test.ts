// server/chief/messages/pairs.test.ts — the 25 pairs of "who can write to whom" (spec, piece 2)
// through POST /api/messages, each case in basic protection (no strong hook) and in strong
// protection (registerStrongAccess with a hardened env, as access.test.ts builds it). The answer
// is the same in both modes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { registerCoordinatorGate } from "../../coordinator/gate.js";
import { MSG_REFUSED, registerStrongAccess } from "../access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, USER_HEADER } from "../auth.js";
import { makeGate } from "../gate.js";
import { MSG_ERR, registerMessagesApi } from "./api.js";
import { MessageStore } from "./store.js";

const HARD = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
const DEVICE = "d".repeat(43);

const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: `${id} title`, repo: "/ws/demo", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
// The master, two leads, the Coordinator, and workers: one the master started, one of each lead,
// one with no starter, and one that another worker started.
const RECORDS = new Map<string, AgentRecord>([
  rec("fleet-master", { kind: "fleet-master", repo: "" }),
  rec("lead-a", { kind: "lead", repo: "" }),
  rec("lead-b", { kind: "lead", repo: "" }),
  rec("coordinator", { kind: "coordinator", repo: "" }),
  rec("w-m", { spawnedBy: "fleet-master" }),
  rec("w-a", { spawnedBy: "lead-a" }),
  rec("w-b", { spawnedBy: "lead-b" }),
  rec("w-free"),
  rec("w-w", { spawnedBy: "w-free" }),
].map((r) => [r.id, r]));

const headersOf = (from: string): Record<string, string> =>
  from === "user" ? { [USER_HEADER]: DEVICE } : { [AGENT_HEADER]: from, [AGENT_TOKEN_HEADER]: `tok-${from}` };

// [row, sender, to, HTTP code, the 403/400 error or the stored receiver id]
type Row = [row: string, from: string, to: string, code: number, want?: string];
const R = MSG_REFUSED;
const ROWS: Row[] = [
  ["1", "user", "user", 403, R.self],
  ["2", "user", "master", 200, "fleet-master"],
  ["3", "user", "lead:a", 200, "lead-a"],
  ["4", "user", "coordinator", 200, "coordinator"],
  ["5", "user", "w-a", 200, "w-a"],
  ["5 lead", "user", "lead", 400, MSG_ERR.lead],
  ["6", "fleet-master", "user", 403, R.toUser],
  ["7", "fleet-master", "master", 403, R.self],
  ["7 id", "fleet-master", "fleet-master", 403, R.self],
  ["8", "fleet-master", "lead-a", 200, "lead-a"],
  ["9", "fleet-master", "coordinator", 200, "coordinator"],
  ["10", "fleet-master", "w-free", 200, "w-free"],
  // The starter check limits a lead and a worker, not the master.
  ["10 a lead's worker", "fleet-master", "w-a", 200, "w-a"],
  ["10 lead", "fleet-master", "lead", 400, MSG_ERR.lead],
  ["11", "lead-a", "user", 403, R.toUser],
  ["12", "lead-a", "master", 200, "fleet-master"],
  ["13", "lead-a", "lead:b", 200, "lead-b"],
  ["13 self", "lead-a", "lead:a", 403, R.self],
  ["13 lead", "lead-a", "lead", 400, MSG_ERR.lead],
  ["14", "lead-a", "coordinator", 403, R.leadToCoordinator],
  ["15", "lead-a", "w-a", 200, "w-a"],
  ["15 other lead's", "lead-a", "w-b", 403, R.leadNotOwnWorker],
  ["15 no starter", "lead-a", "w-free", 403, R.leadNotOwnWorker],
  ["15 master's", "lead-a", "w-m", 403, R.leadNotOwnWorker],
  ["16", "coordinator", "user", 403, R.toUser],
  ["17", "coordinator", "master", 200, "fleet-master"],
  ["18", "coordinator", "lead:a", 200, "lead-a"],
  ["19", "coordinator", "coordinator", 403, R.self],
  ["20", "coordinator", "w-a", 403, R.coordinatorToWorker],
  ["21", "w-a", "user", 403, R.toUser],
  ["22", "w-m", "master", 200, "fleet-master"],
  ["22 not its starter", "w-a", "master", 403, R.workerNotStarter],
  ["22 the master's worker to a lead", "w-m", "lead:a", 403, R.workerNotStarter],
  ["23", "w-a", "lead", 200, "lead-a"],
  ["23 id", "w-a", "lead-a", 200, "lead-a"],
  ["23 other lead", "w-a", "lead:b", 403, R.workerNotStarter],
  ["23 master's worker", "w-m", "lead", 400, MSG_ERR.lead],
  ["23 no starter", "w-free", "lead", 400, MSG_ERR.lead],
  ["24", "w-a", "coordinator", 403, R.workerNotStarter],
  ["25", "w-a", "w-b", 403, R.workerNotStarter],
  ["25 self", "w-a", "w-a", 403, R.self],
  ["25 to the worker it started", "w-free", "w-w", 403, R.workerNotStarter],
  ["25 to its starter worker", "w-w", "w-free", 403, R.workerNotStarter],
];

const dirs: string[] = [];
const apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The app as index.ts wires it: the Coordinator's gate whenever a chief core exists, then (strong
// protection only) the access hook, then the routes.
async function build(strong: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "chief-msg-pairs-"));
  dirs.push(dir);
  const agents = {
    load: async (id: string) => { const r = RECORDS.get(id); return r ? { ...r } : null; },
    list: async () => [...RECORDS.values()].map((r) => ({ ...r })),
  };
  const gate = makeGate({
    misconfigured: null, userAuth: "log", strong,
    deps: { devices: { verify: async (t: string) => (t === DEVICE ? { label: "phone", createdAt: 0, lastUsedAt: 0 } : null) }, agents },
  });
  const app = Fastify();
  apps.push(app);
  registerCoordinatorGate(app);
  if (strong) expect(registerStrongAccess(app, { gate, agents, queue: { get: async () => null }, pageRoute: "/*", env: HARD })).toBe(true);
  const store = new MessageStore(join(dir, "messages"));
  registerMessagesApi(app, {
    gate, store, agents, deliverer: { kick: () => {} },
    inboxFor: () => ({}), isLive: async () => true, areaKnown: async (a) => a === "a" || a === "b",
  });
  app.all("/*", async () => "page");
  await app.ready();
  return { app, store };
}

describe("who can write to whom: the 25 pairs", () => {
  it("each pair (and the spawnedBy cases) gets the same answer in basic and in strong protection", async () => {
    const want: string[] = [];
    const got: string[] = [];
    for (const strong of [false, true]) {
      const mode = strong ? "strong" : "basic";
      const { app, store } = await build(strong);
      for (const [row, from, to, code, w] of ROWS) {
        want.push(`${mode} #${row} ${from} → ${to}: ${code} ${code === 200 ? `stored ${from} → ${w}` : w}`);
        const res = await app.inject({ method: "POST", url: "/api/messages", headers: headersOf(from), payload: { to, text: `row ${row}` } });
        const body = res.json() as { id?: string; state?: string; error?: string };
        let what = body.error ?? "";
        if (res.statusCode === 200) {
          const [m] = await store.list({ limit: 1 });
          what = m?.id === body.id && body.state === "stored" && m.text === `row ${row}` ? `stored ${m.from} → ${m.to}` : `not stored: ${res.body}`;
        }
        got.push(`${mode} #${row} ${from} → ${to}: ${res.statusCode} ${what}`);
      }
    }
    expect(got).toEqual(want);
  });
});
