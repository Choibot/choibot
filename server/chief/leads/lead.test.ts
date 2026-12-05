// server/chief/leads/lead.test.ts — ensureLead, the boot repair and the leads'
// runtimes (spec §13, Task 3-7).
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { wantedHost, type RecoveryCtx } from "../../agents/recovery.js";
import { SessionStore, type AgentRecord } from "../../agents/store.js";
import { agentSessionName } from "../../agents/terminal.js";
import { EventHub } from "../../events.js";
import { EventQueue } from "../../master/events.js";
import { DeviceStore, USER_HEADER } from "../auth.js";
import { makeGate } from "../gate.js";
import { registerLeadsApi } from "./api.js";
import { AREA_RE, AreaStore, LEAD_LEFT_ERR, LEAD_REMOVED_ERR } from "./areas.js";
import { removeLead, restoreLead, type RemoveDeps } from "./remove.js";
import { ROLE_STRONG_ERR } from "./roles.js";
import { withAreaLock } from "./arealock.js";
import { MOVE_CHECK_MS, MOVE_WAIT_MS, bootLeads, endBootMoves, ensureLead, ensureLeadRuntimes, ensureLeadsAtBoot, leadId, leadMaking, LeadRuntimes, masterAccept, moveAtBoot } from "./lead.js";
import { addHost } from "../../agents/host.js";
import { WHY_TERMINAL, endHeadless, headless, initHeadless, setupHeadless } from "../../agents/headless/wiring.js";
import { LocalTransport } from "../../agents/headless/local.js";

const tmps: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  endBootMoves();
  while (tmps.length) await rm(tmps.pop()!, { recursive: true, force: true });
});
async function tmp(prefix: string) { const d = await mkdtemp(join(tmpdir(), prefix)); tmps.push(d); return d; }
const flush = () => new Promise<void>((r) => { setImmediate(r); });

const LEAD = "lead-app-shop";
const W = "9c8d7e6f-0000-0000-0000-000000000003";

// A REAL SessionStore and AreaStore; the terminals are sets: `live` = a tracked
// Term, `sessions` = a dtach socket. `log` records markStarting and spawns in order.
async function setup() {
  const chiefDir = await tmp("chief-lead-");
  const store = new SessionStore(await tmp("agents-"));
  const log: string[] = [];
  const live = new Set<string>();
  const sessions = new Set<string>();
  const writes: string[] = [];
  const terminals = {
    has: (id: string) => live.has(id),
    hasSession: async (id: string) => sessions.has(id),
    reattach: async (id: string) => (sessions.has(id) ? (live.add(id), {}) : null),
    write: (_id: string, d: string) => { writes.push(d); },
    inputReady: (id: string) => live.has(id),
  };
  const recoveryCtx = {
    port: 1, workspaceDir: "/ws", store,
    claudeHooksPathFor: (rec: AgentRecord) => join(rec.worktree, ".choibot-hooks.json"),
    writeClaudeHookSettings: async () => {},
    terminals: {
      ...terminals,
      spawn: (o: { id: string }) => { log.push(`spawn:${o.id}`); live.add(o.id); sessions.add(o.id); },
      kill: (id: string) => { log.push(`kill:${id}`); live.delete(id); sessions.delete(id); },
    },
  } as unknown as RecoveryCtx;
  const areas = new AreaStore(join(chiefDir, "areas.json"), { exists: async (id) => (await store.load(id)) !== null });
  const hub = new EventHub();
  const runtimes = new LeadRuntimes({
    hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false }, terminals, areas,
  });
  const d = {
    store, recoveryCtx, chiefDir, areas, terminals, env: {},
    markStarting: (id: string) => { log.push(`starting:${id}`); runtimes.markStarting(id); },
  };
  return { d, store, areas, chiefDir, log, live, sessions, writes, hub, runtimes, terminals };
}

describe("leadId", () => {
  it("stays inside the dtach helper's socket charset after agentSessionName, for every start area and a maximal area name", () => {
    const maximal = "z" + "9-".repeat(15) + "x";
    expect(maximal).toHaveLength(32);
    for (const area of ["app-shop", "indexer", "infra", maximal, "0"]) {
      expect(AREA_RE.test(area)).toBe(true);
      expect(leadId(area)).toBe(`lead-${area}`);
      expect(agentSessionName(leadId(area))).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });
});

describe("ensureLead", () => {
  it("creates the home, the git repo, charter.md, the record and the areas.json leadId, then resumes it", async () => {
    const { d, store, areas, chiefDir, log } = await setup();
    await areas.set("app-shop", { repos: ["app-shop", "ui-kit"] });
    expect(await ensureLead(d, "app-shop")).toBe(LEAD);
    const agentDir = join(chiefDir, "leads", "app-shop", "agent");
    const rec = await store.load(LEAD);
    expect(rec).toMatchObject({
      id: LEAD, label: "Lead · app-shop", kind: "lead", area: "app-shop", repo: "",
      worktree: agentDir, cwd: agentDir, branch: "", baseBranch: "", status: "idle",
    });
    // Never spawnedBy: the master would drop the lead's own lead-errored line.
    expect(rec!.spawnedBy).toBeUndefined();
    expect(rec!.hookToken).toBeTruthy();
    expect(existsSync(join(agentDir, ".git"))).toBe(true);
    expect(existsSync(join(chiefDir, "leads", "app-shop", "memory"))).toBe(true);
    const charter = await readFile(join(chiefDir, "leads", "app-shop", "charter.md"), "utf8");
    expect(charter.trim().split("\n")).toHaveLength(1);
    expect(charter).toContain("app-shop");
    expect(charter).toContain("ui-kit");
    expect((await areas.read())["app-shop"]).toEqual({ repos: ["app-shop", "ui-kit"], leadId: LEAD });
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
  });

  it("a role area: no charter.md is written, the entry keeps its role and gets the lead id", async () => {
    const { d, areas, chiefDir, log } = await setup();
    await areas.set("research", { repos: [], role: "research" });
    expect(await ensureLead(d, "research")).toBe("lead-research");
    expect(existsSync(join(chiefDir, "leads", "research", "charter.md"))).toBe(false);
    expect((await areas.read()).research).toEqual({ repos: [], leadId: "lead-research", role: "research" });
    expect(log).toEqual(["starting:lead-research", "spawn:lead-research"]);
  });

  it("keeps an existing charter.md", async () => {
    const { d, chiefDir } = await setup();
    await mkdir(join(chiefDir, "leads", "infra"), { recursive: true });
    await writeFile(join(chiefDir, "leads", "infra", "charter.md"), "Own the infra.\n");
    await ensureLead(d, "infra");
    expect(await readFile(join(chiefDir, "leads", "infra", "charter.md"), "utf8")).toBe("Own the infra.\n");
  });

  it("two concurrent calls for one area: one record, one spawn", async () => {
    const { d, store, log } = await setup();
    const [a, b] = await Promise.all([ensureLead(d, "app-shop"), ensureLead(d, "app-shop")]);
    expect([a, b]).toEqual([LEAD, LEAD]);
    expect((await store.list()).map((r) => r.id)).toEqual([LEAD]);
    expect(log.filter((l) => l.startsWith("spawn:"))).toHaveLength(1);
  });

  // The set-up card "Make your lead": a second press, or a second tab, while the first make runs.
  it("POST /api/leads twice at the same time, and once more later: one area, one record, one spawn", async () => {
    const { d, store, areas, chiefDir, log, runtimes } = await setup();
    const devices = new DeviceStore(join(chiefDir, "user-devices.json"));
    const headers = { [USER_HEADER]: await devices.add("laptop") };
    const app = Fastify();
    registerLeadsApi(app, {
      gate: makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents: store } }),
      areas, agents: store, leadsDir: join(chiefDir, "leads"), events: { addLead: vi.fn() }, runtimes,
      ensureLead: (area) => ensureLead(d, area),
    });
    const press = () => app.inject({ method: "POST", url: "/api/leads", headers, payload: { area: "shop", repos: ["shop"] } });
    const answers = [...(await Promise.all([press(), press()])), await press()];
    expect(answers.map((r) => [r.statusCode, r.json()])).toEqual(answers.map(() => [200, { id: "lead-shop" }]));
    expect((await store.list()).map((r) => r.id)).toEqual(["lead-shop"]);
    expect(await areas.read()).toEqual({ shop: { repos: ["shop"], leadId: "lead-shop" } });
    expect(log.filter((l) => l.startsWith("spawn:"))).toEqual(["spawn:lead-shop"]);
    runtimes.stopAll();
    await app.close();
  });

  it("two areas in parallel: two records, two spawns", async () => {
    const { d, store, areas, log } = await setup();
    await Promise.all([ensureLead(d, "app-shop"), ensureLead(d, "indexer")]);
    expect((await store.list()).map((r) => r.id).sort()).toEqual(["lead-app-shop", "lead-indexer"]);
    expect(log.filter((l) => l.startsWith("spawn:")).sort()).toEqual(["spawn:lead-app-shop", "spawn:lead-indexer"]);
    const a = await areas.read();
    expect([a["app-shop"]?.leadId, a.indexer?.leadId]).toEqual(["lead-app-shop", "lead-indexer"]);
  });

  it("a second call while the lead is live is a no-op: no spawn, no starting mark, same record", async () => {
    const { d, store, log } = await setup();
    await ensureLead(d, "app-shop");
    const first = await store.load(LEAD);
    log.length = 0;
    expect(await ensureLead(d, "app-shop")).toBe(LEAD);
    expect(log).toEqual([]);
    expect((await store.load(LEAD))!.hookToken).toBe(first!.hookToken);
  });

  it("a surviving dtach session is a reattach: no starting mark", async () => {
    const { d, log, sessions } = await setup();
    sessions.add(LEAD);
    await ensureLead(d, "app-shop");
    expect(log).toEqual([]);
  });

  it("a cold start marks that lead's inbox starting before the spawn; it reads busy until SessionStart", async () => {
    const { d, log, hub, runtimes } = await setup();
    const rt = runtimes.ensure(LEAD, { starting: false, recordExists: true });
    expect(rt.inbox.turn()).toBe("idle");
    await ensureLead(d, "app-shop");
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
    expect(rt.inbox.turn()).toBe("busy");
    hub.emitEvent({ type: "agent-hook", agentId: "lead-indexer", event: "SessionStart", source: "startup" });
    expect(rt.inbox.turn()).toBe("busy");
    hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "SessionStart", source: "startup" });
    expect(rt.inbox.turn()).toBe("idle");
    runtimes.stopAll();
  });

  it("refuses a bad area name and creates nothing", async () => {
    const { d, store, chiefDir } = await setup();
    for (const bad of ["", "App", "../x", "a b", "a".repeat(33)]) await expect(ensureLead(d, bad)).rejects.toThrow();
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(chiefDir, "leads"))).toBe(false);
  });
});

// The set-up card "Make your lead" reads this state on each read of the steps: a reload keeps
// "Making your lead…" while an ensure runs, and "Try again" shows only after one failed.
describe("leadMaking", () => {
  // Holds the lock of an area until release(); the state is read while the lock is held. The lock
  // is released in every case, so a failed read never holds the area for the next test.
  async function whileHeld(area: string, read: () => void): Promise<void> {
    let release!: () => void;
    let got!: () => void;
    const has = new Promise<void>((r) => { got = r; });
    const held = withAreaLock(area, () => new Promise<void>((r) => { release = r; got(); }));
    await has;
    try { read(); } finally { release(); await held; }
  }

  it("busy while an ensure of the area waits (another area is not busy), clear after a good run", async () => {
    const { d } = await setup();
    let run: Promise<string> | undefined;
    await whileHeld("app-shop", () => {
      run = ensureLead(d, "app-shop");
      expect(leadMaking("app-shop")).toEqual({ busy: true, failed: false });
      expect(leadMaking("other")).toEqual({ busy: false, failed: false });
    });
    await run;
    expect(leadMaking("app-shop")).toEqual({ busy: false, failed: false });
  });

  it("failed after a throw; a new ensure of the area clears it when it starts, and a good run keeps it clear", async () => {
    const { d } = await setup();
    const bad = { ...d, areas: { startError: async () => "removed" } as unknown as typeof d.areas };
    await expect(ensureLead(bad, "app-shop")).rejects.toThrow("removed");
    expect(leadMaking("app-shop")).toEqual({ busy: false, failed: true });
    let run: Promise<string> | undefined;
    await whileHeld("app-shop", () => {
      run = ensureLead(d, "app-shop");
      expect(leadMaking("app-shop")).toEqual({ busy: true, failed: false });
    });
    await run;
    expect(leadMaking("app-shop")).toEqual({ busy: false, failed: false });
  });

  it("per area (review F): a failure in one area does not mark another, and a run of another does not clear it", async () => {
    const { d } = await setup();
    let old: Promise<Error | null> | undefined;
    let next: Promise<string> | undefined;
    await whileHeld("bad", () => {
      // "bad" waits for the lock; its area reads as removed, so it throws once it runs.
      // Its end is caught at once: it fails while the test waits for the run of the other area.
      old = ensureLead({ ...d, areas: { startError: async () => "removed" } as unknown as typeof d.areas }, "bad").then(() => null, (e: Error) => e);
      next = ensureLead(d, "app-shop");
    });
    await next;
    expect((await old)?.message).toBe("removed");
    expect(leadMaking("app-shop")).toEqual({ busy: false, failed: false });
    expect(leadMaking("bad")).toEqual({ busy: false, failed: true });
    // A good run of another area leaves the failure of "bad" as it is.
    await ensureLead(d, "app-shop");
    expect(leadMaking("bad")).toEqual({ busy: false, failed: true });
  });
});

// Task 2c-7, as ensureFleetMaster: the lead's home in AGENT_HOME_ROOT (hardened only).
describe("a removed lead", () => {
  it("doEnsure refuses a removed area: no record, no home, no resume", async () => {
    const { d, store, areas, chiefDir, log } = await setup();
    await areas.set("app-shop", { repos: [] });
    await areas.markRemoved("app-shop", 5);
    await expect(ensureLead(d, "app-shop")).rejects.toThrow(LEAD_REMOVED_ERR);
    expect(await store.load(LEAD)).toBeNull();
    expect(existsSync(join(chiefDir, "leads", "app-shop"))).toBe(false);
    expect(log).toEqual([]);
  });

  it("doEnsure refuses an area whose home was left, with a text that offers no Bring back", async () => {
    const { d, areas, log } = await setup();
    await areas.set("app-shop", { repos: [] });
    await areas.markRemoved("app-shop", 5);
    await areas.markHomeLeft("app-shop", 6);
    const err = await ensureLead(d, "app-shop").then(() => null, (e: Error) => e);
    expect(err?.message).toBe(LEAD_LEFT_ERR);
    expect(err?.message).not.toContain("Bring it back");
    expect(log).toEqual([]);
  });

  it("doEnsure refuses a record with removedAt (a removal that stopped after its record patch)", async () => {
    const { d, store, areas, log } = await setup();
    await areas.set("app-shop", { repos: [] });
    await ensureLead(d, "app-shop");
    (d.recoveryCtx.terminals as unknown as { kill(id: string): void }).kill(LEAD);
    await store.patch(LEAD, { removedAt: 5, closedAt: 5, status: "done" });
    log.length = 0;
    await expect(ensureLead(d, "app-shop")).rejects.toThrow(LEAD_REMOVED_ERR);
    expect(log).toEqual([]);
  });

  it("boot skips a removed lead", async () => {
    const { d, areas, runtimes, log } = await setup();
    await ensureLead(d, "app-shop");
    runtimes.stopAll();
    await areas.markRemoved("app-shop", 5);
    log.length = 0;
    const ensure = vi.spyOn(runtimes, "ensure");
    expect(await bootLeads({ ...d, runtimes })).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
    expect(log).toEqual([]);
  });

  it("LeadRuntimes.stop stops and forgets the runtime", async () => {
    const { runtimes } = await setup();
    const rt = runtimes.ensure(LEAD, { starting: false, recordExists: true });
    const stop = vi.spyOn(rt, "stop");
    runtimes.stop(LEAD);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(runtimes.get(LEAD)).toBeUndefined();
    expect(() => runtimes.stop("lead-none")).not.toThrow();
  });
});

// The area lock (arealock.ts): a start, a removal and a restore of one area run one after the
// other. The gates hold one of them inside the lock; no timers.
describe("a start and a removal of one area", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const turns = async () => { for (let i = 0; i < 20; i++) await flush(); };
  const terms = (s: Setup) => s.d.recoveryCtx.terminals as unknown as {
    kill(id: string): void; reattach(id: string): Promise<unknown>;
  };
  // The removal's first read of the areas goes into the log: it shows when the removal began.
  const removeDeps = (s: Setup, o: Partial<RemoveDeps> = {}): RemoveDeps => ({
    areas: {
      read: () => s.areas.read(),
      removed: () => { s.log.push("removal"); return s.areas.removed(); },
      markRemoved: (a, at) => s.areas.markRemoved(a, at),
      clearRemoved: (a) => s.areas.clearRemoved(a),
    },
    store: s.store, queue: { list: async () => [] }, reminders: { mutateAll: async () => {} },
    runtimes: s.runtimes, terminals: { has: (id) => s.live.has(id), kill: (id) => terms(s).kill(id) },
    quiet: new Set(), emit: () => {}, events: { addLead: () => {} }, ensureLead: (area) => ensureLead(s.d, area), ...o,
  });
  // A lead with a record and no session: the next start spawns it.
  const deadLead = async (s: Setup) => {
    await s.areas.set("app-shop", { repos: [] });
    await ensureLead(s.d, "app-shop");
    terms(s).kill(LEAD);
    s.log.length = 0;
  };

  it("a removal that starts while a start waits inside the lock runs after it: the lead ends removed and not running", async () => {
    const s = await setup();
    await deadLead(s);
    const entered = deferred(), gate = deferred();
    const t = terms(s);
    const reattach = t.reattach.bind(t);
    t.reattach = async (id) => { entered.resolve(); await gate.promise; return reattach(id); };
    const start = ensureLead(s.d, "app-shop");
    await entered.promise;
    const removal = removeLead(removeDeps(s), "app-shop");
    await turns();
    expect(s.log).toEqual([`starting:${LEAD}`]);
    expect((await s.store.load(LEAD))?.removedAt).toBeUndefined();
    gate.resolve();
    expect(await start).toBe(LEAD);
    expect(await removal).toEqual({ ok: true, closed: [], left: [] });
    expect(s.log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`, "removal", `kill:${LEAD}`]);
    expect(s.live.has(LEAD)).toBe(false);
    expect((await s.store.load(LEAD))?.removedAt).toEqual(expect.any(Number));
    expect(await s.areas.isRemoved("app-shop")).toBe(true);
  });

  it("a start pressed while a removal waits inside the lock runs after it and is refused", async () => {
    const s = await setup();
    await deadLead(s);
    const entered = deferred(), gate = deferred();
    const removal = removeLead(removeDeps(s, {
      queue: { list: async () => { entered.resolve(); await gate.promise; return []; } },
    }), "app-shop");
    await entered.promise;
    const check = vi.spyOn(s.areas, "startError");
    const start = ensureLead(s.d, "app-shop");
    await turns();
    expect(check).not.toHaveBeenCalled();
    gate.resolve();
    expect((await removal).ok).toBe(true);
    await expect(start).rejects.toThrow(LEAD_REMOVED_ERR);
    expect(check).toHaveBeenCalledTimes(1);
    expect(s.log).toEqual(["removal", `kill:${LEAD}`]);
    expect(s.live.has(LEAD)).toBe(false);
  });

  it("a removal of one area does not hold the start of another area", async () => {
    const s = await setup();
    await deadLead(s);
    await s.areas.set("web", { repos: [] });
    const entered = deferred(), gate = deferred();
    const removal = removeLead(removeDeps(s, {
      queue: { list: async () => { entered.resolve(); await gate.promise; return []; } },
    }), "app-shop");
    await entered.promise;
    expect(await ensureLead(s.d, "web")).toBe("lead-web");
    expect(s.live.has("lead-web")).toBe(true);
    gate.resolve();
    expect((await removal).ok).toBe(true);
  });

  it("a restore with the real start completes and starts the lead (the start runs after the lock is released)", async () => {
    const s = await setup();
    await deadLead(s);
    const rd = removeDeps(s);
    expect((await removeLead(rd, "app-shop")).ok).toBe(true);
    s.log.length = 0;
    expect(await restoreLead(rd, "app-shop")).toEqual({ ok: true, id: LEAD });
    expect(s.log).toEqual(["removal", `starting:${LEAD}`, `spawn:${LEAD}`]);
    expect(s.live.has(LEAD)).toBe(true);
    const rec = await s.store.load(LEAD);
    expect(rec?.removedAt).toBeUndefined();
    expect(rec?.closedAt).toBeUndefined();
    expect(await s.areas.isRemoved("app-shop")).toBe(false);
  });
});

describe("ensureLead homes", () => {
  const HARDENED = {
    CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001",
  };
  const mode = async (p: string) => (await stat(p)).mode & 0o7777;

  it("hardened: the record in <root>/leads/<area>/agent, the legacy memory copied, charter.md console-side", async () => {
    const { d, store, chiefDir, log } = await setup();
    await mkdir(join(chiefDir, "leads", "app-shop", "memory"), { recursive: true });
    await writeFile(join(chiefDir, "leads", "app-shop", "memory", "MEMORY.md"), "- [x](x.md)\n");
    const root = await tmp("homes-");
    const old = process.umask(0o022);
    try {
      await ensureLead({ ...d, env: { ...HARDENED, AGENT_HOME_ROOT: root } }, "app-shop");
    } finally { process.umask(old); }
    const agentDir = join(root, "leads", "app-shop", "agent");
    expect(await store.load(LEAD)).toMatchObject({ cwd: agentDir, worktree: agentDir });
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
    expect(await readFile(join(root, "leads", "app-shop", "memory", "MEMORY.md"), "utf8")).toBe("- [x](x.md)\n");
    expect(await mode(join(root, "leads", "app-shop"))).toBe(0o2750);
    expect(await mode(agentDir)).toBe(0o3770);
    expect(await mode(join(root, "leads", "app-shop", "memory"))).toBe(0o2770);
    expect(existsSync(join(agentDir, ".git"))).toBe(true);
    expect(existsSync(join(chiefDir, "leads", "app-shop", "charter.md"))).toBe(true);
    expect(existsSync(join(chiefDir, "leads", "app-shop", "agent"))).toBe(false);
    expect(existsSync(join(root, "leads", "app-shop", "charter.md"))).toBe(false);
  });

  it("hardened with an AGENT_HOME_ROOT that does not exist: refused, nothing made", async () => {
    const { d, store, chiefDir, log } = await setup();
    const missing = join(await tmp("homes-"), "homes");
    await expect(ensureLead({ ...d, env: { ...HARDENED, AGENT_HOME_ROOT: missing } }, "app-shop")).rejects.toThrow("does not exist");
    expect(await readdir(chiefDir)).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(log).toEqual([]);
  });
});

describe("ensureLeadsAtBoot", () => {
  it("never creates a lead: no record, nothing made and nothing spawned", async () => {
    const { d, store, areas, chiefDir, log } = await setup();
    await areas.set("app-shop", { repos: ["app-shop"], leadId: LEAD });
    await areas.set("indexer", { repos: ["indexer"] });
    expect(await ensureLeadsAtBoot(d)).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(log).toEqual([]);
    expect(existsSync(join(chiefDir, "leads"))).toBe(false);
  });

  it("resumes a lead with a record whatever its status, and returns the ids it spawned; live → a no-op", async () => {
    const { d, store, log, live, sessions } = await setup();
    await ensureLead(d, "app-shop");
    await store.patch(LEAD, { status: "done" });
    live.clear();
    sessions.clear();
    log.length = 0;
    expect(await ensureLeadsAtBoot(d)).toEqual([LEAD]);
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
    expect((await store.load(LEAD))!.status).toBe("idle");
    log.length = 0;
    expect(await ensureLeadsAtBoot(d)).toEqual([]);
    expect(log).toEqual([]);
  });

  // Leads with a role: a role area that exists when the console moves to strong protection.
  it("strong protection: a lead with a role is not started, with one log line; the code lead starts", async () => {
    const { d, store, areas, chiefDir, log, live, sessions } = await setup();
    await areas.setRole("research", "research");
    await ensureLead(d, "research");
    await ensureLead(d, "app-shop");
    live.clear();
    sessions.clear();
    log.length = 0;
    const before = await store.load("lead-research");
    const root = await tmp("homes-");
    const hard = { ...d, env: { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001", AGENT_HOME_ROOT: root } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const old = process.umask(0o022);
    try {
      expect(await ensureLeadsAtBoot(hard)).toEqual([LEAD]);
    } finally { process.umask(old); }
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
    const lines = [...warn.mock.calls, ...info.mock.calls].map((c) => String(c[0])).filter((l) => l.includes("lead-research"));
    expect(lines).toEqual([`[chief] lead-research boot repair failed: ${ROLE_STRONG_ERR}`]);
    // Nothing of the role lead changed: its record, and no home in the strong root.
    expect(await store.load("lead-research")).toEqual(before);
    expect(existsSync(join(root, "leads", "research"))).toBe(false);
    expect(existsSync(join(chiefDir, "leads", "research", "charter.md"))).toBe(false);
    // A start by name (a reminder, an order) is refused the same way.
    await expect(ensureLead(hard, "research")).rejects.toThrow(ROLE_STRONG_ERR);
    expect(log).toEqual([`starting:${LEAD}`, `spawn:${LEAD}`]);
  });

  it("one lead's failure does not stop the others", async () => {
    const { d, chiefDir, log, live, sessions } = await setup();
    await ensureLead(d, "app-shop");
    await ensureLead(d, "indexer");
    live.clear();
    sessions.clear();
    log.length = 0;
    // app-shop's memory dir is now a file: its ensure throws.
    const memory = join(chiefDir, "leads", "app-shop", "memory");
    await rm(memory, { recursive: true });
    await writeFile(memory, "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await ensureLeadsAtBoot(d)).toEqual(["lead-indexer"]);
    expect(log).toEqual(["starting:lead-indexer", "spawn:lead-indexer"]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("lead-app-shop"))).toBe(true);
  });
});

describe("LeadRuntimes", () => {
  function counting() {
    const hub = new EventHub();
    let subs = 0;
    const subscribe = hub.subscribe.bind(hub);
    hub.subscribe = (fn) => { subs++; return subscribe(fn); };
    return { hub, subs: () => subs };
  }
  function runtimesOn(hub: EventHub, writes: string[] = [], quiet?: ConstructorParameters<typeof LeadRuntimes>[0]["quiet"]) {
    const terminals = {
      has: () => true, hasSession: async () => true, reattach: async () => ({}),
      write: (_id: string, d: string) => { writes.push(d); }, inputReady: () => true,
    };
    const areas = new AreaStore("/nonexistent/areas.json", { exists: async () => true });
    return new LeadRuntimes({
      hub, agents: { load: async () => null }, issues: { list: async () => [] }, acted: { recent: () => false }, terminals, areas,
      ...(quiet ? { quiet } : {}),
    });
  }

  it("with the quiet deps (an active core), a failure line skips the digest gap; without them it waits", async () => {
    for (const withQuiet of [true, false]) {
      const hub = new EventHub();
      const writes: string[] = [];
      const quiet = { userPresent: () => false, queue: { list: async () => [] }, workspaceDir: "/nonexistent", messages: { lastAt: async () => undefined } };
      const r = runtimesOn(hub, writes, withQuiet ? quiet : undefined);
      const rt = r.ensure(LEAD, { starting: false, recordExists: true });
      rt.events.addQueueLine("qaaaaaaaa", "pr", "app-shop");
      await rt.inbox.tick();
      hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });
      rt.events.add({ agentId: W, repo: "app-shop", kind: "errored" });
      await rt.inbox.tick();
      expect(writes.join("").includes("errored")).toBe(withQuiet);
      r.stopAll();
    }
  });

  // R3-D2: a role lead that runs when the console moves to strong protection is stopped, with one
  // line that says why; the code lead that runs stays.
  it("strong protection: a live lead with a role is stopped with one log line; a live code lead stays", async () => {
    const { d, areas, log, live } = await setup();
    await areas.setRole("research", "research");
    await ensureLead(d, "research");
    await ensureLead(d, "app-shop");
    expect(live.has("lead-research") && live.has(LEAD)).toBe(true);
    log.length = 0;
    const root = await tmp("homes-");
    const hard = { ...d, env: { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001", AGENT_HOME_ROOT: root } };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    const old = process.umask(0o022);
    try {
      expect(await ensureLeadsAtBoot(hard)).toEqual([]);
    } finally { process.umask(old); }
    expect(log).toEqual(["kill:lead-research"]);
    expect(live.has("lead-research")).toBe(false);
    expect(live.has(LEAD)).toBe(true);
    const lines = [...warn.mock.calls, ...info.mock.calls].map((c) => String(c[0])).filter((l) => l.includes("lead-research"));
    expect(lines).toEqual([
      `[chief] lead-research: its session is stopped: ${ROLE_STRONG_ERR}`,
      `[chief] lead-research boot repair failed: ${ROLE_STRONG_ERR}`,
    ]);
  });

  // Leads with a role (task 3a.3): the line of a worker with no repo names the lead's area.
  it("a lead's queue: the line of its worker with no repo names the area, a worker with a repo its repo", async () => {
    const root = await mkdtemp(join(tmpdir(), "chief-lead-label-"));
    try {
      const areas = new AreaStore(join(root, "areas.json"), { exists: async () => true });
      await areas.setRole("research", "research");
      await areas.set("research", { repos: [], leadId: "lead-research" });
      await areas.set("app-shop", { repos: ["app-shop"], leadId: LEAD });
      const R = "5e5e5e5e-0000-0000-0000-000000000009";
      const recs: Record<string, Partial<AgentRecord>> = {
        [R]: { id: R, repo: "", spawnedBy: "lead-research" },
        [W]: { id: W, repo: "/ws/app-shop", spawnedBy: LEAD },
      };
      const hub = new EventHub();
      const terminals = { has: () => true, hasSession: async () => true, reattach: async () => ({}), write: () => {}, inputReady: () => true };
      const r = new LeadRuntimes({
        hub, agents: { load: async (id: string) => (recs[id] as AgentRecord) ?? null }, issues: { list: async () => [] },
        acted: { recent: () => false }, terminals, areas,
      });
      const role = r.ensure("lead-research", { starting: false, recordExists: true });
      const code = r.ensure(LEAD, { starting: false, recordExists: true });
      await flush();
      hub.emitEvent({ type: "agent-status", agentId: R, status: "idle" });
      hub.emitEvent({ type: "agent-status", agentId: W, status: "idle" });
      // The queues read areas.json (disk I/O) before they add.
      await vi.waitFor(() => expect(role.events.digest()).toBe("[events] agent-5e5e5e5e research waiting"));
      await vi.waitFor(() => expect(code.events.digest()).toBe("[events] agent-9c8d7e6f app-shop waiting"));
      r.stopAll();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("ensure twice: one runtime and one set of hub subscriptions", async () => {
    const { hub, subs } = counting();
    const r = runtimesOn(hub);
    const a = r.ensure(LEAD, { starting: false, recordExists: true });
    await flush();
    const once = subs();
    expect(once).toBeGreaterThan(0);
    const b = r.ensure(LEAD, { starting: true, recordExists: true });
    await flush();
    expect(b).toBe(a);
    expect(subs()).toBe(once);
    // An existing runtime is not marked starting again (a live lead's inbox stays open).
    expect(a.inbox.turn()).toBe("idle");
    expect(r.get(LEAD)).toBe(a);
    r.stopAll();
  });

  it("starting → the inbox starts busy until its SessionStart", () => {
    const hub = new EventHub();
    const r = runtimesOn(hub);
    const rt = r.ensure(LEAD, { starting: true, recordExists: true });
    expect(rt.inbox.turn()).toBe("busy");
    hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "SessionStart", source: "resume" });
    expect(rt.inbox.turn()).toBe("idle");
    r.markStarting(LEAD);
    expect(rt.inbox.turn()).toBe("busy");
    r.markStarting("lead-unknown"); // no runtime: nothing
    r.stopAll();
  });

  it("refuses an id that is not a lead id", () => {
    const r = runtimesOn(new EventHub());
    for (const bad of ["fleet-master", "cron-master", W, "lead-", "lead-App"]) {
      expect(() => r.ensure(bad, { starting: false, recordExists: true })).toThrow();
    }
    expect(r.get("fleet-master")).toBeUndefined();
  });

  it("onWebInput reaches that lead's tracker and does nothing for a worker id", () => {
    const hub = new EventHub();
    const r = runtimesOn(hub);
    const rt = r.ensure(LEAD, { starting: false, recordExists: true });
    r.onWebInput(W, "x");
    expect(rt.inbox.blockedBy()).toBeNull();
    r.onWebInput(LEAD, "x");
    expect(rt.inbox.blockedBy()).toBe("draft");
    r.stopAll();
  });

  it("ready() is a synchronous boolean: seeded by recordExists, kept from the lead's status and hook events", () => {
    const hub = new EventHub();
    const r = runtimesOn(hub);
    const rt = r.ensure(LEAD, { starting: false, recordExists: false });
    expect(rt.ready()).toBe(false);
    hub.emitEvent({ type: "agent-hook", agentId: W, event: "SessionStart", source: "startup" });
    expect(rt.ready()).toBe(false);
    hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "SessionStart", source: "startup" });
    expect(rt.ready()).toBe(true);
    hub.emitEvent({ type: "agent-status", agentId: LEAD, status: "done" });
    expect(rt.ready()).toBe(false);
    hub.emitEvent({ type: "agent-status", agentId: LEAD, status: "idle" });
    expect(rt.ready()).toBe(true);
    const rt2 = r.ensure("lead-infra", { starting: false, recordExists: true });
    expect(rt2.ready()).toBe(true);
    r.stopAll();
  });

  it("the inbox types its digest into the lead's own PTY; not ready → no send", async () => {
    const hub = new EventHub();
    const writes: string[] = [];
    const r = runtimesOn(hub, writes);
    const off = r.ensure("lead-infra", { starting: false, recordExists: false });
    off.events.addLead("lead-report", "infra", "lead-infra");
    await off.inbox.tick();
    expect(writes).toEqual([]);
    const rt = r.ensure(LEAD, { starting: false, recordExists: true });
    rt.events.add({ agentId: W, repo: "app-shop", kind: "waiting" });
    await rt.inbox.tick();
    expect(writes.join("")).toContain("[events] agent-9c8d7e6f app-shop waiting");
    expect(rt.events.size()).toBe(0);
    r.stopAll();
  });

  it("stopAll ends every runtime's subscriptions", async () => {
    const { hub } = counting();
    const r = runtimesOn(hub);
    const rt = r.ensure(LEAD, { starting: true, recordExists: true });
    await flush();
    r.stopAll();
    hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "SessionStart", source: "startup" });
    expect(rt.inbox.turn()).toBe("busy");
    expect(r.get(LEAD)).toBeUndefined();
  });
});

describe("bootLeads", () => {
  // The console restarted: no runtime, no live Term; `sessions` says whether the dtach session survived.
  async function restarted(o: { status: AgentRecord["status"]; survived: boolean }) {
    const s = await setup();
    await ensureLead(s.d, "app-shop");
    await s.store.patch(LEAD, { status: o.status });
    s.runtimes.stopAll();
    s.live.clear();
    if (!o.survived) s.sessions.clear();
    s.log.length = 0;
    const ensure = s.runtimes.ensure.bind(s.runtimes);
    vi.spyOn(s.runtimes, "ensure").mockImplementation((id, x) => {
      s.log.push(`ensure:${id}:${JSON.stringify(x)}`);
      return ensure(id, x);
    });
    return s;
  }

  it("creates a dead lead's runtime with starting: true before it resumes it (status done), and returns its id", async () => {
    const { d, runtimes, log } = await restarted({ status: "done", survived: false });
    expect(await bootLeads({ ...d, runtimes })).toEqual([LEAD]);
    expect(log).toEqual([
      `ensure:${LEAD}:{"starting":true,"recordExists":true}`, `starting:${LEAD}`, `spawn:${LEAD}`,
    ]);
    expect(runtimes.get(LEAD)!.inbox.turn()).toBe("busy");
    runtimes.stopAll();
  });

  it("a running lead whose session survived starts busy too; a reattach is not returned", async () => {
    const { d, runtimes, log } = await restarted({ status: "running", survived: true });
    expect(await bootLeads({ ...d, runtimes })).toEqual([]);
    expect(log).toEqual([`ensure:${LEAD}:{"starting":true,"recordExists":true}`]);
    runtimes.stopAll();
  });

  it("an idle lead whose session survived: starting false, no spawn, not returned", async () => {
    const { d, runtimes, log } = await restarted({ status: "idle", survived: true });
    expect(await bootLeads({ ...d, runtimes })).toEqual([]);
    expect(log).toEqual([`ensure:${LEAD}:{"starting":false,"recordExists":true}`]);
    expect(runtimes.get(LEAD)!.inbox.turn()).toBe("idle");
    runtimes.stopAll();
  });

  it("ensureLeadRuntimes only makes the runtimes: no resume", async () => {
    const { d, runtimes, log } = await restarted({ status: "idle", survived: false });
    expect(await ensureLeadRuntimes({ ...d, runtimes })).toEqual([LEAD]);
    expect(log).toEqual([`ensure:${LEAD}:{"starting":true,"recordExists":true}`]);
    runtimes.stopAll();
  });

  // A lead with no terminal (AGENT_HEADLESS_LEADS): the host that owns it answers first.
  it("ensureLeadRuntimes asks hostOf first", async () => {
    const { d, runtimes, log } = await restarted({ status: "idle", survived: false });
    const off = addHost({
      owns: (id) => id === LEAD, has: () => true, hasSession: async () => true, reattach: async () => true,
      inputReady: () => true, kill: () => {}, send: async () => "sent",
    });
    try {
      expect(await ensureLeadRuntimes({ ...d, runtimes })).toEqual([LEAD]);
      expect(log).toEqual([`ensure:${LEAD}:{"starting":false,"recordExists":true}`]);
      // The ensure of a lead that its host holds: no starting mark, no terminal spawn.
      log.length = 0;
      await ensureLead(d, "app-shop");
      expect(log).toEqual([]);
    } finally { off(); runtimes.stopAll(); }
  });

  it("boot moves an idle lead whose host is not the wanted one; a running one stays", async () => {
    for (const status of ["idle", "running"] as const) {
      const s = await setup();
      await ensureLead(s.d, "app-shop"); // no wiring yet: it runs in a terminal
      await s.store.patch(LEAD, { status });
      s.log.length = 0;
      const dir = await tmp("lead-headless-");
      const host = { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "choibot-test-lb-" };
      initHeadless({
        agentEnv: (_id, extra) => ({ ...(extra ?? {}) }), onExit: () => {}, load: async () => null,
        postHook: async () => {}, tellUser: () => {}, log: () => {},
        host, chiefStateDir: join(dir, "chief-state"),
        accounts: { agent: new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix }) },
        workers: false, leads: true, chief: false,
      });
      const moves: string[] = [];
      Object.assign(s.d.recoveryCtx, {
        relaunchLead: async (id: string, when: (cur: AgentRecord, busy: boolean) => Promise<boolean>) => {
          const cur = (await s.store.load(id))!;
          moves.push(`${id}:${await when(cur, false)}`);
          return { outcome: "relaunched" };
        },
      });
      try {
        expect(await ensureLeadsAtBoot(s.d)).toEqual([]);
        expect(moves, status).toEqual(status === "idle" ? [`${LEAD}:true`] : []);
        // The boot move does not set the user's choice (terminal) either way.
        expect((await s.store.load(LEAD))!.terminal).toBeUndefined();
        expect(s.log).toEqual([]);
      } finally { endHeadless(); endBootMoves(); }
    }
  });

  // An agent on the wrong host that cannot move at boot (in a turn, or from a terminal with output
  // in the last 10 s) gets one loop of checks in the background: the boot does not wait for it.
  describe("boot move that waits", () => {
    // `leads`: the switch of the leads (on: the lead wants no terminal; off: its terminal).
    async function moving(o: { leads?: boolean; status?: "idle" | "running" } = {}) {
      const s = await setup();
      await ensureLead(s.d, "app-shop"); // no wiring yet: it runs in a terminal
      await s.store.patch(LEAD, { status: o.status ?? "idle" });
      const dir = await tmp("lead-quiet-");
      const host = { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "choibot-test-lq-" };
      initHeadless({
        agentEnv: (_id, extra) => ({ ...(extra ?? {}) }), onExit: () => {}, load: async () => null,
        postHook: async () => {}, tellUser: () => {}, log: () => {},
        host, chiefStateDir: join(dir, "chief-state"),
        accounts: { agent: new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix }) },
        workers: false, leads: o.leads ?? true, chief: false,
      });
      const c = { t: 1_000_000, outAt: 999_000 as number | undefined, checks: 0, moves: [] as string[], logs: [] as string[] };
      Object.assign(s.d.recoveryCtx.terminals, { lastOutputAt: () => c.outAt });
      Object.assign(s.d.recoveryCtx, {
        relaunchLead: async (id: string, when: (cur: AgentRecord, busy: boolean) => Promise<boolean>) => {
          const cur = (await s.store.load(id))!;
          c.moves.push(`${id}:${await when(cur, false)}`);
          return { outcome: "relaunched" };
        },
      });
      const opts = (sleep: (ms: number) => Promise<void>) => ({ now: () => c.t, sleep, log: (l: string) => { c.logs.push(l); } });
      return { s, c, opts };
    }

    it("from a terminal: no move now; a check each 5 s; the move once the screen is quiet", async () => {
      const { s, c, opts } = await moving();
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      // Output at each of the first 5 checks, then none.
      const sleep = async (ms: number) => { await gate; expect(ms).toBe(MOVE_CHECK_MS); c.checks++; c.t += ms; if (c.checks <= 5) c.outAt = c.t; };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        expect(c.moves).toEqual([]);
        open();
        await vi.waitFor(() => expect(c.moves).toEqual([`${LEAD}:true`]));
        // 5 checks with output, then 10 s with none.
        expect(c.checks).toBe(7);
        expect(c.logs).toEqual([]);
        expect((await s.store.load(LEAD))!.terminal).toBeUndefined();
      } finally { endHeadless(); }
    });

    it("a terminal agent in a turn at boot moves after it is idle and its screen is quiet", async () => {
      const { s, c, opts } = await moving({ status: "running" });
      // Idle at the 2nd check; output up to the 3rd.
      const sleep = async (ms: number) => {
        c.checks++; c.t += ms;
        if (c.checks <= 3) c.outAt = c.t;
        if (c.checks === 2) await s.store.patch(LEAD, { status: "idle" });
      };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        await vi.waitFor(() => expect(c.moves).toEqual([`${LEAD}:true`]));
        expect(c.checks).toBe(5);
        expect(c.logs).toEqual([]);
      } finally { endHeadless(); }
    });

    it("a lead with no terminal that is running at boot moves to its terminal after its record is idle", async () => {
      const { s, c, opts } = await moving({ leads: false, status: "running" });
      await s.store.patch(LEAD, { host: "headless" });
      const off = addHost({
        owns: (id) => id === LEAD, has: () => true, hasSession: async () => true, reattach: async () => true,
        inputReady: () => true, kill: () => {}, send: async () => "sent",
      });
      const sleep = async (ms: number) => { c.checks++; c.t += ms; if (c.checks === 3) await s.store.patch(LEAD, { status: "idle" }); };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        await vi.waitFor(() => expect(c.moves).toEqual([`${LEAD}:true`]));
        expect(c.checks).toBe(3);
        expect(c.logs).toEqual([]);
      } finally { off(); endHeadless(); }
    });

    // A failed stream check (wiring.ts) during the loop holds every new agent in a terminal: the
    // loop waits, and moves once a check passes again (it does not stop for good).
    it("a stream check that fails during the loop: no move while it is failed, the move after it passes again", async () => {
      const { s, c, opts } = await moving({ status: "running" });
      const failed = vi.spyOn(headless()!, "streamCheckFailed");
      const sleep = async (ms: number) => {
        c.checks++; c.t += ms; c.outAt = undefined;
        if (c.checks === 1) { failed.mockReturnValue(true); await s.store.patch(LEAD, { status: "idle" }); }
        if (c.checks === 3) failed.mockReturnValue(false);
      };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        await vi.waitFor(() => expect(c.moves).toEqual([`${LEAD}:true`]));
        expect(c.checks).toBe(3);
        expect(c.logs).toEqual([]);
      } finally { endHeadless(); }
    });

    it("a stream check that is failed when the program has ended (done): the loop stops", async () => {
      const { s, c, opts } = await moving({ status: "running" });
      const failed = vi.spyOn(headless()!, "streamCheckFailed");
      const sleep = async () => {
        c.checks++; c.t += 3_600_000; c.outAt = undefined;
        if (c.checks === 1) { failed.mockReturnValue(true); await s.store.patch(LEAD, { status: "done" }); }
      };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        await new Promise((r) => setTimeout(r, 50));
        expect(c.checks).toBe(1);
        expect(c.moves).toEqual([]);
        expect(c.logs).toEqual([]);
      } finally { endHeadless(); }
    });

    it("one loop per id: a second boot move while a loop runs starts no other", async () => {
      const { s, c, opts } = await moving({ status: "running" });
      let open!: () => void;
      const gate = new Promise<void>((r) => { open = r; });
      let sleeps = 0;
      const sleep = async (ms: number) => { sleeps++; await gate; c.checks++; c.t += ms; c.outAt = undefined; await s.store.patch(LEAD, { status: "idle" }); };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        expect(sleeps).toBe(1);
        await moveAtBoot(s.d, LEAD, opts(sleep));
        expect(sleeps).toBe(1);
        open();
        await vi.waitFor(() => expect(c.moves).toEqual([`${LEAD}:true`]));
        expect(sleeps).toBe(1);
      } finally { endHeadless(); }
    });

    it("never quiet: no move, one line after 24 h", async () => {
      const { s, c, opts } = await moving();
      // Each check waits MOVE_CHECK_MS; the clock of the test jumps one hour per check, so the
      // 24 h end comes after 24 checks (not 17280 reads of the record).
      const HOUR = 3_600_000;
      const waits = new Set<number>();
      const sleep = async (ms: number) => { waits.add(ms); c.checks++; c.t += HOUR; c.outAt = c.t; };
      try {
        await moveAtBoot(s.d, LEAD, opts(sleep));
        await vi.waitFor(() => expect(c.logs).toHaveLength(1));
        expect(c.logs[0]).toBe(`[chief] ${LEAD}: not moved to no terminal in 24 h after the boot; it moves at its next start`);
        expect(c.checks).toBe(MOVE_WAIT_MS / HOUR);
        expect([...waits]).toEqual([MOVE_CHECK_MS]);
        expect(c.moves).toEqual([]);
      } finally { endHeadless(); }
    });
  });

  // A boot that holds new starts (headless/wiring.ts hold): basic protection with no user scope
  // ("noScope"), or a Claude below the floor of the stream path ("oldClaude"). The hold is for new
  // starts only. A lead that lives with no terminal is not stopped for it.
  it.each([
    { hold: "noScope", probe: { ok: false, why: "no bus" }, version: "2.1.332", why: WHY_TERMINAL.noScope },
    { hold: "oldClaude", probe: { ok: true }, version: "2.1.331", why: WHY_TERMINAL.oldClaude },
  ] as const)("boot that holds new starts ($hold): an idle lead that lives with no terminal stays; no stop, no move", async (h) => {
    const s = await setup();
    await ensureLead(s.d, "app-shop");
    await s.store.patch(LEAD, { status: "idle", host: "headless" });
    s.log.length = 0;
    const dir = await tmp("lead-noscope-");
    const host = { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "choibot-test-ln-" };
    const r = await setupHeadless({
      env: { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_DIR: join(dir, "hl") },
      deps: {
        agentEnv: (_id, extra) => ({ ...(extra ?? {}) }), onExit: () => {}, load: async () => null,
        postHook: async () => {}, tellUser: () => {}, log: () => {}, host, chiefStateDir: join(dir, "chief-state"),
      },
      scopeProbe: async () => h.probe,
      claudeVersion: async () => h.version,
    });
    // The lead's live scope: the host that holds it.
    const killed: string[] = [];
    const off = addHost({
      owns: (id) => id === LEAD, has: () => true, hasSession: async () => true, reattach: async () => true,
      inputReady: () => true, kill: (id) => { killed.push(id); }, send: async () => "sent",
    });
    const moves: string[] = [];
    Object.assign(s.d.recoveryCtx, {
      relaunchLead: async (id: string) => { moves.push(id); return { outcome: "relaunched" }; },
    });
    try {
      expect(r.wiring?.hold).toBe(h.hold);
      const rec = (await s.store.load(LEAD))!;
      expect(r.wiring!.whyTerminal(rec)).toBe(h.why);
      expect(wantedHost(rec)).toBe("terminal");
      expect(await ensureLeadsAtBoot(s.d)).toEqual([]);
      expect(moves).toEqual([]);
      expect(killed).toEqual([]);
      expect((await s.store.load(LEAD))!.host).toBe("headless");
      expect(s.log).toEqual([]);
    } finally { off(); endHeadless(); }
  });
});

describe("the master and lead event queues (end to end)", () => {
  it("a lead worker's idle event reaches the lead digest only; a master worker's reaches the master only", async () => {
    const { d, store, areas, hub, runtimes } = await setup();
    await areas.set("app-shop", { repos: ["app-shop"] });
    await ensureLead(d, "app-shop");
    const A = "1a2b3c4d-0000-0000-0000-000000000001";
    const rec = (id: string, spawnedBy: string): AgentRecord => ({
      id, label: id, repo: "/ws/app-shop", worktree: "/ws/wt", branch: "b", baseBranch: "main",
      sessionId: null, hookToken: "t", status: "running", createdAt: 1, spawnedBy,
    });
    await store.save(rec(W, LEAD));
    await store.save(rec(A, "fleet-master"));
    const rt = runtimes.ensure(LEAD, { starting: false, recordExists: true });
    const master = new EventQueue({
      hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false },
      accept: masterAccept(areas), leads: { get: (id) => runtimes.get(id)?.events },
    });
    const stopMaster = await master.start();
    await flush();
    // Both queues load records and read areas.json (disk I/O) before they add.
    const settle = () => new Promise((r) => setTimeout(r, 50));
    hub.emitEvent({ type: "agent-status", agentId: W, status: "idle" });
    await vi.waitFor(() => expect(rt.events.digest()).toBe("[events] agent-9c8d7e6f app-shop waiting"));
    await settle();
    expect(master.digest()).toBeNull();
    rt.events.clear();
    hub.emitEvent({ type: "agent-status", agentId: A, status: "idle" });
    await vi.waitFor(() => expect(master.digest()).toBe("[events] agent-1a2b3c4d app-shop waiting"));
    await settle();
    expect(rt.events.digest()).toBeNull();
    master.clear();
    // A queue item of the lead's worker: the master line and the lead copy.
    await master.addQueue("qaaaaaaa1", "choice", "app-shop", W);
    expect(master.digest()).toBe("[events] queue qaaaaaaa1 choice app-shop");
    expect(rt.events.digest()).toBe("[events] queue qaaaaaaa1 choice app-shop");
    // The lead record gone while areas.json still names it: the master takes its workers again.
    await store.delete(LEAD);
    master.clear();
    rt.events.clear();
    hub.emitEvent({ type: "agent-status", agentId: W, status: "error" });
    await vi.waitFor(() => expect(master.digest()).toBe("[events] agent-9c8d7e6f app-shop errored"));
    await settle();
    expect(rt.events.digest()).toBeNull();
    stopMaster();
    runtimes.stopAll();
  });

  it("masterAccept: an unreadable areas.json routes to the master, with one log line", async () => {
    const root = await tmp("chief-areas-");
    await mkdir(join(root, "areas.json")); // EISDIR on read
    const lines: string[] = [];
    const accept = masterAccept(new AreaStore(join(root, "areas.json"), { exists: async () => true }), (s) => lines.push(s));
    const worker = { id: W, spawnedBy: LEAD } as AgentRecord;
    expect(await accept(worker)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(await accept({ id: "x" } as AgentRecord)).toBe(true);
    expect(lines).toHaveLength(1);
  });
});

