import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { QueueStore } from "../queue/store.js";
import { addItem, type AddDeps } from "../queue/add.js";
import { ruleAutoEligible } from "../queue/eligibility.js";
import { foldRules, type Rule, type RuleEvent, type RuleScope } from "../brain/store.js";
import { chiefPaths } from "../paths.js";
import { AREA_KIND_ERR, AreaStore, LEFT_NAME_ERR, REMOVED_NAME_ERR, areaOfOrRepo, workerAreaOrNone, workerRoleFor } from "./areas.js";

let root: string;
let file: string;
let live: Set<string>;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chief-areas-"));
  file = join(root, "areas.json");
  live = new Set();
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const mk = () => new AreaStore(file, { exists: async (id) => live.has(id) });

describe("AreaStore", () => {
  it("areaOf maps a listed repo to its area, else itself", async () => {
    const s = mk();
    await s.set("app-shop", { repos: ["app-shop", "demo"] });
    expect(await s.areaOf("demo")).toBe("app-shop");
    expect(await s.areaOf("other")).toBe("other");
  });
  it("a missing or torn file reads as {} and areaOf returns the repo", async () => {
    const s = mk();
    expect(await s.read()).toEqual({});
    writeFileSync(file, '{"app-shop": {"repos": ["a"');
    expect(await s.read()).toEqual({});
    expect(await s.areaOf("x")).toBe("x");
    expect(await s.leadFor("app-shop")).toBeUndefined();
  });
  it("two concurrent sets keep both areas", async () => {
    const s = mk();
    await Promise.all([s.set("a", { repos: ["r1"] }), s.set("b", { repos: ["r2"], leadId: "lead-b" })]);
    expect(Object.keys(await s.read()).sort()).toEqual(["a", "b"]);
    expect(await s.leadFor("b")).toBe("lead-b");
  });
  it("a bad area name rejects", async () => {
    const s = mk();
    for (const bad of ["", "A", "-x", "a b", "a".repeat(33), "../x"]) {
      await expect(s.set(bad, { repos: [] })).rejects.toThrow();
    }
    expect(await s.read()).toEqual({});
  });
  it("isLiveLead needs a listed lead id and an existing record", async () => {
    const s = mk();
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    expect(await s.isLiveLead("lead-app-shop")).toBe(false);
    live.add("lead-app-shop");
    expect(await s.isLiveLead("lead-app-shop")).toBe(true);
    expect(await s.isLiveLead("lead-other")).toBe(false);
    live.delete("lead-app-shop");
    expect(await s.isLiveLead("lead-app-shop")).toBe(false);
  });
});

describe("AreaStore avatar pick", () => {
  it("setAvatar saves a pick for an area that exists; set and setRepos keep it; 0 removes it", async () => {
    const s = mk();
    expect(await s.setAvatar("app-shop", 4)).toBe(false);
    expect(await s.read()).toEqual({});
    await s.set("app-shop", { repos: ["app-shop"] });
    expect(await s.setAvatar("app-shop", 4)).toBe(true);
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await s.setRepos("app-shop", ["app-shop", "demo"]);
    expect(await s.read()).toEqual({ "app-shop": { repos: ["app-shop", "demo"], leadId: "lead-app-shop", avatar: 4 } });
    expect(await s.setAvatar("app-shop", 0)).toBe(true);
    expect(await s.read()).toEqual({ "app-shop": { repos: ["app-shop", "demo"], leadId: "lead-app-shop" } });
    expect(await s.setAvatar("../x", 1)).toBe(false);
  });
  it("a bad pick in the file reads as none", async () => {
    writeFileSync(file, JSON.stringify({ a: { repos: [], avatar: 99 }, b: { repos: [], avatar: "3" }, c: { repos: [], avatar: 2 } }));
    expect(await mk().read()).toEqual({ a: { repos: [] }, b: { repos: [] }, c: { repos: [], avatar: 2 } });
  });
});

describe("AreaStore.read validation (Task 3-7)", () => {
  it("drops an entry with a bad area name, a repos that is not a string array, or a bad leadId", async () => {
    writeFileSync(file, JSON.stringify({
      "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" },
      indexer: { repos: ["indexer"] },
      "Bad Name": { repos: ["x"] },
      "../up": { repos: ["y"] },
      norepos: { leadId: "lead-norepos" },
      mixed: { repos: ["ok", 3] },
      numlead: { repos: ["n"], leadId: 7 },
      other: { repos: ["o"], leadId: "fleet-master" },
      nulled: null,
    }));
    const s = mk();
    expect(await s.read()).toEqual({
      "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" },
      indexer: { repos: ["indexer"] },
    });
    // A dropped entry maps nothing: its repo is its own area.
    expect(await s.areaOf("x")).toBe("x");
    live.add("fleet-master");
    expect(await s.isLiveLead("fleet-master")).toBe(false);
  });
});

describe("areaOfOrRepo", () => {
  it("maps through areas.json; an unreadable file gives the repo and one log line", async () => {
    const lines: string[] = [];
    await mk().set("app-shop", { repos: ["demo"] });
    expect(await areaOfOrRepo(mk(), (l) => lines.push(l))("demo")).toBe("app-shop");
    expect(lines).toEqual([]);
    rmSync(file);
    mkdirSync(file); // EISDIR on read
    expect(await areaOfOrRepo(mk(), (l) => lines.push(l))("demo")).toBe("demo");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("demo");
  });
});

describe("addItem area", () => {
  const rec = (o: Partial<AgentRecord> = {}): AgentRecord => ({
    id: "a1", label: "x", repo: "/ws/demo", worktree: "/ws/wt", branch: "agent/x", baseBranch: "main",
    sessionId: null, hookToken: "t", status: "running", createdAt: 1, ...o,
  });
  async function run(r: AgentRecord) {
    const areas = mk();
    await areas.set("app-shop", { repos: ["app-shop", "demo"] });
    const store = new QueueStore(join(root, "queue"), { log: () => {} });
    const d: AddDeps = {
      store, agents: { load: async () => r }, workspaceDir: "/ws", agentRoots: [root],
      listRepos: async () => [], prStatus: async () => { throw new Error("no"); }, isAncestor: async () => false,
      areaOf: (repo) => areas.areaOf(repo),
    };
    const { id } = await addItem(d, r.id, { kind: "question", title: "t", body: "b" }, { agentId: r.id, kind: r.kind === "lead" ? "lead" : "worker" });
    return (await store.get(id))!;
  }
  it("a worker item in repo demo gets area app-shop", async () => {
    expect((await run(rec())).area).toBe("app-shop");
  });
  it("a lead's own item gets rec.area", async () => {
    const it = await run(rec({ id: "lead-app-shop", kind: "lead", area: "app-shop", repo: "" }));
    expect(it.area).toBe("app-shop");
  });
});

describe("AreaStore role (leads with a role)", () => {
  it("set writes the role and read keeps it; roleOf gives the role", async () => {
    const s = mk();
    await s.set("research", { repos: [], role: "research" });
    expect(await s.read()).toEqual({ research: { repos: [], role: "research" } });
    expect((await s.roleOf("research"))?.id).toBe("research");
    expect(await s.roleOf("nope")).toBeNull();
  });
  it("an area with no role reads as today: no role key", async () => {
    const s = mk();
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    expect(await s.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
    expect(await s.roleOf("app-shop")).toBeNull();
  });
  it("set refuses a role with repos and writes nothing", async () => {
    const s = mk();
    await expect(s.set("research", { repos: ["x"], role: "research" })).rejects.toThrow("a role area has no repos");
    expect(await s.read()).toEqual({});
  });
  it("set keeps the area's role when it gives none, and so refuses repos for a role area", async () => {
    const s = mk();
    await s.set("research", { repos: [], role: "research" });
    await s.set("research", { repos: [], leadId: "lead-research" });
    expect(await s.read()).toEqual({ research: { repos: [], leadId: "lead-research", role: "research" } });
    await expect(s.set("research", { repos: ["app-shop"] })).rejects.toThrow("a role area has no repos");
    expect(await s.read()).toEqual({ research: { repos: [], leadId: "lead-research", role: "research" } });
  });
  it("setRepos on a role area rejects and writes nothing", async () => {
    const s = mk();
    await s.set("research", { repos: [], role: "research", leadId: "lead-research" });
    for (const repos of [["app-shop"], []]) {
      await expect(s.setRepos("research", repos)).rejects.toThrow("a role area has no repos");
    }
    expect(await s.read()).toEqual({ research: { repos: [], leadId: "lead-research", role: "research" } });
  });
  it("setRepos on an area with no role works as today and keeps the avatar and the lead id", async () => {
    const s = mk();
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await s.setAvatar("app-shop", 3);
    await s.setRepos("app-shop", ["app-shop", "demo"]);
    expect(await s.read()).toEqual({ "app-shop": { repos: ["app-shop", "demo"], leadId: "lead-app-shop", avatar: 3 } });
  });
  it("setAvatar keeps the role", async () => {
    const s = mk();
    await s.set("research", { repos: [], role: "research" });
    expect(await s.setAvatar("research", 2)).toBe(true);
    expect(await s.read()).toEqual({ research: { repos: [], role: "research", avatar: 2 } });
  });
  it("a file this code did not write: a bad role is dropped, the entry and its repos stay, read never throws", async () => {
    writeFileSync(file, JSON.stringify({
      unknown: { repos: [], role: "astrology" },
      notstring: { repos: [], role: 7 },
      objrole: { repos: [], role: { id: "research" } },
      proto: { repos: [], role: "constructor" },
      mixed: { repos: ["app-shop"], role: "research", leadId: "lead-mixed" },
      ok: { repos: [], role: "research" },
    }));
    const s = mk();
    expect(await s.read()).toEqual({
      unknown: { repos: [] },
      notstring: { repos: [] },
      objrole: { repos: [] },
      proto: { repos: [] },
      mixed: { repos: ["app-shop"], leadId: "lead-mixed" },
      ok: { repos: [], role: "research" },
    });
    // The mixed entry is a code area again: its repo maps to it, and it has no role.
    expect(await s.areaOf("app-shop")).toBe("mixed");
    expect(await s.roleOf("mixed")).toBeNull();
    expect(await s.roleOf("unknown")).toBeNull();
  });
  it("areaOf with a role area (no repos) is unchanged for every repo", async () => {
    const s = mk();
    await s.set("research", { repos: [], role: "research" });
    await s.set("app-shop", { repos: ["app-shop"] });
    expect(await s.areaOf("app-shop")).toBe("app-shop");
    expect(await s.areaOf("research")).toBe("research");
    expect(await s.areaOf("")).toBe("");
    expect(await s.areaOf("other")).toBe("other");
  });
});

describe("AreaStore role: an area never changes kind", () => {
  it("set refuses a role for an area that exists with no role, and writes nothing", async () => {
    const s = mk();
    await s.set("app-shop", { repos: [], leadId: "lead-app-shop" });
    await expect(s.set("app-shop", { repos: [], role: "research" })).rejects.toThrow(AREA_KIND_ERR);
    expect(await s.read()).toEqual({ "app-shop": { repos: [], leadId: "lead-app-shop" } });
  });
});

describe("AreaStore setRole (the start of a lead with a role)", () => {
  it("makes a role area with no repos, and keeps its lead id and avatar pick", async () => {
    const s = mk();
    await s.setRole("research", "research");
    expect(await s.read()).toEqual({ research: { repos: [], role: "research" } });
    await s.set("research", { repos: [], leadId: "lead-research" });
    await s.setAvatar("research", 3);
    await s.setRole("research", "research");
    expect(await s.read()).toEqual({ research: { repos: [], leadId: "lead-research", avatar: 3, role: "research" } });
  });
  it("refuses an area that exists with no role, and writes nothing", async () => {
    const s = mk();
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await expect(s.setRole("app-shop", "research")).rejects.toThrow(AREA_KIND_ERR);
    expect(await s.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
  });
  it("refuses a bad name and an unknown role", async () => {
    const s = mk();
    await expect(s.setRole("../x", "research")).rejects.toThrow();
    await expect(s.setRole("x", "astrology" as never)).rejects.toThrow();
    expect(await s.read()).toEqual({});
  });
});

// A worker with no repo that the lead of an area started (leads with a role, task 3a.3): its
// tickets and its lines carry the area, not "workspace".
describe("AreaStore.workerArea", () => {
  const worker = (o: Partial<AgentRecord> = {}): AgentRecord => ({
    id: "agent-w1", label: "x", repo: "", worktree: "/ws/lead-work/research", branch: "", baseBranch: "",
    sessionId: null, hookToken: "t", status: "running", createdAt: 1, spawnedBy: "lead-research", ...o,
  });
  async function areas() {
    const s = mk();
    await s.setRole("research", "research");
    await s.set("research", { repos: [], leadId: "lead-research" });
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await s.set("old", { repos: [] });
    live.add("lead-research");
    live.add("lead-app-shop");
    return s;
  }
  it("a worker with no repo of a live lead: the lead's area and its role", async () => {
    const s = await areas();
    expect(await s.workerArea(worker(), { live: true })).toEqual({ area: "research", role: expect.objectContaining({ id: "research" }) });
    expect(await s.workerArea(worker({ spawnedBy: "lead-app-shop" }), { live: true })).toEqual({ area: "app-shop", role: null });
  });
  it("a lead that is gone: null with live, the area without", async () => {
    const s = await areas();
    live.delete("lead-research");
    expect(await s.workerArea(worker(), { live: true })).toBeNull();
    expect((await s.workerArea(worker(), { live: false }))?.area).toBe("research");
  });
  it("null for a worker with a repo, of the user or the fleet master, of an area with no lead, and for a lead or a persistent agent", async () => {
    const s = await areas();
    for (const r of [
      worker({ repo: "/ws/app-shop", spawnedBy: "lead-app-shop" }),
      worker({ spawnedBy: undefined }),
      worker({ spawnedBy: "fleet-master" }),
      worker({ spawnedBy: "lead-old" }),
      worker({ spawnedBy: "lead-nope" }),
      worker({ kind: "lead", area: "research" }),
      worker({ kind: "fleet-master" }),
      worker({ kind: "coordinator" }),
    ]) for (const o of [{ live: true }, { live: false }]) expect(await s.workerArea(r, o), JSON.stringify([r, o])).toBeNull();
  });
  it("the item of such a worker gets the area as its area (the label); its repo stays workspace; other no-repo items keep workspace", async () => {
    const s = await areas();
    const store = new QueueStore(join(root, "queue"), { log: () => {} });
    const add = async (r: AgentRecord, extra: Partial<AddDeps> = {}) => {
      const d: AddDeps = {
        store, agents: { load: async () => r }, workspaceDir: "/ws", agentRoots: [root],
        listRepos: async () => [], prStatus: async () => { throw new Error("no"); }, isAncestor: async () => false,
        areaOf: (repo) => s.areaOf(repo), workerArea: workerAreaOrNone(s), ...extra,
      };
      const { id } = await addItem(d, r.id, { kind: "question", title: "t", body: "b" }, { agentId: r.id, kind: "worker" });
      return (await store.get(id))!;
    };
    expect(await add(worker())).toMatchObject({ area: "research", repo: "workspace" });
    expect(await add(worker({ spawnedBy: undefined }))).toMatchObject({ area: "workspace", repo: "workspace" });
    expect(await add(worker({ spawnedBy: "fleet-master" }))).toMatchObject({ area: "workspace", repo: "workspace" });
    expect(await add(worker({ repo: "/ws/app-shop", spawnedBy: "lead-app-shop" }))).toMatchObject({ area: "app-shop", repo: "app-shop" });
    // With no such dep (the flag off): today's answer.
    expect(await add(worker(), { workerArea: undefined })).toMatchObject({ area: "workspace", repo: "workspace" });
    live.delete("lead-research");
    expect(await add(worker())).toMatchObject({ area: "workspace", repo: "workspace" });
  });
});

// R3-D7: a rule scoped to a repo matches on the item's repo (eligibility.ts). A role area with the
// name of a workspace repo never gives its workers' items that repo: the item's repo stays workspace.
describe("a role area with the name of a repo", () => {
  it("the worker's item has the area, the repo workspace, and a rule of the repo does not decide it", async () => {
    const s = mk();
    await s.setRole("research", "research");
    await s.set("research", { repos: [], leadId: "lead-research" });
    live.add("lead-research");
    const store = new QueueStore(join(root, "queue"), { log: () => {} });
    const r: AgentRecord = {
      id: "agent-w1", label: "x", repo: "", worktree: "/ws/lead-work/research", branch: "", baseBranch: "",
      sessionId: null, hookToken: "t", status: "running", createdAt: 1, spawnedBy: "lead-research",
    };
    const d: AddDeps = {
      store, agents: { load: async () => r }, workspaceDir: "/ws", agentRoots: [root],
      listRepos: async () => [{ name: "research", slug: "o/research", path: "/ws/research" }, { name: "app-shop", slug: "o/app-shop", path: "/ws/app-shop" }], prStatus: async () => { throw new Error("no"); }, isAncestor: async () => false,
      areaOf: (repo) => s.areaOf(repo), workerArea: workerAreaOrNone(s),
    };
    const { id } = await addItem(d, r.id, { kind: "question", title: "t", body: "b" }, { agentId: r.id, kind: "worker" });
    const item = (await store.get(id))!;
    expect(item).toMatchObject({ area: "research", repo: "workspace" });
    const of = (scope: RuleScope): Rule => foldRules([
      { ev: "add", id: "r_aaaaa", at: 1, text: "t", scope, kind: "decision", source: { origin: "panel" }, state: "active", confidence: 0.95 },
      { ev: "confirm", id: "r_aaaaa", at: 2, by: "user", via: "telegram", confidence: 0.95 },
    ]).get("r_aaaaa")!;
    expect(ruleAutoEligible(of({ area: "*", repo: "research" }), item, "hardened")).toEqual({ ok: false, reason: "rule r_aaaaa scope does not match" });
    expect(ruleAutoEligible(of({ area: "research" }), item, "hardened")).toEqual({ ok: true });
  });
});

describe("workerAreaOrNone", () => {
  it("an unreadable areas.json gives null and one log line, so it never blocks an add", async () => {
    const lines: string[] = [];
    rmSync(file, { force: true });
    mkdirSync(file); // EISDIR on read
    const rec = { id: "agent-w1", repo: "", spawnedBy: "lead-research" } as AgentRecord;
    expect(await workerAreaOrNone(mk(), (l) => lines.push(l))(rec)).toBeNull();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("agent-w1");
  });
});

// The role of a worker's lead at each launch (agents/spawn.ts, recovery.ts).
describe("workerRoleFor", () => {
  let data: string;
  const ON = () => ({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_DATA_DIR: data });
  const W = { id: "agent-w1", repo: "", spawnedBy: "lead-research" };
  beforeEach(async () => {
    data = mkdtempSync(join(tmpdir(), "chief-worker-role-"));
    const s = new AreaStore(chiefPaths(data).areas, { exists: async () => false });
    await s.setRole("research", "research");
    await s.set("research", { repos: [], leadId: "lead-research" });
    await s.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
  });
  afterEach(() => { rmSync(data, { recursive: true, force: true }); });

  it("the role of the worker's lead, also when the lead is gone", async () => {
    expect((await workerRoleFor(W, ON()))?.id).toBe("research");
  });
  it("null: the chief off, a repo, no spawnedBy, a code lead, an unknown lead", async () => {
    expect(await workerRoleFor(W, { ...ON(), CHIEF_ENABLED: undefined })).toBeNull();
    expect(await workerRoleFor({ ...W, repo: "/ws/app" }, ON())).toBeNull();
    expect(await workerRoleFor({ ...W, spawnedBy: undefined }, ON())).toBeNull();
    expect(await workerRoleFor({ ...W, spawnedBy: "lead-app-shop" }, ON())).toBeNull();
    expect(await workerRoleFor({ ...W, spawnedBy: "lead-other" }, ON())).toBeNull();
    expect(await workerRoleFor({ ...W, spawnedBy: "fleet-master" }, ON())).toBeNull();
  });
  it("an areas.json that cannot be read throws (the launch fails closed)", async () => {
    rmSync(chiefPaths(data).areas);
    mkdirSync(chiefPaths(data).areas); // EISDIR on read
    await expect(workerRoleFor(W, ON())).rejects.toThrow();
  });
});

describe("removed areas", () => {
  const seed = async (s: AreaStore) => {
    await s.set("app", { repos: ["r1", "r2"], leadId: "lead-app" });
    await s.setAvatar("app", 2);
  };
  it("read hides a removed area and removed() lists it", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"], leadId: "lead-app" });
    expect(await s.markRemoved("app", 1000)).toBe(true);
    expect(await s.read()).toEqual({});
    expect(await s.isRemoved("app")).toBe(true);
    expect(await s.removed()).toEqual([{ area: "app", repos: ["r1"], leadId: "lead-app", removedAt: 1000 }]);
  });
  it("removed() is sorted by time, oldest first", async () => {
    const s = mk();
    await s.set("a", { repos: [] });
    await s.set("b", { repos: [] });
    await s.markRemoved("a", 5);
    await s.markRemoved("b", 2);
    expect((await s.removed()).map((r) => r.area)).toEqual(["b", "a"]);
  });
  it("markRemoved keeps the first time", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    await s.markRemoved("app", 1000);
    await s.markRemoved("app", 5000);
    expect((await s.removed())[0].removedAt).toBe(1000);
  });
  it("markRemoved of a missing area is false", async () => {
    const s = mk();
    expect(await s.markRemoved("app", 1)).toBe(false);
    expect(await s.isRemoved("app")).toBe(false);
  });
  it("a write of another area keeps the removed entry", async () => {
    const s = mk();
    await seed(s);
    await s.markRemoved("app", 1000);
    const before = await s.removed();
    await s.set("web", { repos: ["r"] });
    await s.setRepos("web", ["r", "q"]);
    await s.setRole("ops", "research");
    await s.setAvatar("web", 3);
    expect(await s.removed()).toEqual(before);
    expect(before[0]).toMatchObject({ area: "app", repos: ["r1", "r2"], leadId: "lead-app", avatar: 2, removedAt: 1000 });
  });
  it("writes of a removed area are refused", async () => {
    const s = mk();
    await seed(s);
    await s.markRemoved("app", 1000);
    await expect(s.set("app", { repos: ["x"] })).rejects.toThrow(REMOVED_NAME_ERR);
    await expect(s.setRepos("app", ["x"])).rejects.toThrow(REMOVED_NAME_ERR);
    await expect(s.setRole("app", "research")).rejects.toThrow(REMOVED_NAME_ERR);
    expect(await s.setAvatar("app", 1)).toBe(false);
    expect((await s.removed())[0]).toMatchObject({ repos: ["r1", "r2"], avatar: 2 });
  });
  it("clearRemoved brings the entry back with repos, avatar and role, and drops the failure mark", async () => {
    const s = mk();
    await s.setRole("ops", "research");
    await s.setAvatar("ops", 4);
    await s.markRemoved("ops", 1000);
    await s.markDeleteFailed("ops", 2000, "boom");
    expect(await s.clearRemoved("ops")).toBe(true);
    expect((await s.read()).ops).toEqual({ repos: [], avatar: 4, role: "research" });
    expect(await s.removed()).toEqual([]);
    expect(await s.clearRemoved("nope")).toBe(false);
  });
  it("clearRemoved of a live entry is false and changes nothing", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"], leadId: "lead-app" });
    const before = readFileSync(file, "utf8");
    expect(await s.clearRemoved("app")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
  it("markDeleteFailed of an entry with no removal mark is false and changes nothing", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    const before = readFileSync(file, "utf8");
    expect(await s.markDeleteFailed("app", 2000, "boom")).toBe(false);
    expect(await s.markDeleteFailed("nope", 2000, "boom")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
    await s.markRemoved("app", 1000);
    expect(await s.markDeleteFailed("app", 2000, "boom")).toBe(true);
  });
  it("markDeleteFailed and deleteEntry", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    await s.markRemoved("app", 1000);
    await s.markDeleteFailed("app", 2000, "boom");
    expect((await s.removed())[0].deleteFailedAt).toBe(2000);
    await s.deleteEntry("app");
    expect(await s.removed()).toEqual([]);
    expect(await s.read()).toEqual({});
  });
  it("markHomeLeft sets the mark and drops the failure marks", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"], leadId: "lead-app" });
    await s.set("web", { repos: ["w"] });
    expect(await s.markHomeLeft("app", 1)).toBe(false);
    expect(await s.markHomeLeft("nope", 1)).toBe(false);
    await s.markRemoved("app", 1000);
    await s.markDeleteFailed("app", 2000, "boom");
    expect(await s.markHomeLeft("app", 3000)).toBe(true);
    expect(await s.markHomeLeft("app", 4000)).toBe(true);
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown>>;
    expect(raw.app).toEqual({ repos: ["r1"], leadId: "lead-app", removedAt: 1000, homeLeftAt: 3000 });
    expect(await s.markHomeLeft("web", 5)).toBe(false);
  });
  it("clearRemoved does not bring back an entry with homeLeftAt", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    await s.markRemoved("app", 1000);
    await s.markHomeLeft("app", 3000);
    expect(await s.clearRemoved("app")).toBe(false);
    expect(await s.removed()).toEqual([{ area: "app", repos: ["r1"], removedAt: 1000, homeLeftAt: 3000 }]);
  });
  it("a name with homeLeftAt is refused with LEFT_NAME_ERR", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    await s.set("web", { repos: ["w1"] });
    await s.markRemoved("app", 1000);
    await s.markRemoved("web", 1000);
    await s.markHomeLeft("app", 3000);
    await expect(s.set("app", { repos: ["x"] })).rejects.toThrow(LEFT_NAME_ERR);
    await expect(s.setRepos("app", ["x"])).rejects.toThrow(LEFT_NAME_ERR);
    await expect(s.setRole("app", "research")).rejects.toThrow(LEFT_NAME_ERR);
    await expect(s.set("web", { repos: ["x"] })).rejects.toThrow(REMOVED_NAME_ERR);
  });
  it("removed() lists homeLeftAt; read() hides the entry", async () => {
    const s = mk();
    await s.set("app", { repos: ["r1"] });
    await s.markRemoved("app", 1000);
    await s.markHomeLeft("app", 3000);
    expect((await s.removed())[0]).toMatchObject({ area: "app", removedAt: 1000, homeLeftAt: 3000 });
    expect(await s.read()).toEqual({});
    // A bad time is dropped.
    writeFileSync(file, JSON.stringify({ app: { repos: [], removedAt: 1, homeLeftAt: "x" } }));
    expect((await s.removed())[0]).not.toHaveProperty("homeLeftAt");
  });
  it("read() of a file written by an older version is unchanged", async () => {
    writeFileSync(file, JSON.stringify({ app: { repos: ["r1"], leadId: "lead-app", avatar: 2 } }));
    const s = mk();
    expect(await s.read()).toEqual({ app: { repos: ["r1"], leadId: "lead-app", avatar: 2 } });
    expect(await s.removed()).toEqual([]);
  });
});
