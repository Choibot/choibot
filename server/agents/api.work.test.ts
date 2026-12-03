// server/agents/api.work.test.ts — POST /api/agents with `item`: only a lead names an item of its own
// list, and the new worker joins that item.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_HEADER, AGENT_TOKEN_HEADER } from "../chief/auth.js";
import { AreaStore } from "../chief/leads/areas.js";
import { makeGate } from "../chief/gate.js";
import { addItem } from "../chief/work/ops.js";
import { WorkStore } from "../chief/work/store.js";
import { checkItemOfLead, linkOnCreate } from "../chief/work/watch.js";
import type { WorkFile } from "../chief/work/types.js";
import { EventHub } from "../events.js";
import { registerAgentApi } from "./api.js";
import { SessionStore, type AgentRecord } from "./store.js";

const run = promisify(execFile);
const rec = (over: Partial<AgentRecord> & { id: string }): AgentRecord => ({
  label: over.id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${over.id}`, status: "idle", createdAt: 1, ...over,
});
const agent = (id: string) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });
const terminals = () => {
  const ids = new Set<string>();
  return { spawn(o: { id: string }) { ids.add(o.id); }, kill(id: string) { ids.delete(id); }, has: (id: string) => ids.has(id), write() {}, resize() {}, attach() { return null; } };
};

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups) await c(); cleanups = []; });

async function setup(withWork = true) {
  const root = await mkdtemp(join(tmpdir(), "spawn-item-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const workspaceDir = join(root, "ws");
  const repo = join(workspaceDir, "app-shop");
  await run("git", ["init", "-q", "-b", "main", repo]);
  await run("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"]);
  const store = new SessionStore(join(root, "store"));
  await store.save(rec({ id: "lead-app-shop", kind: "lead", area: "app-shop" }));
  await store.save(rec({ id: "w1" }));
  const areas = new AreaStore(join(root, "areas.json"), { exists: async () => true });
  await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
  const work = new WorkStore({ leadsDir: join(root, "leads") });
  await work.update("app-shop", (f) => (addItem(f, { title: "Feature", origin: "lead", now: 1 }) as { file: WorkFile }).file);
  const app = Fastify();
  cleanups.push(() => app.close());
  registerAgentApi(app, {
    terminals: terminals() as never, store, hub: new EventHub(), workspaceDir, worktreeRoot: join(root, "wt"),
    chief: makeGate({ misconfigured: null, userAuth: "log", deps: { devices: { verify: async () => null }, agents: store } }), areas,
    ...(withWork ? { work: { check: (c: string, i: string) => checkItemOfLead({ store: work, agents: store }, c, i), link: (l: string, i: string, r: string) => linkOnCreate({ store: work, agents: store }, l, i, r) } } : {}),
  });
  const spawn = (headers: Record<string, string>, payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/agents", headers, payload: { prompt: "go on", repo, ...payload } });
  return { spawn, work, store, app };
}

describe("POST /api/agents with item", () => {
  it("a lead's worker joins the item", async () => {
    const { spawn, work } = await setup();
    const res = await spawn(agent("lead-app-shop"), { item: "w1" });
    expect(res.statusCode).toBe(202);
    expect((await work.read("app-shop")).items[0]!.links.agents).toEqual([res.json().id]);
  });
  it("a worker may not name an item: 400, nothing spawned", async () => {
    const { spawn, store } = await setup();
    const before = (await store.list()).length;
    const res = await spawn(agent("w1"), { item: "w1" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "item is for leads only" });
    expect((await store.list()).length).toBe(before);
  });
  it("an unknown item: 400, nothing spawned", async () => {
    const { spawn, store } = await setup();
    const before = (await store.list()).length;
    const res = await spawn(agent("lead-app-shop"), { item: "w3" });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "no open item w3 in your list" });
    expect((await store.list()).length).toBe(before);
  });
  it("a spawn with no item is as before", async () => {
    const { spawn, work } = await setup();
    expect((await spawn(agent("lead-app-shop"), {})).statusCode).toBe(202);
    expect((await work.read("app-shop")).items[0]!.links.agents).toEqual([]);
  });
  it("a body that is not an object gives the same status with and without the dep", async () => {
    for (const body of ["5", '"x"']) {
      const a = await setup(true), b = await setup(false);
      const send = (t: typeof a) => t.app.inject({ method: "POST", url: "/api/agents", headers: { ...agent("lead-app-shop"), "content-type": "application/json" }, payload: body });
      const [ra, rb] = [await send(a), await send(b)];
      expect(ra.statusCode).toBe(rb.statusCode);
      expect(ra.statusCode).toBeLessThan(500);
    }
  });
  it("without the work dep an item is ignored", async () => {
    const { spawn } = await setup(false);
    expect((await spawn(agent("lead-app-shop"), { item: "w1" })).statusCode).toBe(202);
  });
});
