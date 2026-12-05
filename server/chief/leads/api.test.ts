// server/chief/leads/api.test.ts — the /api/leads routes (spec §13): real gate,
// AreaStore and report files in a temp dir; ensureLead, runtimes and the digest
// queue are fakes.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { registerStrongAccess } from "../access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { makeGate } from "../gate.js";
import { AreaStore, LEFT_NAME_ERR, REMOVED_KEEP_MS, REMOVED_NAME_ERR } from "./areas.js";
import { registerLeadsApi } from "./api.js";
import type { RemoveDeps } from "./remove.js";
import { ABOUT_MAX } from "./charter.js";
import { roleById } from "./roles.js";

const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app-shop", worktree: `/ws/wt-${id}`, cwd: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  "lead-app-shop": rec("lead-app-shop", { kind: "lead", area: "app-shop", sessionId: "sess-1", cwd: "/home/lead", status: "running" }),
  w1: rec("w1"),
  "fleet-master": rec("fleet-master", { kind: "fleet-master" }),
  coordinator: rec("coordinator", { kind: "coordinator" }),
};
// The records as they are at the start of each test (a removal changes them).
const BASE = structuredClone(RECORDS);
const hdr = (id: string) => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });

let dir: string;
let app: FastifyInstance;
let areas: AreaStore;
let user: Record<string, string>;
let addLead: ReturnType<typeof vi.fn>;
let ensureRt: ReturnType<typeof vi.fn>;
let ensureLead: ReturnType<typeof vi.fn>;
let changed: ReturnType<typeof vi.fn>;
const report = () => join(dir, "leads", "app-shop", "report.md");

let waiting = new Set<string>();
// What the leads row says of a move to no terminal (index.ts: agents/recovery noTerminalOffer); null: no item.
let offer: ((rec: AgentRecord) => { why?: string } | null) | undefined;
// The switch of the leads (index.ts: agents/recovery noTerminalLeadsOn); undefined: no such dep.
let leadsOn: (() => boolean) | undefined;
// Seams of the removal: a step at the stop of the lead's runtime, and ids whose patch fails.
let onStop: (() => void) | null = null;
const failPatch = new Set<string>();
// HARD: an env that turns strong access on (access.ts registerStrongAccess).
const HARD = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
async function build(misconfigured: string | null = null, o: { strong?: boolean; access?: boolean } = {}) {
  dir = mkdtempSync(join(tmpdir(), "chief-leads-api-"));
  const devices = new DeviceStore(join(dir, "user-devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  areas = new AreaStore(join(dir, "areas.json"), { exists: async () => true });
  // One record map for the gate and the routes: a removal that changes a token shows in the gate.
  const agents = { load: async (id: string) => (Object.hasOwn(RECORDS, id) ? structuredClone(RECORDS[id]) : null) };
  addLead = vi.fn();
  ensureRt = vi.fn();
  ensureLead = vi.fn(async (a: string) => `lead-${a}`);
  changed = vi.fn();
  const removal: RemoveDeps = {
    areas,
    store: {
      load: agents.load,
      list: async () => Object.values(RECORDS).map((r) => structuredClone(r)),
      patch: async (id, fields) => {
        if (failPatch.has(id)) throw new Error("disk full");
        if (Object.hasOwn(RECORDS, id)) RECORDS[id] = JSON.parse(JSON.stringify({ ...RECORDS[id], ...fields })) as AgentRecord;
      },
    },
    queue: { list: async () => [] },
    reminders: { mutateAll: async (fn) => { fn([]); } },
    runtimes: { stop: vi.fn(() => { onStop?.(); }), ensure: ensureRt },
    terminals: { has: () => false, kill: vi.fn() },
    quiet: new Set(), emit: vi.fn(), events: { addLead }, ensureLead,
  };
  const gate = makeGate({ misconfigured, userAuth: "log", strong: o.strong, deps: { devices, agents } });
  app = Fastify();
  if (o.access) expect(registerStrongAccess(app, { gate, agents, queue: { get: async () => null }, pageRoute: "/*", env: HARD })).toBe(true);
  registerLeadsApi(app, {
    gate, areas, agents, leadsDir: join(dir, "leads"), events: { addLead },
    runtimes: { ensure: ensureRt }, ensureLead, changed,
    waits: (id) => waiting.has(id),
    ...(offer ? { noTerminal: offer } : {}),
    ...(leadsOn ? { leadsOn } : {}),
    removal,
  });
}
beforeEach(async () => { await build(); });
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
  for (const k of Object.keys(RECORDS)) delete RECORDS[k];
  Object.assign(RECORDS, structuredClone(BASE));
  onStop = null;
  failPatch.clear();
});

const post = (url: string, headers: Record<string, string>, payload?: unknown) =>
  app.inject({ method: "POST", url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });

describe("POST /api/leads/report", () => {
  it("from the lead writes report.md and adds one lead-report digest line", async () => {
    const r = await post("/api/leads/report", hdr("lead-app-shop"), { text: "done: X" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
    expect(readFileSync(report(), "utf8")).toBe("done: X");
    expect(addLead).toHaveBeenCalledTimes(1);
    expect(addLead).toHaveBeenCalledWith("lead-report", "app-shop", "lead-app-shop");
  });
  // The master's quiet policy (master/quiet.ts): a pure status report is written but is no event.
  it("needs none: report.md written, no digest line", async () => {
    const r = await post("/api/leads/report", hdr("lead-app-shop"), { text: "status: all green", needs: "none" });
    expect(r.statusCode).toBe(200);
    expect(readFileSync(report(), "utf8")).toBe("status: all green");
    expect(addLead).not.toHaveBeenCalled();
  });
  it("needs decision or problem: one digest line each", async () => {
    expect((await post("/api/leads/report", hdr("lead-app-shop"), { text: "pick A or B", needs: "decision" })).statusCode).toBe(200);
    expect((await post("/api/leads/report", hdr("lead-app-shop"), { text: "CI is red", needs: "problem" })).statusCode).toBe(200);
    expect(addLead).toHaveBeenCalledTimes(2);
    expect(addLead).toHaveBeenLastCalledWith("lead-report", "app-shop", "lead-app-shop");
  });
  it("an unknown needs value is 400: nothing written, no digest line", async () => {
    const r = await post("/api/leads/report", hdr("lead-app-shop"), { text: "x", needs: "maybe" });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "needs must be one of none, decision, problem" });
    expect(existsSync(report())).toBe(false);
    expect(addLead).not.toHaveBeenCalled();
  });
  it("from a worker is 403 and writes nothing", async () => {
    const r = await post("/api/leads/report", hdr("w1"), { text: "x" });
    expect(r.statusCode).toBe(403);
    expect(addLead).not.toHaveBeenCalled();
  });
  it("from the user is 403", async () => {
    expect((await post("/api/leads/report", user, { text: "x" })).statusCode).toBe(403);
  });
  it("answers 400 for empty and 1501-char text and leaves report.md unchanged", async () => {
    await post("/api/leads/report", hdr("lead-app-shop"), { text: "first" });
    for (const text of ["", "x".repeat(1501)]) {
      expect((await post("/api/leads/report", hdr("lead-app-shop"), { text })).statusCode).toBe(400);
    }
    expect((await post("/api/leads/report", hdr("lead-app-shop"), {})).statusCode).toBe(400);
    expect(readFileSync(report(), "utf8")).toBe("first");
    expect(addLead).toHaveBeenCalledTimes(1);
    expect((await post("/api/leads/report", hdr("lead-app-shop"), { text: "x".repeat(1500) })).statusCode).toBe(200);
  });
});

describe("POST /api/leads", () => {
  it("is a user action: sets the area, ensures the runtime then the lead, returns the id", async () => {
    const r = await post("/api/leads", user, { area: "app-shop", repos: ["app-shop"] });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ id: "lead-app-shop" });
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"] } });
    expect(ensureRt).toHaveBeenCalledWith("lead-app-shop", { starting: true, recordExists: true });
    expect(ensureLead).toHaveBeenCalledWith("app-shop");
    expect(ensureRt.mock.invocationCallOrder[0]).toBeLessThan(ensureLead.mock.invocationCallOrder[0]);
  });
  it("keeps an existing leadId when it sets the repos", async () => {
    await areas.set("app-shop", { repos: ["old"], leadId: "lead-app-shop" });
    await post("/api/leads", user, { area: "app-shop", repos: ["a", "b"] });
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["a", "b"], leadId: "lead-app-shop" } });
  });
  it("refuses a lead, a worker and a bad body", async () => {
    expect((await post("/api/leads", hdr("lead-app-shop"), { area: "x", repos: [] })).statusCode).toBe(403);
    expect((await post("/api/leads", hdr("w1"), { area: "x", repos: [] })).statusCode).toBe(403);
    expect((await post("/api/leads", user, { area: "../x", repos: [] })).statusCode).toBe(400);
    expect((await post("/api/leads", user, { area: "x", repos: "a" })).statusCode).toBe(400);
    expect(ensureLead).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });
  // The kept answer of the step list is from before the lead: the page reads it right after this
  // answer, and it must not read "no lead yet" (index.ts: setupSteps.forget).
  it("says that the leads changed after the make, before its answer; also when the make fails part way", async () => {
    let made = false;
    ensureLead.mockImplementationOnce(async (a: string) => { await new Promise((r) => setTimeout(r, 5)); made = true; return `lead-${a}`; });
    changed.mockImplementationOnce(() => { expect(made).toBe(true); });
    expect((await post("/api/leads", user, { area: "shop", repos: ["shop"] })).statusCode).toBe(200);
    expect(changed).toHaveBeenCalledTimes(1);
    ensureLead.mockRejectedValueOnce(new Error("no start"));
    expect((await post("/api/leads", user, { area: "shop", repos: ["shop"] })).statusCode).toBe(500);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/leads/:area/avatar", () => {
  beforeEach(async () => { await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" }); });
  it("is a user action: saves the pick, and GET /api/leads returns it", async () => {
    const r = await post("/api/leads/app-shop/avatar", user, { variant: 3 });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ area: "app-shop", avatar: 3 });
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop", avatar: 3 } });
    const rows = (await app.inject({ method: "GET", url: "/api/leads", headers: user })).json() as { area: string; avatar: number }[];
    expect(rows.map((x) => [x.area, x.avatar])).toEqual([["app-shop", 3]]);
    // It starts no lead and keeps the repos; a later repos save keeps the pick.
    expect(ensureLead).not.toHaveBeenCalled();
    await post("/api/leads", user, { area: "app-shop", repos: ["a"] });
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["a"], leadId: "lead-app-shop", avatar: 3 } });
  });
  it("variant 0 removes the pick", async () => {
    await post("/api/leads/app-shop/avatar", user, { variant: 5 });
    expect((await post("/api/leads/app-shop/avatar", user, { variant: 0 })).json()).toEqual({ area: "app-shop", avatar: 0 });
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
  });
  it("refuses a lead, a worker and a caller with no identity: nothing is saved", async () => {
    expect((await post("/api/leads/app-shop/avatar", hdr("lead-app-shop"), { variant: 3 })).statusCode).toBe(403);
    expect((await post("/api/leads/app-shop/avatar", hdr("w1"), { variant: 3 })).statusCode).toBe(403);
    expect((await post("/api/leads/app-shop/avatar", {}, { variant: 3 })).statusCode).toBe(403);
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
  });
  it("is 400 for a bad variant and 404 for an unknown area", async () => {
    for (const variant of [-1, 12, 1.5, "2", null]) {
      expect([variant, (await post("/api/leads/app-shop/avatar", user, { variant })).statusCode]).toEqual([variant, 400]);
    }
    expect((await post("/api/leads/app-shop/avatar", user)).statusCode).toBe(400);
    expect((await post("/api/leads/nope/avatar", user, { variant: 1 })).statusCode).toBe(404);
    expect((await post("/api/leads/__proto__/avatar", user, { variant: 1 })).statusCode).toBe(404);
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
  });
});

describe("GET /api/leads", () => {
  it("lists areas with lead status, report time, sessionId and cwd", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await areas.set("infra", { repos: ["infra"] });
    mkdirSync(join(dir, "leads", "app-shop"), { recursive: true });
    writeFileSync(report(), "r");
    const r = await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") });
    expect(r.statusCode).toBe(200);
    const rows = r.json();
    expect(rows).toHaveLength(2);
    const app2 = rows.find((x: any) => x.area === "app-shop");
    expect(app2).toMatchObject({ repos: ["app-shop"], leadId: "lead-app-shop", status: "running", sessionId: "sess-1", cwd: "/home/lead" });
    expect(typeof app2.reportAt).toBe("number");
    expect(rows.find((x: any) => x.area === "infra")).toMatchObject({ leadId: null, status: null, reportAt: null, sessionId: null, cwd: null });
    expect(app2).not.toHaveProperty("waits");
  });

  it("gives the lead's model for its tag (the model of its last start, else the record's model) and its login", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    const row = async () => (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).json().find((x: any) => x.area === "app-shop");
    expect(await row()).not.toHaveProperty("model");
    expect(await row()).not.toHaveProperty("account");
    const saved = RECORDS["lead-app-shop"];
    try {
      RECORDS["lead-app-shop"] = { ...saved, model: "sonnet" };
      expect(await row()).toMatchObject({ model: "sonnet" });
      RECORDS["lead-app-shop"] = { ...saved, model: "sonnet", runModel: "opus" };
      expect(await row()).toMatchObject({ model: "opus" });
      RECORDS["lead-app-shop"] = { ...saved, account: "choibot" };
      expect(await row()).toMatchObject({ account: "choibot" });
    } finally { RECORDS["lead-app-shop"] = saved; }
  });

  it("the row carries the lead's bg when the record has one; none when not known", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    const row = async () => (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).json().find((x: any) => x.area === "app-shop");
    expect(await row()).not.toHaveProperty("bg");
    const saved = RECORDS["lead-app-shop"];
    try {
      const bg = [{ id: "s", kind: "sub" as const, at: 5 }];
      RECORDS["lead-app-shop"] = { ...saved, bg };
      expect(await row()).toMatchObject({ bg });
    } finally { RECORDS["lead-app-shop"] = saved; }
  });

  it("each row says whether the lead's program with no terminal stopped (twice: two quick ends in a row)", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    await areas.set("infra", { repos: ["infra"] });
    const rows = async () => (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).json();
    const stopped = async (area: string) => (await rows()).find((x: any) => x.area === area).stopped;
    expect(await stopped("app-shop")).toBeNull();
    expect(await stopped("infra")).toBeNull();
    const saved = RECORDS["lead-app-shop"];
    try {
      RECORDS["lead-app-shop"] = { ...saved, host: "headless", status: "error" };
      expect(await stopped("app-shop")).toEqual({ twice: false });
      RECORDS["lead-app-shop"] = { ...saved, host: "headless", status: "error", quickEnds: 3 };
      expect(await stopped("app-shop")).toEqual({ twice: true });
      RECORDS["lead-app-shop"] = { ...saved, host: "headless", status: "idle", quickEnds: 3 };
      expect(await stopped("app-shop")).toBeNull();
    } finally { RECORDS["lead-app-shop"] = saved; }
  });

  it("a lead that waits for the second sign-in says so in its row (the page reads it, never guesses it)", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    waiting = new Set(["lead-app-shop"]);
    try {
      const rows = (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).json();
      expect(rows.find((x: any) => x.area === "app-shop")).toMatchObject({ leadId: "lead-app-shop", waits: true });
    } finally { waiting = new Set(); }
  });

  it("the lead's host and terminal choice, and the move to no terminal as the server decides it", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    const row = async () => (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).json().find((x: any) => x.area === "app-shop");
    // No host, no choice, no offer: none of the three fields.
    const plain = await row();
    for (const k of ["host", "terminal", "noTerminal"]) expect(plain).not.toHaveProperty(k);
    const saved = RECORDS["lead-app-shop"];
    try {
      RECORDS["lead-app-shop"] = { ...saved, host: "headless" };
      expect(await row()).toMatchObject({ host: "headless" });
      RECORDS["lead-app-shop"] = { ...saved, terminal: true };
      const t = await row();
      expect(t).toMatchObject({ terminal: true });
      expect(t).not.toHaveProperty("host");
      // The offer comes from the server's one reason; the page compares no text.
      const seen: string[] = [];
      offer = (r) => { seen.push(r.id); return r.terminal ? { why: "Leads of the second account keep their terminal for now." } : {}; };
      await app.close(); rmSync(dir, { recursive: true, force: true }); await build();
      await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
      expect(await row()).toMatchObject({ terminal: true, noTerminal: { why: "Leads of the second account keep their terminal for now." } });
      RECORDS["lead-app-shop"] = { ...saved };
      expect(await row()).toMatchObject({ noTerminal: {} });
      expect(seen).toEqual(["lead-app-shop", "lead-app-shop"]);
      offer = () => null;
      await app.close(); rmSync(dir, { recursive: true, force: true }); await build();
      await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
      expect(await row()).not.toHaveProperty("noTerminal");
    } finally { RECORDS["lead-app-shop"] = saved; offer = undefined; }
  });

  it("the header x-leads-no-terminal: 1 only while the switch of the leads is on (else the page mounts a lead's terminal at once)", async () => {
    const hdrOf = async () => (await app.inject({ method: "GET", url: "/api/leads", headers: hdr("w1") })).headers["x-leads-no-terminal"];
    expect(await hdrOf()).toBeUndefined();
    try {
      for (const on of [false, true]) {
        leadsOn = () => on;
        await app.close(); rmSync(dir, { recursive: true, force: true }); await build();
        expect(await hdrOf()).toBe(on ? "1" : undefined);
      }
    } finally { leadsOn = undefined; }
  });
});

describe("GET /api/leads/:area", () => {
  it("returns the report", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    mkdirSync(join(dir, "leads", "app-shop"), { recursive: true });
    writeFileSync(report(), "hello");
    const r = await app.inject({ method: "GET", url: "/api/leads/app-shop", headers: user });
    expect(r.json()).toEqual({ area: "app-shop", repos: ["app-shop"], leadId: "lead-app-shop", report: "hello" });
  });
  it("is 404 for names that are not own areas", async () => {
    for (const n of ["constructor", "__proto__", "toString"]) {
      expect((await app.inject({ method: "GET", url: `/api/leads/${n}`, headers: user })).statusCode).toBe(404);
    }
    expect(await areas.areaOf("constructor")).toBe("constructor");
  });
  it("is 404 unknown area", async () => {
    const r = await app.inject({ method: "GET", url: "/api/leads/nope", headers: user });
    expect(r.statusCode).toBe(404);
    expect(r.json()).toEqual({ error: "unknown area" });
  });
});

describe("misconfigured with throwing deps (as index.ts registers them)", () => {
  it("answers 503 on all nine routes without touching a dep", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "chief-leads-api-"));
    const devices = new DeviceStore(join(dir, "user-devices.json"));
    const boom = (): never => { throw new Error("touched"); };
    app = Fastify();
    registerLeadsApi(app, {
      gate: makeGate({ misconfigured: "x", userAuth: "log", deps: { devices, agents: { load: boom as never } } }),
      agents: { load: boom as never }, leadsDir: join(dir, "leads"), events: { addLead: boom },
      areas: { read: boom, setRole: boom, setRepos: boom, setAvatar: boom, nameError: boom }, runtimes: { ensure: boom }, ensureLead: boom,
    });
    for (const [method, url] of [
      ["GET", "/api/leads"], ["GET", "/api/leads/app-shop"], ["POST", "/api/leads"], ["POST", "/api/leads/report"], ["POST", "/api/leads/app-shop/avatar"],
      ["GET", "/api/leads/app-shop/removal"], ["POST", "/api/leads/app-shop/remove"], ["POST", "/api/leads/app-shop/restore"], ["GET", "/api/removed-leads"],
    ] as const) {
      const r = await app.inject({ method, url, payload: {} });
      expect([method, url, r.statusCode]).toEqual([method, url, 503]);
      expect(r.json()).toEqual({ error: "chief-misconfigured" });
    }
  });
});

describe("misconfigured", () => {
  it("answers 503 on every route", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    await build("no uid");
    expect((await app.inject({ method: "GET", url: "/api/leads", headers: user })).statusCode).toBe(503);
    expect((await post("/api/leads", user, { area: "a", repos: [] })).statusCode).toBe(503);
    expect((await post("/api/leads/report", hdr("lead-app-shop"), { text: "x" })).statusCode).toBe(503);
  });
});

// Leads with a role (roles.ts): the start body takes a role and an about text; a role area
// has no repos; the about text has its own user-only routes.
describe("leads with a role", () => {
  const about = (area: string) => join(dir, "leads", area, "about.md");
  const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url, headers });
  const put = (url: string, headers: Record<string, string>, payload: unknown) =>
    app.inject({ method: "PUT", url, headers, payload: payload as object });

  it("starts a role lead: the area with its role and no repos, the about text, the runtime then the lead", async () => {
    const r = await post("/api/leads", user, { area: "research", repos: [], role: "research", about: "We build a protocol." });
    expect([r.statusCode, r.json()]).toEqual([200, { id: "lead-research" }]);
    expect(await areas.read()).toEqual({ research: { repos: [], role: "research" } });
    expect(readFileSync(about("research"), "utf8")).toBe("We build a protocol.");
    expect(ensureRt).toHaveBeenCalledWith("lead-research", { starting: true, recordExists: true });
    expect(ensureLead).toHaveBeenCalledWith("research");
    expect(ensureRt.mock.invocationCallOrder[0]).toBeLessThan(ensureLead.mock.invocationCallOrder[0]);
  });
  it("a start again with no about keeps the text; a start with about replaces it", async () => {
    await post("/api/leads", user, { area: "research", repos: [], role: "research", about: "one" });
    await areas.set("research", { repos: [], leadId: "lead-research" });
    expect((await post("/api/leads", user, { area: "research", repos: [], role: "research" })).statusCode).toBe(200);
    expect(readFileSync(about("research"), "utf8")).toBe("one");
    expect(await areas.read()).toEqual({ research: { repos: [], leadId: "lead-research", role: "research" } });
    expect((await post("/api/leads", user, { area: "research", repos: [], role: "research", about: "two" })).statusCode).toBe(200);
    expect(readFileSync(about("research"), "utf8")).toBe("two");
  });
  it("a role with repos is 400 and nothing is written or started", async () => {
    const r = await post("/api/leads", user, { area: "research", repos: ["app-shop"], role: "research" });
    expect([r.statusCode, r.json()]).toEqual([400, { error: "a role area has no repos" }]);
    expect(await areas.read()).toEqual({});
    expect(ensureLead).not.toHaveBeenCalled();
  });
  it("an about text that is too long or holds a control character is 400; nothing is written", async () => {
    for (const bad of ["a".repeat(ABOUT_MAX + 1), "a\u0000b", "a\rb"]) {
      const r = await post("/api/leads", user, { area: "research", repos: [], role: "research", about: bad });
      expect(r.statusCode).toBe(400);
    }
    expect(await areas.read()).toEqual({});
    expect(existsSync(about("research"))).toBe(false);
    expect(ensureLead).not.toHaveBeenCalled();
    // ABOUT_MAX itself is taken.
    expect((await post("/api/leads", user, { area: "research", repos: [], role: "research", about: "a".repeat(ABOUT_MAX) })).statusCode).toBe(200);
  });
  it("an unknown role or a role that is not a string is 400", async () => {
    for (const role of ["astrology", "Research", 1, null]) {
      expect((await post("/api/leads", user, { area: "research", repos: [], role })).statusCode).toBe(400);
    }
    expect(await areas.read()).toEqual({});
  });
  it("strong protection: a role lead is 409 with one line; a code lead starts as today", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    await build(null, { strong: true });
    const r = await post("/api/leads", user, { area: "research", repos: [], role: "research" });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "a lead with a role needs basic protection on this version" }]);
    expect(await areas.read()).toEqual({});
    expect(ensureLead).not.toHaveBeenCalled();
    expect((await post("/api/leads", user, { area: "app-shop", repos: ["app-shop"] })).statusCode).toBe(200);
  });
  it("a role on a name that a code area uses is 409; the area does not change", async () => {
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    const r = await post("/api/leads", user, { area: "app-shop", repos: [], role: "research" });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "the name is in use by another lead: pick another name" }]);
    expect(await areas.read()).toEqual({ "app-shop": { repos: ["app-shop"], leadId: "lead-app-shop" } });
    expect(ensureLead).not.toHaveBeenCalled();
  });
  it("no role: an about text is 400, and nothing is written", async () => {
    const r = await post("/api/leads", user, { area: "app-shop", repos: ["app-shop"], about: "x" });
    expect([r.statusCode, r.json()]).toEqual([400, { error: "about is only for a lead with a role" }]);
    expect(await areas.read()).toEqual({});
    expect(ensureLead).not.toHaveBeenCalled();
  });
  it("the repos edit (a start with no role) on a role area is 400; the area does not change", async () => {
    await areas.set("research", { repos: [], role: "research", leadId: "lead-research" });
    for (const repos of [["app-shop"], []]) {
      const r = await post("/api/leads", user, { area: "research", repos });
      expect([r.statusCode, r.json()]).toEqual([400, { error: "a role area has no repos" }]);
    }
    expect(await areas.read()).toEqual({ research: { repos: [], role: "research", leadId: "lead-research" } });
    expect(ensureLead).not.toHaveBeenCalled();
  });
  it("the list gives the role's id and name for a role area, and no role key for a code area", async () => {
    await areas.set("research", { repos: [], role: "research" });
    await areas.set("app-shop", { repos: ["app-shop"] });
    const rows = (await get("/api/leads", user)).json() as Array<Record<string, unknown>>;
    const by = Object.fromEntries(rows.map((x) => [x.area, x]));
    expect(by.research.role).toEqual({ id: "research", name: "Research" });
    expect(Object.keys(by["app-shop"])).not.toContain("role");
  });
  it("GET and PUT about: the user reads and writes the text of a role area", async () => {
    await areas.set("research", { repos: [], role: "research" });
    expect((await get("/api/leads/research/about", user)).json()).toEqual({ about: "" });
    const w = await put("/api/leads/research/about", user, { about: "We build a protocol." });
    expect([w.statusCode, w.json()]).toEqual([200, { about: "We build a protocol." }]);
    expect(readFileSync(about("research"), "utf8")).toBe("We build a protocol.");
    expect((await get("/api/leads/research/about", user)).json()).toEqual({ about: "We build a protocol." });
    // No lead is started by an edit: it holds from the lead's next start.
    expect(ensureLead).not.toHaveBeenCalled();
  });
  it("about: 404 for an area with no role and an unknown area; 400 for a bad text", async () => {
    await areas.set("app-shop", { repos: ["app-shop"] });
    await areas.set("research", { repos: [], role: "research" });
    for (const area of ["app-shop", "nope", "..%2Fx"]) {
      expect((await get(`/api/leads/${area}/about`, user)).statusCode).toBe(404);
      expect((await put(`/api/leads/${area}/about`, user, { about: "x" })).statusCode).toBe(404);
    }
    expect(existsSync(about("app-shop"))).toBe(false);
    for (const bad of [{ about: "a".repeat(ABOUT_MAX + 1) }, { about: "a\u001bb" }, { about: 3 }, {}]) {
      expect((await put("/api/leads/research/about", user, bad)).statusCode).toBe(400);
    }
    expect(existsSync(about("research"))).toBe(false);
  });
  it("about: an agent caller of any level is 403 on both routes, and nothing is written", async () => {
    await areas.set("research", { repos: [], role: "research" });
    for (const h of [hdr("lead-app-shop"), hdr("w1"), {}]) {
      expect((await get("/api/leads/research/about", h)).statusCode).toBe(403);
      expect((await put("/api/leads/research/about", h, { about: "x" })).statusCode).toBe(403);
    }
    expect(existsSync(about("research"))).toBe(false);
  });
  it("misconfigured: the about routes answer 503 without touching a dep", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "chief-leads-api-"));
    const devices = new DeviceStore(join(dir, "user-devices.json"));
    const boom = (): never => { throw new Error("touched"); };
    app = Fastify();
    registerLeadsApi(app, {
      gate: makeGate({ misconfigured: "x", userAuth: "log", deps: { devices, agents: { load: boom as never } } }),
      agents: { load: boom as never }, leadsDir: join(dir, "leads"), events: { addLead: boom },
      areas: { read: boom, setRole: boom, setRepos: boom, setAvatar: boom, nameError: boom }, runtimes: { ensure: boom }, ensureLead: boom,
    });
    for (const method of ["GET", "PUT"] as const) {
      const r = await app.inject({ method, url: "/api/leads/research/about", payload: {} });
      expect([method, r.statusCode, r.json()]).toEqual([method, 503, { error: "chief-misconfigured" }]);
    }
  });
});

// Remove a lead and bring it back (remove.ts): four routes for the user alone.
describe("remove and restore a lead", () => {
  const get = (url: string, headers: Record<string, string>) => app.inject({ method: "GET", url, headers });
  const ROUTES = [
    ["GET", "/api/leads/app-shop/removal"], ["POST", "/api/leads/app-shop/remove"],
    ["POST", "/api/leads/app-shop/restore"], ["GET", "/api/removed-leads"],
  ] as const;
  beforeEach(async () => { await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" }); });

  it("GET removal gives the counts and the refusal; 404 for a name that is not a live lead", async () => {
    RECORDS.w2 = rec("w2", { spawnedBy: "lead-app-shop", status: "running" });
    const r = await get("/api/leads/app-shop/removal", user);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ idle: 0, running: 1, openItems: 0, refusal: "Not now. 1 worker runs. Stop the worker first." });
    for (const n of ["nope", "__proto__", "constructor"]) expect((await get(`/api/leads/${n}/removal`, user)).statusCode).toBe(404);
  });

  it("POST remove: 409 with the line while a worker runs; 200 when it is free; 404 for an unknown name", async () => {
    RECORDS.w2 = rec("w2", { spawnedBy: "lead-app-shop", status: "running" });
    const refused = await post("/api/leads/app-shop/remove", user);
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: "Not now. 1 worker runs. Stop the worker first." }]);
    expect(await areas.isRemoved("app-shop")).toBe(false);
    RECORDS.w2 = { ...RECORDS.w2, status: "idle" };
    const ok = await post("/api/leads/app-shop/remove", user);
    expect([ok.statusCode, ok.json()]).toEqual([200, { ok: true }]);
    expect(await areas.isRemoved("app-shop")).toBe(true);
    expect(RECORDS.w2.closedAt).toEqual(expect.any(Number));
    expect(addLead).toHaveBeenCalledWith("lead-removed", "app-shop", "lead-app-shop");
    expect((await post("/api/leads/nope/remove", user)).statusCode).toBe(404);
  });

  it("POST remove names a worker that started after the count and did not close", async () => {
    onStop = () => { RECORDS.w9 = rec("w9", { spawnedBy: "lead-app-shop", status: "running" }); };
    failPatch.add("w9");
    const r = await post("/api/leads/app-shop/remove", user);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true, left: ["w9"] }]);
    expect(await areas.isRemoved("app-shop")).toBe(true);
  });

  it("the old token of a removed lead is refused", async () => {
    expect((await post("/api/leads/app-shop/remove", user)).statusCode).toBe(200);
    expect(RECORDS["lead-app-shop"].hookToken).not.toBe("tok-lead-app-shop");
    const r = await post("/api/leads/report", hdr("lead-app-shop"), { text: "still here" });
    expect(r.statusCode).toBe(403);
    expect(existsSync(report())).toBe(false);
    expect(addLead).not.toHaveBeenCalledWith("lead-report", expect.anything(), expect.anything());
  });

  it("POST restore: 200 with the id; 404 when the lead is not removed", async () => {
    expect((await post("/api/leads/app-shop/restore", user)).statusCode).toBe(404);
    await post("/api/leads/app-shop/remove", user);
    const r = await post("/api/leads/app-shop/restore", user);
    expect([r.statusCode, r.json()]).toEqual([200, { id: "lead-app-shop" }]);
    expect(await areas.isRemoved("app-shop")).toBe(false);
    expect(RECORDS["lead-app-shop"].removedAt).toBeUndefined();
    expect(ensureLead).toHaveBeenCalledWith("app-shop");
    expect(addLead).toHaveBeenCalledWith("lead-back", "app-shop", "lead-app-shop");
    expect((await post("/api/leads/nope/restore", user)).statusCode).toBe(404);
  });

  it("POST /api/leads with a left name says pick another name", async () => {
    await post("/api/leads/app-shop/remove", user);
    await areas.markHomeLeft("app-shop", 9);
    ensureRt.mockClear();
    const r = await post("/api/leads", user, { area: "app-shop", repos: ["x"] });
    expect([r.statusCode, r.json()]).toEqual([409, { error: LEFT_NAME_ERR }]);
    const role = await post("/api/leads", user, { area: "app-shop", repos: [], role: "research" });
    expect([role.statusCode, role.json()]).toEqual([409, { error: LEFT_NAME_ERR }]);
    expect(ensureRt).not.toHaveBeenCalled();
  });
  it("a name that becomes left after the check is 409, not 500 (repos and role)", async () => {
    await post("/api/leads/app-shop/remove", user);
    await areas.markHomeLeft("app-shop", 9);
    vi.spyOn(areas, "nameError").mockResolvedValue(null);
    const r = await post("/api/leads", user, { area: "app-shop", repos: ["x"] });
    expect([r.statusCode, r.json()]).toEqual([409, { error: LEFT_NAME_ERR }]);
    const role = await post("/api/leads", user, { area: "app-shop", repos: [], role: "research" });
    expect([role.statusCode, role.json()]).toEqual([409, { error: LEFT_NAME_ERR }]);
  });
  it("POST /api/leads with a removed name is 409", async () => {
    await post("/api/leads/app-shop/remove", user);
    ensureRt.mockClear();
    const r = await post("/api/leads", user, { area: "app-shop", repos: ["x"] });
    expect([r.statusCode, r.json()]).toEqual([409, { error: REMOVED_NAME_ERR }]);
    const role = await post("/api/leads", user, { area: "app-shop", repos: [], role: "research" });
    expect([role.statusCode, role.json()]).toEqual([409, { error: REMOVED_NAME_ERR }]);
    expect(ensureRt).not.toHaveBeenCalled();
    expect(ensureLead).not.toHaveBeenCalled();
    expect((await areas.removed()).map((a) => a.repos)).toEqual([["app-shop"]]);
  });

  it("GET /api/removed-leads gives deleteAt and deleteFailed", async () => {
    await areas.set("infra", { repos: [], role: "research" });
    await areas.setAvatar("infra", 4);
    await areas.markRemoved("app-shop", 1000);
    await areas.markRemoved("infra", 2000);
    await areas.markDeleteFailed("infra", 3000, "disk full");
    const r = await get("/api/removed-leads", user);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual([
      { area: "app-shop", repos: ["app-shop"], removedAt: 1000, deleteAt: 1000 + REMOVED_KEEP_MS, deleteFailed: false, folderLeft: false },
      { area: "infra", repos: [], avatar: 4, role: { id: "research", name: roleById("research")!.name }, removedAt: 2000, deleteAt: 2000 + REMOVED_KEEP_MS, deleteFailed: true, folderLeft: false },
    ]);
  });

  it("GET /api/removed-leads gives folderLeft for an entry with homeLeftAt", async () => {
    await areas.markRemoved("app-shop", 1000);
    await areas.markHomeLeft("app-shop", 2000);
    const r = await get("/api/removed-leads", user);
    expect(r.json()).toEqual([
      { area: "app-shop", repos: ["app-shop"], removedAt: 1000, deleteAt: 1000 + REMOVED_KEEP_MS, deleteFailed: false, folderLeft: true },
    ]);
  });

  it("basic mode: an agent of any level and a caller with no device are refused; nothing changes", async () => {
    for (const h of [hdr("w1"), hdr("lead-app-shop"), hdr("fleet-master"), hdr("coordinator"), {}]) {
      for (const [method, url] of ROUTES) {
        const r = await app.inject({ method, url, headers: h, payload: {} });
        expect([method, url, r.statusCode]).toEqual([method, url, 403]);
      }
    }
    expect(await areas.isRemoved("app-shop")).toBe(false);
    expect(RECORDS["lead-app-shop"].hookToken).toBe("tok-lead-app-shop");
  });

  it("strong mode: a worker, a lead, the fleet master, the Coordinator and no device are refused; the user is let in", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    await build(null, { strong: true, access: true });
    await areas.set("app-shop", { repos: ["app-shop"], leadId: "lead-app-shop" });
    for (const [h, code] of [[hdr("w1"), 403], [hdr("lead-app-shop"), 403], [hdr("fleet-master"), 403], [hdr("coordinator"), 403], [{}, 401]] as const) {
      for (const [method, url] of ROUTES) {
        const r = await app.inject({ method, url, headers: h, payload: {} });
        const who = (h as Record<string, string>)[AGENT_HEADER] ?? "none";
        expect([who, method, url, r.statusCode]).toEqual([who, method, url, code]);
      }
    }
    expect(await areas.isRemoved("app-shop")).toBe(false);
    expect((await get("/api/leads/app-shop/removal", user)).statusCode).toBe(200);
    expect((await post("/api/leads/app-shop/remove", user)).statusCode).toBe(200);
    expect((await get("/api/removed-leads", user)).json()).toHaveLength(1);
    expect((await post("/api/leads/app-shop/restore", user)).statusCode).toBe(200);
  });

  it("with no removal deps the four routes answer 503", async () => {
    await app.close(); rmSync(dir, { recursive: true, force: true });
    dir = mkdtempSync(join(tmpdir(), "chief-leads-api-"));
    const devices = new DeviceStore(join(dir, "user-devices.json"));
    user = { [USER_HEADER]: await devices.add("laptop") };
    const agents = { load: async (id: string) => RECORDS[id] ?? null };
    app = Fastify();
    registerLeadsApi(app, {
      gate: makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } }),
      areas: new AreaStore(join(dir, "areas.json"), { exists: async () => true }), agents, leadsDir: join(dir, "leads"),
      events: { addLead }, runtimes: { ensure: ensureRt }, ensureLead,
    });
    for (const [method, url] of ROUTES) {
      const r = await app.inject({ method, url, headers: user, payload: {} });
      expect([method, url, r.statusCode, r.json()]).toEqual([method, url, 503, { error: "chief-misconfigured" }]);
    }
  });
});
