// server/chief/leads/remove.test.ts — remove a lead and bring it back: a real AreaStore in a temp
// dir; the records, queue, reminders, runtimes and terminals are fakes in memory.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addHost, type AgentHost } from "../../agents/host.js";
import type { AgentRecord } from "../../agents/store.js";
import type { QueueItem } from "../queue/types.js";
import type { Reminder } from "../remind/store.js";
import { AreaStore, REMOVED_KEEP_MS } from "./areas.js";
import { purgeRemovedLeads } from "./purge.js";
import { refusalLine, removalCounts, removeLead, restoreLead, type RemoveDeps } from "./remove.js";

const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const item = (id: string, agentId: string, status: QueueItem["status"]): QueueItem => ({
  id, kind: "question", agentId, createdBy: { agentId, kind: "worker" }, repo: "app", area: "app",
  title: id, body: "", createdAt: 1, updatedAt: 1, status, blocking: false, history: [],
} as unknown as QueueItem);
const reminder = (id: string, agentId: string, state: Reminder["state"]): Reminder => ({
  id, agentId, agentLabel: agentId, setBy: agentId, createdAt: 1, dueAt: 2, text: "x", state, attempts: 0, updatedAt: 1,
});

let root: string;
let areas: AreaStore;
let records: Map<string, AgentRecord>;
let patches: { id: string; fields: Partial<AgentRecord> }[];
let items: QueueItem[];
let reminders: Reminder[];
let log: string[];
let has: Set<string>;
let quiet: Set<string>;
let stop: ReturnType<typeof vi.fn>;
let ensure: ReturnType<typeof vi.fn>;
let kill: ReturnType<typeof vi.fn>;
let emit: ReturnType<typeof vi.fn>;
let addLead: ReturnType<typeof vi.fn>;
let ensureLead: ReturnType<typeof vi.fn>;
let now: number;
const hosts: (() => void)[] = [];

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chief-remove-"));
  areas = new AreaStore(join(root, "areas.json"), { exists: async () => true });
  await areas.set("app", { repos: ["app"], leadId: "lead-app" });
  records = new Map();
  patches = [];
  items = [];
  reminders = [];
  log = [];
  has = new Set();
  quiet = new Set();
  now = 5000;
  stop = vi.fn((id: string) => { log.push(`stop ${id}`); });
  ensure = vi.fn();
  kill = vi.fn((id: string) => { log.push(`kill ${id}`); });
  emit = vi.fn();
  addLead = vi.fn((kind: string, area: string) => { log.push(`${kind} ${area}`); });
  ensureLead = vi.fn(async (area: string) => `lead-${area}`);
});
afterEach(() => {
  for (const off of hosts.splice(0)) off();
  rmSync(root, { recursive: true, force: true });
});

const put = (...rs: AgentRecord[]) => { for (const r of rs) records.set(r.id, r); };
function deps(): RemoveDeps {
  return {
    areas: {
      read: () => areas.read(),
      removed: () => areas.removed(),
      markRemoved: async (a, at) => { log.push(`mark ${a}`); return areas.markRemoved(a, at); },
      clearRemoved: (a) => areas.clearRemoved(a),
    },
    store: {
      load: async (id) => (records.has(id) ? structuredClone(records.get(id)!) : null),
      list: async () => [...records.values()].map((r) => structuredClone(r)),
      // As the real store: the fields are spread, and JSON drops an undefined value.
      patch: async (id, fields) => {
        patches.push({ id, fields });
        log.push(`patch ${id}`);
        const cur = records.get(id);
        if (cur) records.set(id, JSON.parse(JSON.stringify({ ...cur, ...fields })) as AgentRecord);
      },
    },
    queue: { list: async () => items },
    reminders: {
      mutateAll: async (fn) => {
        log.push("reminders");
        const next = fn(reminders.map((r) => ({ ...r })));
        if (next) reminders = next;
      },
    },
    runtimes: { stop, ensure },
    terminals: { has: (id) => has.has(id), kill },
    quiet, emit, events: { addLead }, ensureLead, now: () => now,
  };
}
const fakeHost = (owned: string[], live: boolean) => {
  const h = {
    owns: (id: string) => owned.includes(id), has: () => live, hasSession: async () => live, reattach: async () => false,
    inputReady: () => false, kill: vi.fn(), send: async () => "sent",
  } as unknown as AgentHost & { kill: ReturnType<typeof vi.fn> };
  hosts.push(addHost(h));
  return h;
};

describe("refusalLine", () => {
  it("gives the six texts", () => {
    expect(refusalLine({ running: 1, openItems: 0 })).toBe("Not now. 1 worker runs. Stop the worker first.");
    expect(refusalLine({ running: 3, openItems: 0 })).toBe("Not now. 3 workers run. Stop the workers first.");
    expect(refusalLine({ running: 0, openItems: 1 })).toBe("Not now. 1 ticket of this lead is open. Answer the ticket first.");
    expect(refusalLine({ running: 0, openItems: 4 })).toBe("Not now. 4 tickets of this lead are open. Answer the tickets first.");
    expect(refusalLine({ running: 1, openItems: 2 })).toBe("Not now. 1 worker runs and 2 tickets of this lead are open. Stop the worker and answer the tickets first.");
    expect(refusalLine({ running: 2, openItems: 1 })).toBe("Not now. 2 workers run and 1 ticket of this lead is open. Stop the workers and answer the ticket first.");
    expect(refusalLine({ running: 0, openItems: 0 })).toBeNull();
  });
});

describe("removalCounts", () => {
  it("counts running and idle workers, and the open items of the lead and of all its workers", async () => {
    put(
      rec("lead-app", { kind: "lead", area: "app", status: "running" }),
      rec("w-run", { spawnedBy: "lead-app", status: "running" }),
      rec("w-idle", { spawnedBy: "lead-app", status: "idle" }),
      rec("w-done", { spawnedBy: "lead-app", status: "done" }),
      rec("w-closed", { spawnedBy: "lead-app", status: "done", closedAt: 100 }),
      rec("w-other", { spawnedBy: "lead-web", status: "running" }),
    );
    items = [item("q1", "w-closed", "open"), item("q2", "lead-app", "snoozed"), item("q3", "lead-app", "answered"), item("q4", "w-other", "open")];
    expect(await removalCounts(deps(), "app")).toEqual({ idle: 2, running: 1, openItems: 2 });
  });
  it("a worker with a sub-agent at work counts as running; an old command or no bg stays idle", async () => {
    put(
      rec("lead-app", { kind: "lead", area: "app", status: "running" }),
      rec("w-sub", { spawnedBy: "lead-app", status: "idle", bg: [{ id: "s", kind: "sub", at: Date.now() }] }),
      rec("w-cmd", { spawnedBy: "lead-app", status: "idle", bg: [{ id: "c", kind: "cmd", at: Date.now() - 61 * 60_000 }] }),
      rec("w-none", { spawnedBy: "lead-app", status: "idle" }),
    );
    expect(await removalCounts(deps(), "app")).toEqual({ idle: 2, running: 1, openItems: 0 });
  });
  it("is null for an area that is not a live lead", async () => {
    expect(await removalCounts(deps(), "nope")).toBeNull();
    await areas.markRemoved("app", 10);
    expect(await removalCounts(deps(), "app")).toBeNull();
  });
});

describe("removeLead", () => {
  it("a running worker is 409 with the line, and nothing changes", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }), rec("w-run", { spawnedBy: "lead-app", status: "running" }));
    has.add("lead-app");
    reminders = [reminder("r1", "w-run", "open")];
    const r = await removeLead(deps(), "app");
    expect(r).toEqual({ ok: false, code: 409, error: "Not now. 1 worker runs. Stop the worker first." });
    expect(patches).toEqual([]);
    expect(await areas.removed()).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(addLead).not.toHaveBeenCalled();
    expect(quiet.size).toBe(0);
    expect(reminders[0].state).toBe("open");
  });
  it("an open item of the lead is 409", async () => {
    put(rec("lead-app", { kind: "lead", area: "app" }));
    items = [item("q1", "lead-app", "open")];
    expect(await removeLead(deps(), "app")).toEqual({ ok: false, code: 409, error: "Not now. 1 ticket of this lead is open. Answer the ticket first." });
    expect(patches).toEqual([]);
  });
  it("an unknown area or a bad name is 404, and nothing changes", async () => {
    expect(await removeLead(deps(), "nope")).toMatchObject({ ok: false, code: 404 });
    expect(await removeLead(deps(), "../x")).toMatchObject({ ok: false, code: 404 });
    expect(patches).toEqual([]);
    expect(addLead).not.toHaveBeenCalled();
  });

  it("remove refuses an entry with homeLeftAt", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", removedAt: 1, closedAt: 1, status: "done" }));
    await areas.markRemoved("app", 1);
    await areas.markHomeLeft("app", 2);
    expect(await removeLead(deps(), "app")).toMatchObject({ ok: false, code: 404, error: "no lead has this name" });
    expect(patches).toEqual([]);
    expect(log).toEqual([]);
    expect(addLead).not.toHaveBeenCalled();
  });

  it("runs the steps in order", async () => {
    put(
      rec("lead-app", { kind: "lead", area: "app", status: "running", hookToken: "old-token" }),
      rec("w-idle", { spawnedBy: "lead-app", status: "idle" }),
      rec("w-done", { spawnedBy: "lead-app", status: "done" }),
      rec("w-closed", { spawnedBy: "lead-app", status: "done", closedAt: 100 }),
      rec("w-other", { spawnedBy: "lead-web", status: "idle" }),
    );
    has.add("lead-app");
    reminders = [
      reminder("r1", "w-idle", "open"), reminder("r2", "w-closed", "delivering"), reminder("r3", "lead-app", "open"),
      reminder("r4", "w-idle", "delivered"), reminder("r5", "w-other", "open"),
    ];
    const r = await removeLead(deps(), "app");
    expect(r).toEqual({ ok: true, closed: ["w-idle", "w-done"], left: [] });

    // Step 2: one patch of the lead's record, with a new token.
    const leadPatches = patches.filter((p) => p.id === "lead-app");
    expect(leadPatches).toHaveLength(1);
    expect(leadPatches[0].fields).toMatchObject({ removedAt: 5000, closedAt: 5000, status: "done" });
    const lead = records.get("lead-app")!;
    expect(lead).toMatchObject({ removedAt: 5000, closedAt: 5000, status: "done" });
    expect(typeof lead.hookToken).toBe("string");
    expect(lead.hookToken).not.toBe("old-token");
    expect(lead.hookToken.length).toBeGreaterThanOrEqual(32);
    // Step 3: the area is removed.
    expect((await areas.removed()).map((a) => [a.area, a.removedAt])).toEqual([["app", 5000]]);
    expect(await areas.read()).toEqual({});
    // Steps 4-5: the runtime stops, the session ends quietly.
    expect(stop).toHaveBeenCalledWith("lead-app");
    expect(quiet.has("lead-app")).toBe(true);
    // Step 6: the idle workers are closed; a closed worker and another lead's worker do not change.
    expect(records.get("w-idle")).toMatchObject({ closedAt: expect.any(Number), status: "done" });
    expect(records.get("w-done")).toMatchObject({ closedAt: expect.any(Number), status: "done" });
    expect(records.get("w-closed")!.closedAt).toBe(100);
    expect(records.get("w-other")!.closedAt).toBeUndefined();
    expect(emit).toHaveBeenCalledWith({ type: "agent-status", agentId: "w-idle", status: "done" });
    // Step 7: the workers' open reminders are cancelled; the lead's own and a final one stay.
    const state = Object.fromEntries(reminders.map((x) => [x.id, x.state]));
    expect(state).toEqual({ r1: "cancelled", r2: "cancelled", r3: "open", r4: "delivered", r5: "open" });
    expect(reminders[0]).toMatchObject({ cancelledAt: 5000, cancelledBy: "user", updatedAt: 5000 });
    // Step 8: one event.
    expect(addLead).toHaveBeenCalledTimes(1);
    expect(addLead).toHaveBeenCalledWith("lead-removed", "app", "lead-app");

    expect(log).toEqual([
      "patch lead-app", "mark app", "stop lead-app", "kill lead-app",
      "patch w-idle", "kill w-idle", "patch w-done", "kill w-done",
      "reminders", "lead-removed app",
    ]);
  });

  it("the kill goes through the host seam", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }), rec("w-idle", { spawnedBy: "lead-app", status: "idle" }));
    has.add("lead-app");
    const host = fakeHost(["lead-app", "w-idle"], true);
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(host.kill).toHaveBeenCalledTimes(2);
    expect(host.kill).toHaveBeenNthCalledWith(1, "lead-app");
    expect(host.kill).toHaveBeenNthCalledWith(2, "w-idle");
    expect(kill).not.toHaveBeenCalled();
    expect(quiet.has("lead-app")).toBe(true);
  });

  it("a session that is not attached adds no quiet id but the kill still runs", async () => {
    // has() is false: no exit event comes, so a quiet id would stay. The kill also ends a
    // dtach session that lives but is not attached here (terminal.ts kill).
    put(rec("lead-app", { kind: "lead", area: "app", status: "idle" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(quiet.size).toBe(0);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith("lead-app");
    // A host that owns the lead and has no live program: the kill goes to the host only.
    await restoreLead(deps(), "app");
    kill.mockClear();
    const host = fakeHost(["lead-app"], false);
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(host.kill).toHaveBeenCalledTimes(1);
    expect(host.kill).toHaveBeenCalledWith("lead-app");
    expect(kill).not.toHaveBeenCalled();
    expect(quiet.size).toBe(0);
  });

  it("a repeat after a stop between the record and the area takes the time of now, not the record's", async () => {
    // A stop after step 2: the record has the mark, the area does not. The old record time would
    // give the delete no keep time; the area gets now, and the record follows it.
    put(rec("lead-app", { kind: "lead", area: "app", status: "done", removedAt: 1000, closedAt: 1000, hookToken: "t2" }));
    now = 9000;
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(records.get("lead-app")).toMatchObject({ removedAt: 9000, closedAt: 1000 });
    expect((await areas.removed()).map((a) => [a.area, a.removedAt])).toEqual([["app", 9000]]);
    // And again, with the area removed: the area mark's own time stays, one more event.
    now = 12000;
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(records.get("lead-app")).toMatchObject({ removedAt: 9000, closedAt: 1000 });
    expect((await areas.removed()).map((a) => a.removedAt)).toEqual([9000]);
    expect(addLead).toHaveBeenCalledTimes(2);
  });

  it("a worker that the lead starts after the count is closed too", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }), rec("w-idle", { spawnedBy: "lead-app", status: "idle" }));
    has.add("lead-app");
    const d = deps();
    // The lead's turn starts a worker after step 1 and before the kill.
    const stopFirst = d.runtimes.stop;
    d.runtimes.stop = (id) => { put(rec("w-late", { spawnedBy: "lead-app", status: "running" })); return stopFirst(id); };
    const r = await removeLead(d, "app");
    expect(r).toEqual({ ok: true, closed: ["w-idle", "w-late"], left: [] });
    expect(records.get("w-late")).toMatchObject({ closedAt: expect.any(Number), status: "done" });
    expect(kill).toHaveBeenCalledWith("w-late");
    expect(emit).toHaveBeenCalledWith({ type: "agent-status", agentId: "w-late", status: "done" });
  });

  it("a late worker that does not close is named in the result", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }));
    const d = deps();
    const stopFirst = d.runtimes.stop;
    d.runtimes.stop = (id) => { put(rec("w-late", { spawnedBy: "lead-app", status: "running" })); return stopFirst(id); };
    const patchFirst = d.store.patch;
    d.store.patch = async (id, fields) => {
      if (id === "w-late") throw new Error("disk full");
      return patchFirst(id, fields);
    };
    const r = await removeLead(d, "app");
    expect(r).toEqual({ ok: true, closed: [], left: ["w-late"] });
    // The removal itself is done: the lead is removed and the event is there.
    expect(records.get("lead-app")).toMatchObject({ removedAt: 5000, status: "done" });
    expect((await areas.removed()).map((a) => a.area)).toEqual(["app"]);
    expect(addLead).toHaveBeenCalledWith("lead-removed", "app", "lead-app");
  });

  it("a lead with no record can be removed and restored", async () => {
    expect(await removeLead(deps(), "app")).toEqual({ ok: true, closed: [], left: [] });
    expect(patches).toEqual([]);
    expect((await areas.removed()).map((a) => a.area)).toEqual(["app"]);
    expect(addLead).toHaveBeenCalledWith("lead-removed", "app", "lead-app");
    expect(await restoreLead(deps(), "app")).toEqual({ ok: true, id: "lead-app" });
    expect(await areas.removed()).toEqual([]);
    expect(ensure).toHaveBeenCalledWith("lead-app", { starting: true, recordExists: false });
    expect(ensureLead).toHaveBeenCalledWith("app");
  });
});

describe("restoreLead", () => {
  it("clears both marks and starts the lead; closed workers stay closed", async () => {
    put(
      rec("lead-app", { kind: "lead", area: "app", status: "running" }),
      rec("w-idle", { spawnedBy: "lead-app", status: "idle" }),
    );
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    patches = [];
    log = [];
    addLead.mockClear();
    const r = await restoreLead(deps(), "app");
    expect(r).toEqual({ ok: true, id: "lead-app" });
    expect(await areas.removed()).toEqual([]);
    expect(Object.keys(await areas.read())).toEqual(["app"]);
    expect(patches).toEqual([{ id: "lead-app", fields: { removedAt: undefined, closedAt: undefined } }]);
    const lead = records.get("lead-app")!;
    expect(lead.removedAt).toBeUndefined();
    expect(lead.closedAt).toBeUndefined();
    expect(ensure).toHaveBeenCalledWith("lead-app", { starting: true, recordExists: true });
    expect(ensureLead).toHaveBeenCalledWith("app");
    expect(ensure.mock.invocationCallOrder[0]).toBeLessThan(ensureLead.mock.invocationCallOrder[0]);
    expect(addLead).toHaveBeenCalledTimes(1);
    expect(addLead).toHaveBeenCalledWith("lead-back", "app", "lead-app");
    expect(records.get("w-idle")!.closedAt).toEqual(expect.any(Number));
  });

  it("a restore that stops half way completes when it runs again", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    // The first restore stops at one of its writes (a crash): the next one completes.
    const d = deps();
    const patch = d.store.patch;
    d.store.patch = async () => { throw new Error("disk full"); };
    await expect(restoreLead(d, "app")).rejects.toThrow("disk full");
    expect(ensureLead).not.toHaveBeenCalled();
    d.store.patch = patch;
    expect(await restoreLead(d, "app")).toEqual({ ok: true, id: "lead-app" });
    expect(await areas.removed()).toEqual([]);
    expect(records.get("lead-app")!.removedAt).toBeUndefined();
    expect(records.get("lead-app")!.closedAt).toBeUndefined();
    expect(ensureLead).toHaveBeenCalledTimes(1);
  });

  it("restore after a failed delete clears the mark and starts the lead", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", status: "running" }));
    reminders = [reminder("r1", "lead-app", "open")];
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    // The day-7 delete fails at the home step (strong layout: the helper refuses).
    const homes = join(root, "homes");
    mkdirSync(join(homes, "leads", "app", "agent"), { recursive: true });
    writeFileSync(join(homes, "leads", "app", "agent", "a"), "x");
    const later = now + REMOVED_KEEP_MS;
    const lines: string[] = [];
    const removeRecord = vi.fn(async () => {});
    const done = await purgeRemovedLeads({
      areas, chiefDir: root, reminders: deps().reminders, remove: removeRecord, now: () => later, log: (s) => { lines.push(s); },
      env: { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001", AGENT_HOME_ROOT: homes },
      homeRemove: async () => { throw new Error("refused"); },
    });
    expect(done).toEqual([]);
    expect(lines).toEqual(["[leads] app: delete did not finish (refused)"]);
    expect(removeRecord).not.toHaveBeenCalled();
    expect(records.has("lead-app")).toBe(true);
    expect(existsSync(join(homes, "leads", "app", "agent", "a"))).toBe(true);
    expect(reminders[0].state).toBe("open");
    expect((await areas.removed()).map((a) => [a.area, a.deleteFailedAt])).toEqual([["app", later]]);

    ensure.mockClear();
    ensureLead.mockClear();
    expect(await restoreLead(deps(), "app")).toEqual({ ok: true, id: "lead-app" });
    expect(await areas.removed()).toEqual([]);
    expect((await areas.read()).app).toEqual({ repos: ["app"], leadId: "lead-app" });
    const raw = JSON.parse(readFileSync(join(root, "areas.json"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(raw.app).toEqual({ repos: ["app"], leadId: "lead-app" });
    expect(records.get("lead-app")!.removedAt).toBeUndefined();
    expect(ensure).toHaveBeenCalledWith("lead-app", { starting: true, recordExists: true });
    expect(ensureLead).toHaveBeenCalledWith("app");
  });

  it("restore refuses an entry with homeLeftAt", async () => {
    put(rec("lead-app", { kind: "lead", area: "app", removedAt: 1, closedAt: 1, status: "done" }));
    await areas.markRemoved("app", 1);
    await areas.markHomeLeft("app", 2);
    expect(await restoreLead(deps(), "app")).toMatchObject({ ok: false, code: 404, error: "no removed lead has this name" });
    expect(patches).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
    expect(ensureLead).not.toHaveBeenCalled();
    expect((await areas.removed())[0].homeLeftAt).toBe(2);
  });

  it("is 404 for a live area, an unknown area and a bad name", async () => {
    put(rec("lead-app", { kind: "lead", area: "app" }));
    for (const a of ["app", "nope", "../x"]) {
      expect(await restoreLead(deps(), a)).toMatchObject({ ok: false, code: 404 });
    }
    expect(patches).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
    expect(ensureLead).not.toHaveBeenCalled();
    expect(addLead).not.toHaveBeenCalled();
  });
});

describe("the leads-changed event", () => {
  const changed = (): number => emit.mock.calls.filter(([e]) => (e as { type: string }).type === "leads-changed").length;

  it("a removal sends one; a 409 and a 404 send none", async () => {
    put(rec("lead-app", { kind: "lead", area: "app" }), rec("w-run", { spawnedBy: "lead-app", status: "running" }));
    expect((await removeLead(deps(), "app")).ok).toBe(false);
    expect((await removeLead(deps(), "nope")).ok).toBe(false);
    expect(changed()).toBe(0);
    put(rec("w-run", { spawnedBy: "lead-app", status: "idle" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    expect(changed()).toBe(1);
    expect(emit).toHaveBeenLastCalledWith({ type: "leads-changed" });
  });

  it("a restore sends one; a 404 sends none", async () => {
    put(rec("lead-app", { kind: "lead", area: "app" }));
    expect((await restoreLead(deps(), "app")).ok).toBe(false);
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    emit.mockClear();
    expect((await restoreLead(deps(), "app")).ok).toBe(true);
    expect(changed()).toBe(1);
    expect((await restoreLead(deps(), "app")).ok).toBe(false);
    expect((await restoreLead(deps(), "nope")).ok).toBe(false);
    expect(changed()).toBe(1);
  });
});

describe("restoreLead and a false clearRemoved", () => {
  it("is 404 before the runtime and the start; the record keeps its marks", async () => {
    put(rec("lead-app", { kind: "lead", area: "app" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    emit.mockClear();
    addLead.mockClear();
    const d = deps();
    d.areas.clearRemoved = async () => false;
    expect(await restoreLead(d, "app")).toEqual({ ok: false, code: 404, error: "no removed lead has this name" });
    expect(ensure).not.toHaveBeenCalled();
    expect(ensureLead).not.toHaveBeenCalled();
    expect(addLead).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(records.get("lead-app")).toMatchObject({ removedAt: 5000, closedAt: 5000 });
    expect(await areas.isRemoved("app")).toBe(true);
  });
});

// The area lock (arealock.ts) between the purge and a restore. The gates hold the purge inside a
// step; no timers.
describe("a restore during the purge of the same area", () => {
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const turns = async () => { for (let i = 0; i < 20; i++) await new Promise<void>((r) => { setImmediate(r); }); };
  // The legacy layout: the steps are the console dir, the reminders, the record (the gate) and the entry.
  const purge = (removeRecord: (id: string) => Promise<void>) => purgeRemovedLeads({
    areas, chiefDir: root, env: {}, homeRemove: null, reminders: deps().reminders, remove: removeRecord,
    now: () => 5000 + REMOVED_KEEP_MS, log: () => {},
  });
  // The lead removed at 5000, and a purge that waits inside its record step. `fail` makes that step fail.
  const held = async (fail: boolean) => {
    put(rec("lead-app", { kind: "lead", area: "app" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    const entered = deferred(), gate = deferred();
    const run = purge(async (id) => {
      entered.resolve();
      await gate.promise;
      if (fail) throw new Error("busy");
      records.delete(id);
    });
    await entered.promise;
    // The restore's first read of the areas shows when it began.
    const d = deps();
    const began = vi.spyOn(d.areas, "removed");
    const restore = restoreLead(d, "app");
    await turns();
    expect(began).not.toHaveBeenCalled();
    gate.resolve();
    return { run, restore, began };
  };

  it("runs after the purge, and is 404 when the purge deleted the entry", async () => {
    const { run, restore, began } = await held(false);
    expect(await run).toEqual(["app"]);
    expect(await restore).toEqual({ ok: false, code: 404, error: "no removed lead has this name" });
    expect(began).toHaveBeenCalledTimes(1);
    expect(records.has("lead-app")).toBe(false);
    expect(await areas.removed()).toEqual([]);
    expect(await areas.read()).toEqual({});
    expect(ensure).not.toHaveBeenCalled();
    expect(ensureLead).not.toHaveBeenCalled();
  });

  it("runs after the purge, and brings the lead back when the purge stopped with a failure mark", async () => {
    const { run, restore } = await held(true);
    expect(await run).toEqual([]);
    expect(await restore).toEqual({ ok: true, id: "lead-app" });
    expect(await areas.removed()).toEqual([]);
    const raw = JSON.parse(readFileSync(join(root, "areas.json"), "utf8")) as Record<string, Record<string, unknown>>;
    expect(raw.app).toEqual({ repos: ["app"], leadId: "lead-app" });
    expect(records.get("lead-app")!.removedAt).toBeUndefined();
    expect(ensure).toHaveBeenCalledWith("lead-app", { starting: true, recordExists: true });
    expect(ensureLead).toHaveBeenCalledWith("app");
  });

  it("does not hold a restore of another area", async () => {
    await areas.set("web", { repos: ["web"], leadId: "lead-web" });
    put(rec("lead-web", { kind: "lead", area: "web" }));
    // Removed later than the purge's due time: the purge does not touch it.
    now = 6000;
    expect((await removeLead(deps(), "web")).ok).toBe(true);
    now = 5000;
    put(rec("lead-app", { kind: "lead", area: "app" }));
    expect((await removeLead(deps(), "app")).ok).toBe(true);
    const entered = deferred(), gate = deferred();
    const run = purge(async () => { entered.resolve(); await gate.promise; });
    await entered.promise;
    expect(await restoreLead(deps(), "web")).toEqual({ ok: true, id: "lead-web" });
    gate.resolve();
    expect(await run).toEqual(["app"]);
  });
});
