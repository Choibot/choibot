import Fastify, { type FastifyInstance } from "fastify";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { registerAuth } from "../auth.js";
import { registerTokensApi } from "./api.js";
import { CheckCounts } from "./checks.js";
import { projectDirName } from "./finder.js";
import { TokenRollup, type RollupDeps } from "./rollup.js";
import { answer, MARK, prompt } from "./testkit.js";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const WS = "/srv/ws";
const LEAD = "aaaaaaaa-0000-0000-0000-000000000001";
const WORKER = "bbbbbbbb-0000-0000-0000-000000000002";
const S_LEAD = "11111111-0000-0000-0000-000000000001";
const S_WORK = "22222222-0000-0000-0000-000000000002";

let dirs: string[] = [];
let apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of apps) await a.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = []; apps = [];
});

const rec = (o: Partial<AgentRecord> & { id: string }): AgentRecord =>
  ({ label: "x", repo: "", worktree: "", sessionId: null, hookToken: "t", status: "idle", createdAt: 0, ...o } as AgentRecord);

// Made-up records only: each text in them (prompts, answers, tool inputs, a folder name) holds MARK.
async function boot(o: { auth?: boolean; checksOn?: boolean } = {}) {
  const d = mkdtempSync(join(tmpdir(), "usage-api-"));
  dirs.push(d);
  const root = join(d, "projects");
  const at = (cwd: string, s: string) => join(root, projectDirName(cwd), `${s}.jsonl`);
  const write = (p: string, lines: string[]) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, lines.map((l) => `${l}\n`).join("")); };
  const leadCwd = "/srv/homes/leads/web/agent";
  const workCwd = `${WS}/app/${MARK}/agent-bbbbbbbb`;
  write(at(leadCwd, S_LEAD), [prompt(), answer({ id: "l1", i: 10, cw: 20, cr: 300, out: 5 }), prompt(), answer({ id: "l2", i: 5 })]);
  write(at(workCwd, S_WORK), [prompt(), answer({ id: "w1", i: 40, cr: 1000, out: 10, text: `the secret ${MARK}` }), answer({ id: "w1", i: 40, cr: 1000, out: 10 })]);
  const recs = [
    rec({ id: LEAD, kind: "lead", area: "web", cwd: leadCwd, sessionId: S_LEAD }),
    rec({ id: WORKER, spawnedBy: LEAD, cwd: workCwd, sessionId: S_WORK }),
  ];
  const deps: RollupDeps = {
    file: join(d, "usage", "rollup.json"), records: async () => recs,
    work: async () => [{ area: "web", items: [{ id: "i1", title: "Fix the page", agents: [WORKER] }] }],
    areas: async () => ["web"], sessionFile: async (r) => at(r.cwd ?? WS, r.sessionId ?? ""), isCodex: () => false,
    workspaceDir: WS, worktreeRoot: ".agent-worktrees", strong: false, roots: async () => [root], now: () => NOW,
  };
  const rollup = new TokenRollup(deps);
  let pokes = 0;
  const counts = new CheckCounts(join(d, "usage", "checks.json"), () => NOW);
  const app = Fastify();
  apps.push(app);
  if (o.auth) registerAuth(app);
  registerTokensApi(app, {
    rollup: { load: () => rollup.load(), poke: () => { pokes++; } },
    counts, checksOn: () => o.checksOn ?? false, now: () => NOW,
  });
  await app.ready();
  return { app, rollup, counts, pokes: () => pokes };
}

describe("GET /api/usage/tokens", () => {
  it("before the first pass: the first state; it asks for a pass", async () => {
    const t = await boot();
    const res = await t.app.inject({ method: "GET", url: "/api/usage/tokens" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: "first", days: 7, total: 0 });
    expect(t.pokes()).toBe(1);
  });

  it("gives the numbers of 7 and 30 days, and never a text of a record", async () => {
    const t = await boot({ checksOn: true });
    await t.rollup.pass();
    t.counts.add("wake");
    t.counts.add("back");
    const res = await t.app.inject({ method: "GET", url: "/api/usage/tokens?days=7" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(MARK);
    expect(res.body.toLowerCase()).not.toContain(MARK.toLowerCase());
    const r = res.json();
    expect(r).toMatchObject({ state: "ready", days: 7, nw: 90, read: 1300, total: 1390 });
    expect(r.areas).toMatchObject([{ kind: "area", area: "web", nw: 90, read: 1300, lead: { nw: 40, read: 300 }, workers: { nw: 50, read: 1000, n: 1 } }]);
    expect(r.items).toMatchObject([{ area: "web", title: "Fix the page", nw: 50, read: 1000, usd: { nw: 0.0004, read: 0.0002 } }]);
    expect(Object.keys(r.items[0]).sort()).toEqual(["area", "nw", "read", "title", "unpriced", "usd"]);
    expect(r.costItems).toEqual(r.items);
    expect(r.checks).toEqual({ wake: 1, back: 1, avg: 170, saved: 170 });
    expect(r.perDay).toHaveLength(7);

    const month = await t.app.inject({ method: "GET", url: "/api/usage/tokens?days=30" });
    expect(month.json().perDay).toHaveLength(30);
    expect(month.body).not.toContain(MARK);
  });

  it("refuses a period other than 7 or 30 days", async () => {
    const t = await boot();
    for (const q of ["?days=9", "?days=", "?days=7&days=30"]) {
      expect((await t.app.inject({ method: "GET", url: `/api/usage/tokens${q}` })).statusCode, q).toBe(400);
    }
  });

  it("sits behind the console's sign-in: no session from another machine → 401", async () => {
    const t = await boot({ auth: true });
    const res = await t.app.inject({ method: "GET", url: "/api/usage/tokens", remoteAddress: "203.0.113.5" });
    expect(res.statusCode).toBe(401);
    expect(res.body).not.toContain("state");
  });
});
