// server/chief/leads/purge.test.ts — the delete of a removed lead after REMOVED_KEEP_MS: a real
// AreaStore and real folders in a temp dir; the helper, the reminders and the record delete are fakes.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { persistentHomeRoot } from "../homes.js";
import type { Env } from "../paths.js";
import type { Reminder } from "../remind/store.js";
import { AreaStore, REMOVED_KEEP_MS } from "./areas.js";
import { leadHomeRemoveVia } from "../../agents/agentlogin.js";
import { purgeRemovedLeads, rmError, rmNoFollow, RM_ERROR_MAX, RM_LIMIT_MS } from "./purge.js";

// A seam in the real execFile: `before` runs with the cwd of the child just before it starts, so a
// test can change the folders between the open of the parent and the start of rm.
const child = vi.hoisted(() => ({ before: null as null | ((cwd: string) => void), cwds: [] as string[] }));
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const execFile = (...a: unknown[]) => {
    const cwd = String((a[2] as { cwd?: unknown } | undefined)?.cwd);
    child.cwds.push(cwd);
    child.before?.(cwd);
    return (real.execFile as (...x: unknown[]) => unknown)(...a);
  };
  return { ...real, execFile };
});

const HARDENED = {
  CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001",
};
const HOUR = 60 * 60 * 1000;
const NOW = 100 * REMOVED_KEEP_MS;

const reminder = (id: string, agentId: string, state: Reminder["state"]): Reminder => ({
  id, agentId, agentLabel: agentId, setBy: agentId, createdAt: 1, dueAt: 2, text: "x", state, attempts: 0, updatedAt: 1,
});
const file = (path: string, text = "x"): void => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

let root: string;
let chiefDir: string;
let homes: string;
let areas: AreaStore;
let reminders: Reminder[];
let log: string[];
let lines: string[];
let remove: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chief-purge-"));
  chiefDir = join(root, "chief");
  homes = join(root, "homes");
  mkdirSync(chiefDir);
  mkdirSync(homes);
  areas = new AreaStore(join(chiefDir, "areas.json"), { exists: async () => true });
  await areas.set("app", { repos: ["app"], leadId: "lead-app" });
  reminders = [];
  log = [];
  lines = [];
  remove = vi.fn(async (id: string) => { log.push(`remove ${id}`); });
});
afterEach(() => {
  child.before = null;
  child.cwds = [];
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const consoleDir = (area: string): string => join(chiefDir, "leads", area);
const homeDir = (area: string): string => join(homes, "leads", area);
const strongEnv = (): Env => ({ ...HARDENED, AGENT_HOME_ROOT: homes });

function deps(o: { env?: Env; homeRemove?: ((area: string) => Promise<void>) | null } = {}) {
  return {
    areas: {
      removed: () => areas.removed(),
      markDeleteFailed: (a: string, at: number, error: string) => areas.markDeleteFailed(a, at, error),
      markHomeLeft: async (a: string, at: number) => { log.push(`left ${a}`); return areas.markHomeLeft(a, at); },
      deleteEntry: async (a: string) => { log.push(`entry ${a}`); await areas.deleteEntry(a); },
    },
    chiefDir,
    env: o.env ?? {},
    homeRemove: o.homeRemove ?? null,
    reminders: {
      mutateAll: async (fn: (list: Reminder[]) => Reminder[] | null) => {
        log.push("reminders");
        const next = fn(reminders.map((r) => ({ ...r })));
        if (next) reminders = next;
      },
    },
    remove,
    now: () => NOW,
    log: (s: string) => { lines.push(s); },
  };
}
const rawEntry = (area: string): Record<string, unknown> | undefined =>
  (JSON.parse(readFileSync(join(chiefDir, "areas.json"), "utf8")) as Record<string, Record<string, unknown>>)[area];

describe("purgeRemovedLeads", () => {
  it("not due yet: nothing goes", async () => {
    await areas.markRemoved("app", NOW - HOUR);
    file(join(consoleDir("app"), "agent", "x"));
    reminders = [reminder("r1", "lead-app", "open")];
    const homeRemove = vi.fn(async () => {});
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual([]);
    expect(homeRemove).not.toHaveBeenCalled();
    expect(existsSync(join(consoleDir("app"), "agent", "x"))).toBe(true);
    expect(reminders[0].state).toBe("open");
    expect(remove).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(lines).toEqual([]);
    expect((await areas.removed()).map((a) => [a.area, a.deleteFailedAt])).toEqual([["app", undefined]]);
  });

  it("legacy layout: the console dir, the lead's reminders, the record and the entry go, in that order", async () => {
    await areas.set("web", { repos: ["web"], leadId: "lead-web" });
    await areas.set("ops", { repos: ["ops"], leadId: "lead-ops" });
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    await areas.markRemoved("web", NOW - REMOVED_KEEP_MS + 1);
    file(join(consoleDir("app"), "agent", "charter.md"));
    file(join(consoleDir("app"), "memory", "m", "notes.md"));
    file(join(consoleDir("web"), "agent", "charter.md"));
    file(join(consoleDir("ops"), "agent", "charter.md"));
    reminders = [
      reminder("r1", "lead-app", "open"), reminder("r2", "lead-app", "delivering"), reminder("r3", "lead-app", "delivered"),
      reminder("r4", "w-app", "open"), reminder("r5", "lead-web", "open"),
    ];
    const d = deps();
    const mutateAll = d.reminders.mutateAll;
    d.reminders.mutateAll = async (fn) => {
      log.push(`console dir ${existsSync(consoleDir("app")) ? "here" : "gone"}`);
      await mutateAll(fn);
    };
    remove.mockImplementation(async (id: string) => {
      log.push(`remove ${id}: r1 ${reminders[0].state}`);
    });

    expect(await purgeRemovedLeads(d)).toEqual(["app"]);
    expect(log).toEqual(["console dir gone", "reminders", "remove lead-app: r1 cancelled", "entry app"]);
    const state = Object.fromEntries(reminders.map((r) => [r.id, r.state]));
    expect(state).toEqual({ r1: "cancelled", r2: "cancelled", r3: "delivered", r4: "open", r5: "open" });
    expect(reminders[0]).toMatchObject({ cancelledAt: NOW, cancelledBy: "user", updatedAt: NOW });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(rawEntry("app")).toBeUndefined();
    // A lead that is not due and a live lead keep everything.
    expect((await areas.removed()).map((a) => a.area)).toEqual(["web"]);
    expect(Object.keys(await areas.read())).toEqual(["ops"]);
    expect(existsSync(join(consoleDir("web"), "agent", "charter.md"))).toBe(true);
    expect(existsSync(join(consoleDir("ops"), "agent", "charter.md"))).toBe(true);
    expect(existsSync(join(chiefDir, "leads"))).toBe(true);
    expect(lines).toEqual([]);
  });

  it("strong layout: the helper runs, then the console removes the rest", async () => {
    expect(persistentHomeRoot("lead", strongEnv())).toBe(homes);
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS - HOUR);
    file(join(homeDir("app"), "agent", "a"));
    file(join(homeDir("app"), "memory", "m", "x"));
    file(join(homeDir("app"), "agent", "console-file"));
    file(join(consoleDir("app"), "agent", "report.md"));
    file(join(homeDir("web"), "agent", "a"));
    const homeRemove = vi.fn(async (area: string) => {
      log.push(`helper ${area}: home ${existsSync(homeDir(area)) ? "here" : "gone"}`);
      // The helper deletes the agent's files only; the console's file stays for the console.
      rmSync(join(homeDir(area), "agent", "a"));
      rmSync(join(homeDir(area), "memory", "m"), { recursive: true });
    });
    const d = deps({ env: strongEnv(), homeRemove });
    const mutateAll = d.reminders.mutateAll;
    d.reminders.mutateAll = async (fn) => {
      log.push(`home ${existsSync(homeDir("app")) ? "here" : "gone"}, console dir ${existsSync(consoleDir("app")) ? "here" : "gone"}`);
      await mutateAll(fn);
    };

    expect(await purgeRemovedLeads(d)).toEqual(["app"]);
    expect(homeRemove).toHaveBeenCalledTimes(1);
    expect(homeRemove).toHaveBeenCalledWith("app");
    expect(log).toEqual(["helper app: home here", "home gone, console dir gone", "reminders", "remove lead-app", "entry app"]);
    expect(existsSync(join(homes, "leads"))).toBe(true);
    expect(existsSync(join(homeDir("web"), "agent", "a"))).toBe(true);
    expect(rawEntry("app")).toBeUndefined();
  });

  it("the helper fails: the entry stays with the failure mark", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    file(join(homeDir("app"), "agent", "a"));
    file(join(consoleDir("app"), "agent", "report.md"));
    reminders = [reminder("r1", "lead-app", "open")];
    const failing = vi.fn(async () => { throw new Error("home-remove refused"); });

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: failing }))).toEqual([]);
    expect(failing).toHaveBeenCalledWith("app");
    expect(lines).toEqual(["[leads] app: delete did not finish (home-remove refused)"]);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
    expect(existsSync(join(consoleDir("app"), "agent", "report.md"))).toBe(true);
    expect(reminders[0].state).toBe("open");
    expect(remove).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(await areas.removed()).toEqual([
      expect.objectContaining({ area: "app", removedAt: NOW - REMOVED_KEEP_MS, deleteFailedAt: NOW }),
    ]);
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW, deleteError: "home-remove refused" });

    // The next run with a working helper ends the work.
    lines = [];
    const working = vi.fn(async (area: string) => { rmSync(join(homeDir(area), "agent", "a")); });
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: working }))).toEqual(["app"]);
    expect(existsSync(homeDir("app"))).toBe(false);
    expect(existsSync(consoleDir("app"))).toBe(false);
    expect(reminders[0]).toMatchObject({ state: "cancelled", cancelledBy: "user" });
    expect(remove).toHaveBeenCalledWith("lead-app");
    expect(rawEntry("app")).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("no helper under strong protection is a failure, not a skip", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    file(join(homeDir("app"), "agent", "a"));
    file(join(consoleDir("app"), "agent", "report.md"));

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: null }))).toEqual([]);
    expect(lines).toEqual(["[leads] app: delete did not finish (no helper)"]);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
    expect(existsSync(join(consoleDir("app"), "agent", "report.md"))).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW, deleteError: "no helper" });
  });

  it("a run again after a failure at the console dir does not ask the helper for a home that is gone", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    file(join(homeDir("app"), "agent", "a"));
    // The console's leads folder is a link: the console dir step refuses it.
    const real = join(root, "real-leads");
    file(join(real, "app", "agent", "report.md"));
    symlinkSync(real, join(chiefDir, "leads"));
    const homeRemove = vi.fn(async (area: string) => { rmSync(join(homeDir(area), "agent", "a")); });

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual([]);
    expect(homeRemove).toHaveBeenCalledTimes(1);
    expect(existsSync(homeDir("app"))).toBe(false);
    expect(existsSync(join(real, "app", "agent", "report.md"))).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[leads\] app: delete did not finish \(.+\)$/);
    expect(remove).not.toHaveBeenCalled();
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW });

    rmSync(join(chiefDir, "leads"));
    lines = [];
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual(["app"]);
    expect(homeRemove).toHaveBeenCalledTimes(1);
    expect(existsSync(join(real, "app", "agent", "report.md"))).toBe(true);
    expect(rawEntry("app")).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it("a lead brought back during the delete keeps its record, its reminders and its entry", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    file(join(homeDir("app"), "agent", "a"));
    file(join(consoleDir("app"), "agent", "report.md"));
    reminders = [reminder("r1", "lead-app", "open")];
    const homeRemove = vi.fn(async (area: string) => {
      rmSync(join(homeDir(area), "agent", "a"));
      await areas.clearRemoved(area);
    });

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual([]);
    expect(existsSync(join(consoleDir("app"), "agent", "report.md"))).toBe(true);
    expect(reminders[0].state).toBe("open");
    expect(remove).not.toHaveBeenCalled();
    expect(log).toEqual([]);
    expect(lines).toEqual(["[leads] app: delete did not finish (the lead was brought back)"]);
    expect(rawEntry("app")).toEqual({ repos: ["app"], leadId: "lead-app" });
  });

  it("one area that fails does not stop the next one", async () => {
    await areas.set("web", { repos: ["web"], leadId: "lead-web" });
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS - 2);
    await areas.markRemoved("web", NOW - REMOVED_KEEP_MS - 1);
    file(join(homeDir("app"), "agent", "a"));
    file(join(homeDir("web"), "agent", "a"));
    const homeRemove = vi.fn(async (area: string) => {
      if (area === "app") throw new Error("busy");
      rmSync(join(homeDir(area), "agent", "a"));
    });

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual(["web"]);
    expect(lines).toEqual(["[leads] app: delete did not finish (busy)"]);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
    expect(existsSync(homeDir("web"))).toBe(false);
    expect(remove.mock.calls).toEqual([["lead-web"]]);
    expect((await areas.removed()).map((a) => [a.area, a.deleteFailedAt])).toEqual([["app", NOW]]);
  });
});

describe("an old helper (no home-remove)", () => {
  const OLD = "choibot-agent-exec: unknown verb: home-remove";
  const LINE = "[leads] app: records deleted; the home stays (the helper has no home-remove)";
  const oldHelper = (msg = OLD) => vi.fn(async () => { throw new Error(msg); });
  const seedHome = (): void => {
    file(join(homeDir("app"), "agent", "a"));
    file(join(homeDir("app"), "memory", "m", "x"));
    file(join(consoleDir("app"), "agent", "report.md"));
  };

  it("an old helper: the records go, the home stays, one line", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    reminders = [reminder("r1", "lead-app", "open")];
    const homeRemove = oldHelper();

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual([]);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
    expect(existsSync(join(homeDir("app"), "memory", "m", "x"))).toBe(true);
    expect(existsSync(consoleDir("app"))).toBe(false);
    expect(reminders[0].state).toBe("cancelled");
    expect(remove.mock.calls).toEqual([["lead-app"]]);
    expect(log).toEqual(["reminders", "remove lead-app", "left app"]);
    expect(rawEntry("app")).toMatchObject({ removedAt: NOW - REMOVED_KEEP_MS, homeLeftAt: NOW });
    expect(rawEntry("app")).not.toHaveProperty("deleteFailedAt");
    expect(rawEntry("app")).not.toHaveProperty("deleteError");
    expect(lines).toEqual([LINE]);
  });

  it("an old helper and no removed entry at the last step: no line that the home stays", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    const d = deps({ env: strongEnv(), homeRemove: oldHelper() });
    d.areas.markHomeLeft = async (a: string) => { log.push(`left ${a}`); return false; };

    expect(await purgeRemovedLeads(d)).toEqual([]);
    expect(log).toEqual(["reminders", "remove lead-app", "left app"]);
    expect(lines).toEqual(["[leads] app: delete did not finish (the lead was brought back)"]);
  });

  it("an old helper after a failure mark: the mark goes", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    await areas.markDeleteFailed("app", NOW - HOUR, "busy");
    seedHome();
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }))).toEqual([]);
    expect(rawEntry("app")).toMatchObject({ homeLeftAt: NOW });
    expect(rawEntry("app")).not.toHaveProperty("deleteFailedAt");
    expect(rawEntry("app")).not.toHaveProperty("deleteError");
  });

  it("the next hour with the old helper again: no line, no write, no second remove", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }));
    lines = [];
    log = [];
    remove.mockClear();
    const before = readFileSync(join(chiefDir, "areas.json"), "utf8");
    const homeRemove = oldHelper();

    expect(await purgeRemovedLeads({ ...deps({ env: strongEnv(), homeRemove }), now: () => NOW + HOUR })).toEqual([]);
    expect(homeRemove).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([]);
    expect(log).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
    expect(readFileSync(join(chiefDir, "areas.json"), "utf8")).toBe(before);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
  });

  it("the next hour with a working helper: the home goes, then the entry", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }));
    lines = [];
    log = [];
    remove.mockClear();
    const working = vi.fn(async (area: string) => { rmSync(join(homeDir(area), "agent", "a")); });

    expect(await purgeRemovedLeads({ ...deps({ env: strongEnv(), homeRemove: working }), now: () => NOW + HOUR })).toEqual(["app"]);
    expect(existsSync(homeDir("app"))).toBe(false);
    expect(rawEntry("app")).toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
    expect(log).toEqual(["entry app"]);
    expect(lines).toEqual([]);
  });

  it("homeLeftAt and another failure: today's failure path", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }));
    lines = [];

    expect(await purgeRemovedLeads({ ...deps({ env: strongEnv(), homeRemove: oldHelper("home-remove refused") }), now: () => NOW + HOUR })).toEqual([]);
    expect(lines).toEqual(["[leads] app: delete did not finish (home-remove refused)"]);
    expect(rawEntry("app")).toMatchObject({ homeLeftAt: NOW, deleteFailedAt: NOW + HOUR, deleteError: "home-remove refused" });
  });

  it("left, then another failure, then the old helper again: the failure marks go, no line", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }));
    await purgeRemovedLeads({ ...deps({ env: strongEnv(), homeRemove: oldHelper("busy") }), now: () => NOW + HOUR });
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW + HOUR, deleteError: "busy" });
    lines = [];
    expect(await purgeRemovedLeads({ ...deps({ env: strongEnv(), homeRemove: oldHelper() }), now: () => NOW + 2 * HOUR })).toEqual([]);
    expect(rawEntry("app")).toMatchObject({ homeLeftAt: NOW });
    expect(rawEntry("app")).not.toHaveProperty("deleteFailedAt");
    expect(rawEntry("app")).not.toHaveProperty("deleteError");
    expect(lines).toEqual([]);
  });

  it("the public helper name counts too", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper("choibot-agent-exec: unknown verb: home-remove") }));
    expect(lines).toEqual([LINE]);
    expect(rawEntry("app")).toMatchObject({ homeLeftAt: NOW });
  });

  it("a line that is not unknown verb is a failure", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    const msg = "choibot-agent-exec: verb refused for the persistent agents' account: home-remove";
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper(msg) }))).toEqual([]);
    expect(lines).toEqual([`[leads] app: delete did not finish (${msg})`]);
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW, deleteError: msg });
    expect(rawEntry("app")).not.toHaveProperty("homeLeftAt");
    expect(existsSync(consoleDir("app"))).toBe(true);
    expect(remove).not.toHaveBeenCalled();
  });

  it("a failure after the old-helper step keeps the failure path", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    remove.mockRejectedValueOnce(new Error("record busy"));
    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove: oldHelper() }))).toEqual([]);
    expect(lines).toEqual(["[leads] app: delete did not finish (record busy)"]);
    expect(rawEntry("app")).toMatchObject({ deleteFailedAt: NOW, deleteError: "record busy" });
    expect(rawEntry("app")).not.toHaveProperty("homeLeftAt");
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
  });

  it("with the fake helper end to end: the old helper's exit 2 and stderr", async () => {
    await areas.markRemoved("app", NOW - REMOVED_KEEP_MS);
    seedHome();
    const fakeRun = ((_b: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string, err: string) => void) =>
      cb(Object.assign(new Error("Command failed"), { code: 2 }), "", `${OLD}\n`)) as never;
    const x = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
    const homeRemove = leadHomeRemoveVia(x, fakeRun);

    expect(await purgeRemovedLeads(deps({ env: strongEnv(), homeRemove }))).toEqual([]);
    expect(lines).toEqual([LINE]);
    expect(existsSync(join(homeDir("app"), "agent", "a"))).toBe(true);
    expect(rawEntry("app")).toMatchObject({ homeLeftAt: NOW });
  });
});

describe("rmNoFollow", () => {
  it("removes a link, not its target", async () => {
    const parent = join(root, "leads");
    file(join(root, "target", "keep"));
    mkdirSync(parent);
    symlinkSync(join(root, "target"), join(parent, "app"));
    await rmNoFollow(parent, "app");
    expect(existsSync(join(parent, "app"))).toBe(false);
    expect(readFileSync(join(root, "target", "keep"), "utf8")).toBe("x");
  });

  it("does not follow a link inside", async () => {
    const parent = join(root, "leads");
    file(join(root, "outside", "f"));
    file(join(root, "outside-dir", "g"));
    file(join(parent, "app", "agent", "own"));
    symlinkSync(join(root, "outside", "f"), join(parent, "app", "agent", "x"));
    symlinkSync(join(root, "outside-dir"), join(parent, "app", "agent", "d"));
    await rmNoFollow(parent, "app");
    expect(existsSync(join(parent, "app"))).toBe(false);
    expect(existsSync(parent)).toBe(true);
    expect(readFileSync(join(root, "outside", "f"), "utf8")).toBe("x");
    expect(readFileSync(join(root, "outside-dir", "g"), "utf8")).toBe("x");
  });

  it("refuses a linked parent and a name that is not one plain part", async () => {
    const real = join(root, "real");
    file(join(real, "app", "f"));
    symlinkSync(real, join(root, "leads"));
    await expect(rmNoFollow(join(root, "leads"), "app")).rejects.toThrow();
    expect(existsSync(join(real, "app", "f"))).toBe(true);
    for (const name of ["", ".", "..", "a/b", "a\0b"]) {
      await expect(rmNoFollow(real, name), JSON.stringify(name)).rejects.toThrow();
    }
    expect(existsSync(join(real, "app", "f"))).toBe(true);
  });

  it("runs rm in the open parent, so a swap of the parent for a link after the open does not move the delete", async () => {
    const parent = join(root, "leads");
    file(join(parent, "app", "agent", "own"));
    file(join(root, "other", "app", "keep"));
    child.before = () => {
      // The parent goes away and a link to another folder takes its name.
      renameSync(parent, join(root, "moved"));
      symlinkSync(join(root, "other"), parent);
    };
    await rmNoFollow(parent, "app");
    expect(child.cwds).toHaveLength(1);
    expect(child.cwds[0]).toMatch(new RegExp(`^/proc/${process.pid}/fd/\\d+$`));
    // The folder that was open loses the entry; the folder behind the link keeps its own.
    expect(existsSync(join(root, "moved", "app"))).toBe(false);
    expect(readFileSync(join(root, "other", "app", "keep"), "utf8")).toBe("x");
  });

  it("refuses a parent of another owner, and changes nothing", async () => {
    const parent = join(root, "leads");
    file(join(parent, "app", "f"));
    vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
    await expect(rmNoFollow(parent, "app")).rejects.toThrow(`${parent} is owned by uid`);
    vi.restoreAllMocks();
    expect(readFileSync(join(parent, "app", "f"), "utf8")).toBe("x");
    expect(child.cwds).toEqual([]);
  });

  it("is done when the entry or the parent is not there", async () => {
    mkdirSync(join(root, "leads"));
    await expect(rmNoFollow(join(root, "leads"), "app")).resolves.toBeUndefined();
    await expect(rmNoFollow(join(root, "none"), "app")).resolves.toBeUndefined();
  });

  it("removes a plain file", async () => {
    file(join(root, "leads", "app"));
    await rmNoFollow(join(root, "leads"), "app");
    expect(existsSync(join(root, "leads", "app"))).toBe(false);
  });

  // A real rm that fails for each file of a folder it cannot write: its stderr is longer than the cap.
  it.skipIf(process.getuid?.() === 0)("a failing rm gives the first RM_ERROR_MAX characters of its stderr", async () => {
    const locked = join(root, "leads", "app", "locked");
    for (let i = 0; i < 20; i++) file(join(locked, `${"f".repeat(80)}-${i}`));
    chmodSync(locked, 0o555);
    try {
      const err = await rmNoFollow(join(root, "leads"), "app").then(() => null, (e: Error) => e);
      expect(err?.message).toMatch(/^rm: cannot remove/);
      expect(err?.message).toHaveLength(RM_ERROR_MAX);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});

describe("rmError", () => {
  const err = (o: Record<string, unknown>) => Object.assign(new Error("Command failed: rm"), o);
  it("caps the stderr, and gives the message when stderr is empty", () => {
    expect(rmError(err({ code: 1 }), "x".repeat(2000))).toBe("x".repeat(RM_ERROR_MAX));
    expect(rmError(err({ code: 1 }), "  \n")).toBe("Command failed: rm");
  });
  it("a kill at the time limit says so; a kill for too much output does not", () => {
    expect(rmError(err({ killed: true, signal: "SIGKILL" }), "")).toBe(`rm: time limit (${RM_LIMIT_MS / 1000} s)`);
    expect(rmError(err({ killed: true, code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }), "rm: a")).toBe("rm: a");
  });
});
