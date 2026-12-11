// server/svc/manager.test.ts — the life of a service: who may start one, what a stop, a failure
// and a restart of the server or of the console do, and what the page and the Queue get.
// No test calls the real systemctl, journalctl or sudo: SvcCtl gets the fake user manager
// (testdata/fake-user-manager.ts), and every folder (units, cgroups, store, queue, data) is in a
// temp folder. The console's calls of the helper of strong protection have their own file
// (helper-run.test.ts).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueStore } from "../chief/queue/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { OLD_NAMES } from "../names.mjs";
import { JOURNAL_MAX_BYTES, SvcCtl } from "./control.js";
import type { SvcHelper } from "./helper.js";
import { AGENT_RESTART_MS, SvcManager, SvcRefused } from "./manager.js";
import { packDir } from "./pack.js";
import { MAX_SERVICES } from "./rules.mjs";
import { SvcError, SvcStore } from "./store.js";
import { FakeUserManager } from "./testdata/fake-user-manager.js";
import { commandLine, failedTitle, reasonLine, SERVICE_CLOSED, startTitle } from "./ticket.js";

const N = OLD_NAMES;
const UID = process.getuid!();
// The folder that holds the temp folder of each test, by its real path.
const TMP_ROOT = realpathSync("/tmp");

let tmp = "";
let root = "";
let unitDir = "";
let cgroupRoot = "";
let dataRoot = "";
let src = "";
let clock = 0;
let store: SvcStore;
let queue: QueueStore;
let fake: FakeUserManager;
let ctl: SvcCtl;
let mgr: SvcManager;

// A manager on the folders of the test: the first one, or the next one after "the console starts again".
function manager(o: { helper?: SvcHelper | null; watchMs?: number; log?: (s: string) => void; agentTitle?: (id: string) => Promise<string> } = {}): SvcManager {
  const helper = o.helper ?? null;
  return new SvcManager({
    store, ctl, queue, helper,
    units: helper
      ? { strong: { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 }, basic: null }
      : { strong: null, basic: { node: "/usr/bin/node", repoDir: "/opt/app", root } },
    slice: { memMb: 512, cpuPercent: 100 },
    dataRoot,
    ...(o.agentTitle ? { agentTitle: o.agentTitle } : {}),
    now: () => new Date(clock),
    wait: async () => fake.tick(),
    watchMs: o.watchMs ?? 0,
    log: o.log ?? (() => {}),
  });
}

beforeEach(() => {
  tmp = mkdtempSync(join(TMP_ROOT, "svc-mgr-"));
  root = join(tmp, "services");
  unitDir = join(tmp, "units");
  cgroupRoot = join(tmp, "cgroup");
  dataRoot = join(tmp, "data");
  src = join(tmp, "src");
  mkdirSync(root, { mode: 0o750 });
  chmodSync(root, 0o750);
  mkdirSync(src);
  writeFileSync(join(src, "bot.py"), "print(1)\n");
  clock = Date.UTC(2026, 11, 2, 9, 0, 0);
  store = new SvcStore(root);
  store.ensureLayout();
  queue = new QueueStore(join(tmp, "queue"));
  fake = new FakeUserManager({ unitDir, cgroupRoot, n: N, uid: UID, now: () => clock });
  ctl = new SvcCtl({ run: fake.run, unitDir, cgroupRoot, n: N });
  mgr = manager();
});
afterEach(() => {
  vi.restoreAllMocks();
  // Only the folder that this test made, where it made it.
  expect(dirname(tmp)).toBe(TMP_ROOT);
  expect(basename(tmp).startsWith("svc-mgr-")).toBe(true);
  rmSync(tmp, { recursive: true, force: true });
});

const ask = (name = "web", o: { update?: boolean; about?: string; dir?: string } = {}, m: SvcManager = mgr) =>
  m.propose({ name, dir: o.dir ?? src, about: o.about ?? "prints prices", argv: ["python3", "bot.py"], settings: { MODE: "fast" }, update: o.update ?? false }, "agent-1");

// The person's Start of a new proposal.
async function started(name = "web"): Promise<void> {
  const { id } = await ask(name);
  await mgr.start(id, store.proposal(id)!.sha256);
}

// Five ends of the program in a row: the start limit makes the unit "failed".
function crashToFailed(name = "web"): void {
  for (let i = 0; i < 5; i++) fake.crash(name);
  expect(fake.state(name).active).toBe("failed");
}

const tickets = async (what?: "start" | "failed"): Promise<QueueItem[]> =>
  (await queue.list()).filter((i) => i.kind === "service" && (what === undefined || i.service?.what === what));
const openTickets = async (what?: "start" | "failed"): Promise<QueueItem[]> => (await tickets(what)).filter((i) => i.status === "open");

async function refused(p: Promise<unknown>, code: string): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(SvcRefused);
  expect((err as SvcRefused).code).toBe(code);
  expect((err as SvcRefused).status).toBe(409);
}

const until = async (pred: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(pred()).toBe(true);
};

const STARTERS = ["enable", "start", "restart", "try-restart", "reset-failed"];
const starterCalls = (): string[] => fake.calls.filter((c) => STARTERS.includes(c.split(" ")[0]));

describe("the texts of a service ticket", () => {
  it("gives the titles and the reason lines", () => {
    expect(startTitle("web", false)).toBe("Start a service: web");
    expect(startTitle("web", true)).toBe("Update a service: web");
    expect(failedTitle("web")).toBe("Service failed: web");
    expect(reasonLine({ reason: "start-limit" })).toBe("It stopped 5 times in 10 minutes");
    expect(reasonLine({ reason: "oom" })).toBe("Out of memory");
    expect(reasonLine({ reason: "exit", code: 3 })).toBe("It ended with code 3");
    expect(reasonLine({ reason: "signal", code: 9 })).toBe("It ended with signal 9");
    expect(reasonLine({ reason: "down" })).toBe("It is not running");
  });

  it("gives a command that has one reading: an argument with a space or a mark of the line is in quotes", () => {
    expect(commandLine(["node", "server.mjs", "--port", "8080"])).toBe("node server.mjs --port 8080");
    expect(commandLine(["sh", "-c", "rm a b"])).toBe('sh -c "rm a b"');
    expect(commandLine(["echo", "a  b", "", " "])).toBe('echo "a  b" "" " "');
    expect(commandLine(["echo", 'a"b', "it's", "a\\b", "x · 1 MB"])).toBe('echo "a\\"b" "it\'s" "a\\\\b" "x · 1 MB"');
    expect(commandLine(["echo", "a b"])).not.toBe(commandLine(["echo", "a", "b"]));
    expect(commandLine(["echo", '"a', 'b"'])).not.toBe(commandLine(["echo", "a b"]));
    expect(commandLine([])).toBe("");
  });
});

describe("SvcCtl", () => {
  it("reads the state of a unit", async () => {
    await started();
    const u = await ctl.show("web");
    expect(u).toMatchObject({ active: "active", sub: "running", result: "success", restarts: 0, enabled: true, cgroup: ctl.cgroup("web") });
    expect(u.since).toBe(new Date(clock).toISOString());
    fake.crash("web", { signal: 15, hold: true });
    expect(await ctl.show("web")).toMatchObject({ active: "activating", sub: "auto-restart", result: "signal", restarts: 1, exitSignal: 15 });
  });

  it("reads and writes only the cgroup of a service", () => {
    const other = join("/user.slice", `user-${UID}.slice`, "other.service");
    mkdirSync(join(cgroupRoot, other), { recursive: true });
    writeFileSync(join(cgroupRoot, other, "cgroup.kill"), "");
    expect(() => ctl.populated(other)).toThrow(/not the cgroup of a service/);
    expect(() => ctl.killCgroup(other)).toThrow(/not the cgroup of a service/);
    expect(() => ctl.killCgroup(`${ctl.cgroup("web")}/../other.service`)).toThrow(/not the cgroup of a service/);
    expect(readFileSync(join(cgroupRoot, other, "cgroup.kill"), "utf8")).toBe("");
    // A cgroup that is not there has no process, and no file is made for it.
    expect(ctl.populated(ctl.cgroup("web"))).toBe(false);
    expect(ctl.killCgroup(ctl.cgroup("web"))).toBe(false);
    expect(existsSync(join(cgroupRoot, ctl.cgroup("web")))).toBe(false);
  });
});

describe("SvcManager: a proposal and its ticket", () => {
  it("makes one ticket with what the person approves, and Start closes it", async () => {
    const { id, ticketId } = await ask("web");
    const p = store.proposal(id)!;
    expect(p.ticketId).toBe(ticketId);
    const [t] = await tickets();
    expect(t).toMatchObject({
      id: ticketId, kind: "service", status: "open", agentId: "console", title: "Start a service: web", body: "",
      service: {
        what: "start", name: "web", proposalId: id, sha256: p.sha256, update: false, argv: ["python3", "bot.py"], memoryMb: 256,
        about: "prints prices", files: { count: 1, bytes: 9, list: ["bot.py"] }, settings: [["MODE", "fast"]], basic: true,
      },
    });
    expect(await mgr.list()).toMatchObject({ services: [], proposals: [{ id, name: "web", ticketId, update: false }], needsUpdate: false, basic: true });
    // Nothing runs before the person's Start.
    expect(starterCalls()).toEqual([]);
    await mgr.start(id, p.sha256);
    expect((await queue.get(ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.started });
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    expect(store.record("web")).toMatchObject({ desired: "running", pressAt: new Date(clock).toISOString() });
    expect((await mgr.list()).proposals).toEqual([]);
  });

  it("writes the unit, reloads, resets and then enables, in this order", async () => {
    await started();
    const calls = fake.calls.filter((c) => !c.startsWith("show "));
    expect(calls).toEqual(["daemon-reload", "reset-failed choibot-svc-web.service", "enable --now choibot-svc-web.service"]);
    expect(readFileSync(join(unitDir, "choibot-svc-web.service"), "utf8")).toContain("ExecStart=/usr/bin/node /opt/app/bin/svc-run.mjs ");
  });

  it("refuses a Start with another sha256, a bad id and an id that is gone", async () => {
    const { id, ticketId } = await ask();
    await refused(mgr.start(id, "0".repeat(64)), "CHANGED");
    expect(store.proposal(id)).not.toBeNull();
    expect((await queue.get(ticketId))!.status).toBe("open");
    await expect(mgr.start("../x", "0".repeat(64))).rejects.toMatchObject({ status: 400 });
    await expect(mgr.start("1700000000000-0123456789ab", "0".repeat(64))).rejects.toMatchObject({ status: 404 });
    expect(starterCalls()).toEqual([]);
    expect(store.records()).toEqual([]);
  });

  it("the ticket names the agent that proposed it: its title as plain text, or the start of its id", async () => {
    const agentOn = async (title: (id: string) => Promise<string>): Promise<unknown> => {
      const { ticketId } = await ask("web", {}, manager({ agentTitle: title }));
      return (await queue.get(ticketId))!.service?.agent;
    };
    expect(await agentOn(async (id) => `Price bot of ${id}`)).toBe("Price bot of agent-1");
    expect(await agentOn(async () => " Price\u202e bot\u0007 ")).toBe("Price bot");
    for (const none of [async () => "", async () => " \u202e ", async () => { throw new Error("no store"); }]) expect(await agentOn(none)).toBe("1");
    // The proposal and its ticket are there also when the title cannot be read.
    expect(store.proposals()).toHaveLength(1);
    expect(await openTickets("start")).toHaveLength(1);
  });

  it("Not now drops the proposal and closes its ticket", async () => {
    const { id, ticketId } = await ask();
    await mgr.notNow(id);
    expect(store.proposal(id)).toBeNull();
    expect((await queue.get(ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.notNow });
    await expect(mgr.start(id, "0".repeat(64))).rejects.toMatchObject({ status: 404 });
    expect(fake.calls).toEqual([]);
  });

  it("a newer proposal of the same name closes the ticket of the old one", async () => {
    const a = await ask();
    const b = await ask();
    expect(store.proposal(a.id)).toBeNull();
    expect((await queue.get(a.ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.replaced });
    expect((await openTickets("start")).map((t) => t.id)).toEqual([b.ticketId]);
  });

  it("a proposal whose ticket cannot be made leaves no proposal and no open ticket", async () => {
    const a = await ask();
    vi.spyOn(queue, "add").mockRejectedValueOnce(new Error("no room"));
    await expect(ask()).rejects.toMatchObject({ status: 500 });
    // The first proposal went when the second came in: its ticket does not stay open for nothing.
    expect(store.proposals()).toEqual([]);
    expect(await openTickets("start")).toEqual([]);
    expect((await queue.get(a.ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.gone });
  });

  it("an update restarts a service that runs, with the new files", async () => {
    await started();
    writeFileSync(join(src, "bot.py"), "print(2)\n");
    const { id, ticketId } = await ask("web", { update: true });
    expect((await queue.get(ticketId))!.title).toBe("Update a service: web");
    const before = fake.calls.length;
    await mgr.start(id, store.proposal(id)!.sha256);
    expect(fake.calls.slice(before).filter((c) => !c.startsWith("show "))).toEqual([
      "daemon-reload", "reset-failed choibot-svc-web.service", "enable --now choibot-svc-web.service", "restart choibot-svc-web.service",
    ]);
    expect(readFileSync(join(root, "web", "files", "bot.py"), "utf8")).toBe("print(2)\n");
    expect((await queue.get(ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.updated });
    const v = await mgr.view("web");
    expect(v.state).toBe("running");
    expect(v).not.toHaveProperty("unfinished");
  });

  it("refuses the Start of an update while processes of the stopped service stay", async () => {
    await started();
    fake.leave("web", "always");
    expect((await mgr.stop("web")).state).toBe("still-running");
    writeFileSync(join(src, "bot.py"), "print(2)\n");
    const { id, ticketId } = await ask("web", { update: true });
    fake.calls.length = 0;
    await refused(mgr.start(id, store.proposal(id)!.sha256), "STILL_RUNS");
    // Nothing started, the old files and the note about the processes stay, and so does the proposal.
    expect(starterCalls()).toEqual([]);
    expect(store.record("web")).toMatchObject({ desired: "stopped", leftover: true });
    expect(readFileSync(join(root, "web", "files", "bot.py"), "utf8")).toBe("print(1)\n");
    expect(store.proposal(id)).not.toBeNull();
    expect((await queue.get(ticketId))!.status).toBe("open");
    // After a Stop that ends them, the same Start goes through.
    fake.leave("web", "until-kill");
    expect((await mgr.stop("web")).state).toBe("stopped");
    expect((await mgr.start(id, store.proposal(id)!.sha256)).state).toBe("running");
    expect(readFileSync(join(root, "web", "files", "bot.py"), "utf8")).toBe("print(2)\n");
  });

  it("refuses the Start of one service more than the cap", async () => {
    for (let i = 0; i < MAX_SERVICES - 2; i++) await started(`svc-${i}`);
    const waiting = [await ask("late-a"), await ask("late-b"), await ask("late-c")];
    for (const w of waiting.slice(0, 2)) await mgr.start(w.id, store.proposal(w.id)!.sha256);
    expect(store.records()).toHaveLength(MAX_SERVICES);
    await refused(mgr.start(waiting[2].id, store.proposal(waiting[2].id)!.sha256), "FULL");
    expect(fake.verbs("enable")).toHaveLength(MAX_SERVICES);
  });
});

describe("SvcManager: a Start against what the manager keeps in memory", () => {
  it("the manager refuses to reset a unit that it does not keep, and the Start goes on", async () => {
    await started();
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    await mgr.stop("web");
    // The fake answers as the real one does: exit 1, "not loaded".
    expect(await fake.run("systemctl", ["--user", "reset-failed", fake.unit("web")])).toMatchObject({ code: 1, stderr: expect.stringContaining("not loaded") });
    expect((await mgr.startAgain("web")).state).toBe("running");
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
  });

  it("a Start that fails after the install says so on the ticket and on the page", async () => {
    for (const verb of ["daemon-reload", "enable"]) {
      const name = `web-${verb === "enable" ? "b" : "a"}`;
      const { id, ticketId } = await ask(name);
      fake.failNext = verb;
      await expect(mgr.start(id, store.proposal(id)!.sha256)).rejects.toMatchObject({ status: 500 });
      expect((await queue.get(ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.installed });
      const v = await mgr.view(name);
      expect(v.state).toBe("stopped");
      // The person pressed no Stop.
      expect(v.stoppedAt).toBeUndefined();
      // Start again makes it run, and a Stop after that is the person's.
      expect((await mgr.startAgain(name)).state).toBe("running");
      expect(await mgr.stop(name)).toMatchObject({ state: "stopped", stoppedAt: new Date(clock).toISOString() });
    }
  });

  // An update of a running service where one step fails, or works but gives its answer too late (the
  // time limit of a call, wire.ts). Gives the id of its ticket.
  async function badUpdate(name: string, step: { fail?: string; late?: string }): Promise<string> {
    await started(name);
    const { id, ticketId } = await ask(name, { update: true });
    fake.failNext = step.fail ?? null;
    fake.lateNext = step.late ?? null;
    await expect(mgr.start(id, store.proposal(id)!.sha256)).rejects.toMatchObject({ status: 500 });
    expect([fake.failNext, fake.lateNext]).toEqual([null, null]);
    return ticketId;
  }
  const STEPS: [string, { fail?: string; late?: string }][] = [
    ["a", { fail: "daemon-reload" }], ["b", { fail: "enable" }], ["c", { fail: "restart" }], ["d", { late: "restart" }], ["e", { late: "daemon-reload" }],
  ];

  it("an update that fails or gets no answer in time does not read as running, and Restart completes it", async () => {
    for (const [n, step] of STEPS) {
      const name = `web-${n}`;
      const label = JSON.stringify(step);
      const ticketId = await badUpdate(name, step);
      expect((await queue.get(ticketId))!, label).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.unfinished });
      expect(await mgr.view(name), label).toMatchObject({ state: "running", unfinished: true });
      // It stays so for the watcher and for the next start of the console, and nothing starts on its own.
      fake.calls.length = 0;
      await mgr.watch();
      const next = manager();
      await next.boot();
      expect(starterCalls(), label).toEqual([]);
      expect(await next.view(name), label).toMatchObject({ state: "running", unfinished: true });
      fake.calls.length = 0;
      const done = await mgr.restart(name);
      expect(done, label).toMatchObject({ state: "running" });
      expect(done, label).not.toHaveProperty("unfinished");
      expect(fake.calls.filter((c) => !c.startsWith("show ")), label).toEqual([
        "daemon-reload", `reset-failed choibot-svc-${name}.service`, `enable --now choibot-svc-${name}.service`, `restart choibot-svc-${name}.service`,
      ]);
      expect(store.record(name), label).not.toHaveProperty("unfinished");
      await mgr.stop(name);
      await mgr.remove(name);
    }
  });

  it("a restart that is not the person's waits for the person's Restart, which completes the update", async () => {
    await badUpdate("web", { fail: "restart" });
    fake.calls.length = 0;
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("unfinished");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("unfinished");
    expect(starterCalls()).toEqual([]);
    await mgr.restart("web");
    expect(await mgr.view("web")).not.toHaveProperty("unfinished");
    // The refused ask did not count toward the cap.
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("restarted");
  });

  it("a Restart that fails too leaves the update not complete", async () => {
    await badUpdate("web", { fail: "restart" });
    fake.failNext = "restart";
    await expect(mgr.restart("web")).rejects.toMatchObject({ status: 500 });
    expect(await mgr.view("web")).toMatchObject({ state: "running", unfinished: true });
  });

  it("a Stop and a Start again also complete the update", async () => {
    await badUpdate("web", { fail: "daemon-reload" });
    const stopped = await mgr.stop("web");
    expect(stopped.state).toBe("stopped");
    expect(stopped).not.toHaveProperty("unfinished");
    const again = await mgr.startAgain("web");
    expect(again.state).toBe("running");
    expect(again).not.toHaveProperty("unfinished");
  });

  it("an update of a stopped service that fails says that it is not started", async () => {
    await started();
    await mgr.stop("web");
    const { id, ticketId } = await ask("web", { update: true });
    fake.failNext = "enable";
    await expect(mgr.start(id, store.proposal(id)!.sha256)).rejects.toMatchObject({ status: 500 });
    expect((await queue.get(ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.installed });
    const v = await mgr.view("web");
    expect(v.state).toBe("stopped");
    expect(v).not.toHaveProperty("unfinished");
    expect(await mgr.startAgain("web")).not.toHaveProperty("unfinished");
  });

  it("the person's Restart does not count as a stop of the program", async () => {
    await started();
    for (let i = 0; i < 8; i++) expect((await mgr.restart("web")).state).toBe("running");
    expect(fake.startCount("web")).toBe(1);
  });

  it("Remove of a failed service leaves no failed unit", async () => {
    await started();
    crashToFailed();
    await mgr.watch();
    await mgr.remove("web");
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false });
  });
});

describe("SvcManager: only the person starts (R1)", () => {
  it("the console's start enables, starts, restarts and resets no unit", async () => {
    await started("runs");
    await started("stopped");
    await mgr.stop("stopped");
    await started("failed");
    crashToFailed("failed");
    await mgr.watch();
    fake.calls.length = 0;

    await manager().boot();

    expect(starterCalls()).toEqual([]);
    expect(fake.calls).toContain("daemon-reload");
    expect(fake.verbs("disable")).toEqual(expect.arrayContaining(["disable choibot-svc-stopped.service", "disable choibot-svc-failed.service"]));
    expect(fake.verbs("disable")).not.toContain("disable choibot-svc-runs.service");
    expect(fake.calls.filter((c) => c.startsWith("disable --now"))).toEqual([]);
    expect(fake.verbs("stop")).toEqual([]);
    for (const f of ["choibot.slice", "choibot-services.slice", "choibot-svc-runs.service", "choibot-svc-stopped.service", "choibot-svc-failed.service"]) {
      expect(existsSync(join(unitDir, f)), f).toBe(true);
    }
    expect(readFileSync(join(unitDir, "choibot-services.slice"), "utf8")).toContain("MemoryMax=512M");
    expect(fake.state("runs")).toMatchObject({ active: "active", enabled: true });
    expect(fake.state("stopped")).toMatchObject({ active: "inactive", enabled: false });
    expect(fake.state("failed")).toMatchObject({ active: "failed", enabled: false });
  });

  it("the console's start disables the stopped services also when the reload fails", async () => {
    await started();
    store.writeRecord({ ...store.record("web")!, desired: "stopped" });
    fake.calls.length = 0;
    fake.failNext = "daemon-reload";
    await manager().boot();
    expect(fake.state("web").enabled).toBe(false);
    expect(starterCalls()).toEqual([]);
  });

  it("the console's start goes on after a record that cannot become a unit, and the watcher runs", async () => {
    // Two stops that never finished; the record of the first one also has a bad field.
    await started("bad");
    await started("web");
    store.writeRecord({ ...store.record("bad")!, desired: "stopped", memoryMb: 0 });
    store.writeRecord({ ...store.record("web")!, desired: "stopped" });
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    fake.calls.length = 0;
    const lines: string[] = [];
    const next = manager({ watchMs: 5, log: (l) => lines.push(l) });
    try {
      await next.boot();
      expect(lines.filter((l) => l.includes("bad: service unit: memory"))).toHaveLength(1);
      expect(fake.state("bad").enabled).toBe(false);
      expect(fake.state("web").enabled).toBe(false);
      expect(starterCalls()).toEqual([]);
      expect(fake.verbs("stop")).toEqual([]);
      // The watcher runs: its next look reads the units again.
      fake.calls.length = 0;
      await until(() => fake.verbs("show").length > 0);
      expect(starterCalls()).toEqual([]);
    } finally {
      next.close();
    }
  });

  it("the console's start goes on when the unit folder cannot be written", async () => {
    await started();
    store.writeRecord({ ...store.record("web")!, desired: "stopped" });
    fake.calls.length = 0;
    const lines: string[] = [];
    // A manager whose unit folder is under a file: no slice and no unit can be written.
    const blocked = join(tmp, "a-file");
    writeFileSync(blocked, "");
    const badCtl = new SvcCtl({ run: fake.run, unitDir: join(blocked, "units"), cgroupRoot, n: N });
    const next = new SvcManager({
      store, ctl: badCtl, queue, helper: null, units: { strong: null, basic: { node: "/usr/bin/node", repoDir: "/opt/app", root } },
      slice: { memMb: 512, cpuPercent: 100 }, dataRoot, now: () => new Date(clock), wait: async () => fake.tick(), watchMs: 0, log: (l) => lines.push(l),
    });
    await next.boot();
    expect(lines.some((l) => l.includes("the slice: "))).toBe(true);
    expect(lines.some((l) => l.includes("web: "))).toBe(true);
    expect(fake.state("web").enabled).toBe(false);
    expect(starterCalls()).toEqual([]);
  });

  it("a restart that is not the person's press is refused for a stopped service", async () => {
    await started();
    await mgr.stop("web");
    const count = fake.startCount("web");
    fake.calls.length = 0;
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("not-running");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("not-running");
    expect(starterCalls()).toEqual([]);
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false });
    expect(fake.startCount("web")).toBe(count);
    expect((await mgr.view("web")).state).toBe("stopped");
  });

  it("a restart that is not the person's press is refused for a failed service, which keeps its state", async () => {
    await started();
    crashToFailed();
    await mgr.watch();
    const count = fake.startCount("web");
    expect(count).toBe(5);
    fake.calls.length = 0;
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("not-running");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("not-running");
    expect(starterCalls()).toEqual([]);
    expect(fake.state("web")).toMatchObject({ active: "failed", enabled: false });
    expect(fake.startCount("web")).toBe(count);
    expect((await mgr.view("web")).state).toBe("failed");
    // Also before the console saw the failure, and for a name that is no service.
    await started("other");
    crashToFailed("other");
    fake.calls.length = 0;
    expect(await mgr.restartNotByPerson("other", "widget")).toBe("not-running");
    expect(await mgr.restartNotByPerson("other", { agentId: "agent-1" })).toBe("not-running");
    expect(fake.state("other")).toMatchObject({ active: "failed" });
    expect(await mgr.restartNotByPerson("nothing", "widget")).toBe("no-service");
    expect(await mgr.restartNotByPerson("Bad/Name", { agentId: "agent-1" })).toBe("no-service");
    expect(starterCalls()).toEqual([]);
  });

  it("such a restart of a running service is a try-restart and never a reset", async () => {
    await started();
    fake.calls.length = 0;
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("restarted");
    expect(starterCalls()).toEqual(["try-restart choibot-svc-web.service"]);
    expect(fake.startCount("web")).toBe(2);
  });

  it("an agent gets one restart of a service in 10 minutes; a widget's restart (the person's press) has no cap", async () => {
    await started();
    await started("other");
    fake.calls.length = 0;
    const agent = { agentId: "agent-1" };
    expect(await mgr.restartNotByPerson("web", agent)).toBe("restarted");
    clock += AGENT_RESTART_MS - 1;
    // The second one in 10 minutes: by the same agent or by another one.
    expect(await mgr.restartNotByPerson("web", agent)).toBe("too-soon");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-2" })).toBe("too-soon");
    // The cap is per service, and the person's press in a widget does not count toward it.
    expect(await mgr.restartNotByPerson("other", agent)).toBe("restarted");
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("restarted");
    expect(await mgr.restartNotByPerson("web", "widget")).toBe("restarted");
    expect(starterCalls()).toEqual(Array(4).fill(0).map((_, i) => `try-restart choibot-svc-${i === 1 ? "other" : "web"}.service`));
    clock += 1;
    expect(await mgr.restartNotByPerson("web", agent)).toBe("restarted");
  });

  it("two agent asks at the same time give one restart: the cap is checked under the service's lock", async () => {
    await started();
    fake.calls.length = 0;
    const both = await Promise.all([
      mgr.restartNotByPerson("web", { agentId: "agent-1" }),
      mgr.restartNotByPerson("web", { agentId: "agent-2" }),
    ]);
    expect([...both].sort()).toEqual(["restarted", "too-soon"]);
    expect(starterCalls()).toEqual(["try-restart choibot-svc-web.service"]);
  });

  it("an agent's try-restart that ends by time-out counts toward the cap: it can still have restarted the unit", async () => {
    await started();
    fake.calls.length = 0;
    fake.lateNext = "try-restart";
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("error");
    expect(starterCalls()).toEqual(["try-restart choibot-svc-web.service"]);
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-2" })).toBe("too-soon");
    expect(starterCalls()).toHaveLength(1);
  });

  it("a refused agent restart does not count toward the cap", async () => {
    await started();
    await mgr.stop("web");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("not-running");
    const { id } = await ask("web", { update: true });
    await mgr.start(id, store.proposal(id)!.sha256);
    expect(fake.state("web").active).toBe("active");
    expect(await mgr.restartNotByPerson("web", { agentId: "agent-1" })).toBe("restarted");
  });
});

describe("SvcManager: stopped stays stopped (R1b)", () => {
  it("a stopped service is down after a restart of the server", async () => {
    await started();
    expect(await mgr.stop("web")).toMatchObject({ state: "stopped", stoppedAt: new Date(clock).toISOString() });
    expect(fake.verbs("disable")).toEqual(["disable --now choibot-svc-web.service"]);
    fake.reboot();
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false });
    expect((await mgr.view("web")).state).toBe("stopped");
  });

  it("a running service comes back after a restart of the server", async () => {
    await started();
    fake.reboot();
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    expect((await mgr.view("web")).state).toBe("running");
  });

  it("a failed service is disabled at once and is down after a restart of the server", async () => {
    await started();
    crashToFailed();
    // The page says it before the watcher has seen it.
    expect(await mgr.view("web")).toMatchObject({ state: "failed", failed: { reason: "start-limit" } });
    fake.calls.length = 0;
    await mgr.watch();
    expect(fake.verbs("disable")).toEqual(["disable choibot-svc-web.service"]);
    expect(starterCalls()).toEqual([]);
    expect(store.record("web")).toMatchObject({ desired: "failed", failed: { reason: "start-limit", at: new Date(clock).toISOString() } });
    fake.reboot();
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false });
    expect(await mgr.view("web")).toMatchObject({ state: "failed", failed: { reason: "start-limit" } });
  });

  it("a failure while the console did not run is disabled when the console starts", async () => {
    await started();
    crashToFailed();
    fake.calls.length = 0;
    const next = manager();
    await next.boot();
    expect(fake.verbs("disable")).toEqual(["disable choibot-svc-web.service"]);
    expect(starterCalls()).toEqual([]);
    expect(store.record("web")!.desired).toBe("failed");
    expect(await openTickets("failed")).toHaveLength(1);
    fake.reboot();
    expect(fake.state("web").active).toBe("inactive");
  });

  it("a late failed reading after Start again disables nothing", async () => {
    await started();
    crashToFailed();
    // The watcher reads "failed"; before it has the lock of the service, the person presses Start again.
    let again: Promise<unknown> | null = null;
    fake.onShow = () => {
      fake.onShow = null;
      again = mgr.startAgain("web");
    };
    fake.calls.length = 0;
    await mgr.watch();
    await again;
    expect(again).not.toBeNull();
    expect(fake.calls[0]).toMatch(/^show choibot-svc-web\.service /);
    expect(fake.verbs("disable")).toEqual([]);
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    expect(store.record("web")!.desired).toBe("running");
    expect(await tickets("failed")).toEqual([]);
    expect((await mgr.view("web")).state).toBe("running");
  });

  it("Start again resets the unit, enables it and the service runs", async () => {
    await started();
    crashToFailed();
    await mgr.watch();
    fake.calls.length = 0;
    expect((await mgr.startAgain("web")).state).toBe("running");
    expect(starterCalls()).toEqual(["reset-failed choibot-svc-web.service", "enable --now choibot-svc-web.service"]);
    expect(store.record("web")).toMatchObject({ desired: "running" });
    expect(store.record("web")!.failed).toBeUndefined();
    // A service that runs has no Start again.
    await refused(mgr.startAgain("web"), "STATE");
  });
});

describe("SvcManager: a stop leaves no process (R9)", () => {
  it("ends the processes that stay after the stop, and then says stopped", async () => {
    await started();
    fake.leave("web", "until-kill");
    const v = await mgr.stop("web");
    expect(v.state).toBe("stopped");
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false, populated: false });
    expect(store.record("web")).toMatchObject({ desired: "stopped" });
    expect(store.record("web")!.leftover).toBeUndefined();
  });

  it("says still running when processes stay, and keeps the record", async () => {
    await started();
    fake.leave("web", "always");
    const v = await mgr.stop("web");
    expect(v.state).toBe("still-running");
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false, populated: true });
    expect(store.record("web")).toMatchObject({ desired: "stopped", leftover: true });
    expect((await mgr.list()).services).toMatchObject([{ name: "web", state: "still-running" }]);
    // Remove does not take the record, the unit or the copy away while processes stay.
    await refused(mgr.remove("web"), "STILL_RUNS");
    expect(store.record("web")).toMatchObject({ desired: "stopped", leftover: true });
    expect(existsSync(join(unitDir, "choibot-svc-web.service"))).toBe(true);
    expect(existsSync(join(root, "web", "files", "bot.py"))).toBe(true);
    // No new start next to the processes that stay.
    await refused(mgr.startAgain("web"), "STILL_RUNS");
    // When they are gone, the next look says stopped.
    fake.leave("web", "until-kill");
    expect((await mgr.stop("web")).state).toBe("stopped");
    expect(store.record("web")!.leftover).toBeUndefined();
  });

  it("stops a unit that still runs after its unit file went away", async () => {
    await started();
    rmSync(join(unitDir, "choibot-svc-web.service"));
    fake.calls.length = 0;
    const v = await mgr.stop("web");
    expect(fake.verbs("stop")).toEqual(["stop choibot-svc-web.service"]);
    expect(fake.verbs("disable")).toEqual([]);
    expect(v.state).toBe("stopped");
    expect(fake.state("web")).toMatchObject({ active: "inactive", populated: false });
    // A unit that is down gets no stop call.
    fake.calls.length = 0;
    await mgr.stop("web");
    expect(fake.verbs("stop")).toEqual([]);
  });

  it("records the stop before it stops the unit", async () => {
    await started();
    fake.failNext = "disable";
    await expect(mgr.stop("web")).rejects.toBeInstanceOf(SvcError);
    // The stop did not happen, but the page never says "running" after the person's Stop.
    expect(fake.state("web").active).toBe("active");
    expect(store.record("web")).toMatchObject({ desired: "stopped" });
    expect((await mgr.view("web")).state).toBe("still-running");
  });
});

describe("SvcManager: an old helper (R11)", () => {
  const old: SvcHelper = { version: async () => null, pack: (dir) => packDir(dir) };
  const current: SvcHelper = { version: async () => 1, pack: (dir) => packDir(dir) };

  it("says that the server needs an update and starts nothing", async () => {
    // The proposal and its ticket are from before; the helper that answers now is an old one.
    const { id } = await ask("web", {}, manager({ helper: current }));
    const strong = manager({ helper: old });
    expect(await strong.list()).toMatchObject({ needsUpdate: true, basic: false });
    await refused(strong.start(id, store.proposal(id)!.sha256), "NEEDS_UPDATE");
    expect(store.proposal(id)).not.toBeNull();
    expect(store.records()).toEqual([]);
    expect(fake.calls).toEqual([]);
    await refused(ask("other", {}, strong), "NEEDS_UPDATE");
  });

  it("starts with the helper of this version, and the unit runs the program through it", async () => {
    const strong = manager({ helper: current });
    expect(await strong.list()).toMatchObject({ needsUpdate: false, basic: false });
    const { id, ticketId } = await ask("web", {}, strong);
    expect((await queue.get(ticketId))!.service?.basic).toBeUndefined();
    await strong.start(id, store.proposal(id)!.sha256);
    expect(readFileSync(join(unitDir, "choibot-svc-web.service"), "utf8")).toContain("ExecStart=/usr/bin/sudo -n -u #1001 /usr/local/bin/choibot-agent-exec svc-run web");
    expect(fake.state("web").active).toBe("active");
  });
});

describe("SvcManager: Remove keeps the data (R12)", () => {
  it("takes the unit, the copy and the record away and names the data folder", async () => {
    await started();
    mkdirSync(join(dataRoot, "web"), { recursive: true });
    writeFileSync(join(dataRoot, "web", "keep.txt"), "data\n");
    const update = await ask("web", { update: true });
    expect(await mgr.remove("web")).toEqual({ dataDir: join(dataRoot, "web") });
    expect(existsSync(join(unitDir, "choibot-svc-web.service"))).toBe(false);
    expect(existsSync(join(root, "web"))).toBe(false);
    expect(store.record("web")).toBeNull();
    expect(fake.state("web")).toMatchObject({ active: "inactive", enabled: false });
    expect(readFileSync(join(dataRoot, "web", "keep.txt"), "utf8")).toBe("data\n");
    expect(fake.calls.filter((c) => !c.startsWith("show ")).slice(-3)).toEqual(["disable --now choibot-svc-web.service", "reset-failed choibot-svc-web.service", "daemon-reload"]);
    // An open update of it has nothing to update now.
    expect(store.proposal(update.id)).toBeNull();
    expect((await queue.get(update.ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.removed });
    await expect(mgr.view("web")).rejects.toMatchObject({ status: 404 });
    await expect(mgr.remove("web")).rejects.toMatchObject({ status: 404 });
    expect((await mgr.list()).services).toEqual([]);
  });
});

describe("SvcManager: the list when a unit gives no answer", () => {
  it("shows that service as down and still lists the others", async () => {
    await started("other");
    await started("web");
    fake.failNext = "show";
    const { services } = await mgr.list();
    expect(services).toMatchObject([{ name: "other", state: "failed", failed: { reason: "down" } }, { name: "web", state: "running" }]);
    expect((await mgr.list()).services.map((v) => v.state)).toEqual(["running", "running"]);
  });

  it("shows a service whose record has no good argv as failed and still lists the others", async () => {
    await started("other");
    await started("third");
    await started("web");
    const bad = (name: string, argv: unknown): void => {
      const file = join(root, ".records", `${name}.json`);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), argv }));
    };
    bad("other", 5);
    bad("third", ["python3", 7]);
    const { services } = await mgr.list();
    expect(services).toMatchObject([
      { name: "other", state: "failed", failed: { reason: "down" }, argv: [] },
      { name: "third", state: "failed", failed: { reason: "down" }, argv: [] },
      { name: "web", state: "running", argv: ["python3", "bot.py"] },
    ]);
    expect(await mgr.view("other")).toMatchObject({ name: "other", state: "failed", argv: [] });
  });
});

describe("SvcManager: an honest stop state (R15)", () => {
  it("an end by a signal makes a restart, and only the person's Stop says stopped", async () => {
    await started();
    fake.crash("web", { signal: 15, hold: true });
    expect((await mgr.view("web")).state).toBe("starting");
    await mgr.watch();
    expect((await mgr.view("web")).state).toBe("starting");
    fake.settle();
    expect(await mgr.view("web")).toMatchObject({ state: "running", restarts: 1 });
    expect(store.record("web")!.desired).toBe("running");
    expect(fake.verbs("disable")).toEqual([]);
    expect((await mgr.stop("web")).state).toBe("stopped");
  });

  it("the person's Restart is for a service that runs", async () => {
    await started();
    fake.calls.length = 0;
    expect((await mgr.restart("web")).state).toBe("running");
    expect(starterCalls()).toEqual(["reset-failed choibot-svc-web.service", "restart choibot-svc-web.service"]);
    await mgr.stop("web");
    await refused(mgr.restart("web"), "STATE");
    expect(fake.state("web").active).toBe("inactive");
  });
});

describe("SvcManager: when the console starts", () => {
  it("disables a unit whose stop never finished, and never says that it runs", async () => {
    await started();
    // The record of the person's Stop is written; the console ended before the unit stopped.
    store.writeRecord({ ...store.record("web")!, desired: "stopped", pressAt: new Date(clock).toISOString() });
    expect(fake.state("web")).toMatchObject({ active: "active", enabled: true });
    fake.calls.length = 0;
    const next = manager();
    await next.boot();
    expect(fake.state("web").enabled).toBe(false);
    expect(starterCalls()).toEqual([]);
    const v = await next.view("web");
    expect(["stopped", "still-running"]).toContain(v.state);
    // It still runs, but the person stopped it: no restart that is not the person's press.
    expect(fake.state("web").active).toBe("active");
    expect(await next.restartNotByPerson("web", { agentId: "agent-1" })).toBe("not-running");
    expect(starterCalls()).toEqual([]);
    fake.reboot();
    expect(fake.state("web").active).toBe("inactive");
    expect((await next.view("web")).state).toBe("stopped");
  });

  it("closes the ticket of a proposal that is gone, and drops a proposal with no open ticket", async () => {
    const gone = await ask("gone");
    const closed = await ask("closed");
    const kept = await ask("kept");
    rmSync(join(root, ".proposals", gone.id, "files"), { recursive: true });
    await queue.withItem(closed.ticketId, async () => {
      await queue.write({ ...(await queue.get(closed.ticketId))!, status: "withdrawn", closedAt: clock });
    });
    await manager().boot();
    expect(store.proposals().map((p) => p.id)).toEqual([kept.id]);
    expect((await queue.get(gone.ticketId))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.gone });
    expect((await openTickets("start")).map((t) => t.id)).toEqual([kept.ticketId]);
    expect(fake.calls).toEqual(["daemon-reload"]);
  });

  it("a service whose copy is gone is failed and no unit starts", async () => {
    await started();
    await mgr.stop("web");
    await mgr.startAgain("web");
    fake.reboot();
    rmSync(join(root, "web"), { recursive: true });
    fake.calls.length = 0;
    const next = manager();
    await next.boot();
    expect(starterCalls()).toEqual([]);
    expect(fake.verbs("disable")).toEqual(["disable choibot-svc-web.service"]);
    expect(store.record("web")).toMatchObject({ desired: "failed", failed: { reason: "down" } });
    expect((await openTickets("failed"))[0].service).toMatchObject({ what: "failed", name: "web", reason: "It is not running" });
    await refused(next.startAgain("web"), "NO_FILES");
    expect(starterCalls()).toEqual([]);
  });
});

describe("SvcManager: the last lines (Review Focus 4)", () => {
  it("gives at most 50 plain lines and 16384 bytes of a long journal", async () => {
    await started();
    const line = (i: number, n: number): string => `${String(i).padStart(4, "0")} \x1b[31mred\x1b[0m\x07\u202e\u200b\t${"x".repeat(n)}`;
    // Short lines: the cap of 50 lines cuts.
    fake.setJournal("web", Array.from({ length: 500 }, (_, i) => line(i, 20)));
    const short = await mgr.logs("web");
    expect(short).toHaveLength(50);
    expect(short[0]).toBe(`0450 red ${"x".repeat(20)}`);
    expect(short[49]).toBe(`0499 red ${"x".repeat(20)}`);
    // Lines of 400 bytes (399 and the line end): the cap of 16384 bytes cuts first, and the newest lines stay.
    fake.setJournal("web", Array.from({ length: 500 }, (_, i) => line(i, 390)));
    const lines = await mgr.logs("web");
    expect(lines).toHaveLength(Math.floor(JOURNAL_MAX_BYTES / 400));
    expect(lines.length).toBeLessThan(50);
    expect(Buffer.byteLength(lines.map((l) => `${l}\n`).join(""), "utf8")).toBeLessThanOrEqual(JOURNAL_MAX_BYTES);
    expect(lines[lines.length - 1]).toBe(`0499 red ${"x".repeat(390)}`);
    expect(lines[0]).toBe(`${String(500 - lines.length).padStart(4, "0")} red ${"x".repeat(390)}`);
    // eslint-disable-next-line no-control-regex
    for (const l of [...short, ...lines]) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e\u200b]/);
    expect(fake.calls.filter((c) => c.startsWith("journalctl"))).toEqual(Array(2).fill("journalctl -u choibot-svc-web.service -n 50 -o cat --no-pager"));
    await expect(mgr.logs("nothing")).rejects.toMatchObject({ status: 404 });
  });

  it("cuts one line that is longer than all the room", async () => {
    await started();
    fake.setJournal("web", ["é".repeat(20000)]);
    const lines = await mgr.logs("web");
    expect(lines).toHaveLength(1);
    expect(Buffer.byteLength(lines[0], "utf8")).toBeLessThanOrEqual(JOURNAL_MAX_BYTES);
    expect(lines[0]).toMatch(/^é+$/);
  });
});

describe("SvcManager: the snapshot for a widget (spec section 9)", () => {
  it("a running service: its state, its time, its restarts and its last lines, plain", async () => {
    await started();
    fake.setJournal("web", ["price 1", "\x1b[31mred\x1b[0m \u202eline", ...Array.from({ length: 80 }, (_, i) => `n${i}`)]);
    const s = await mgr.snapshot("web");
    expect(s).toMatchObject({ name: "web", state: "running", restarts: 0, approvedAt: store.record("web")!.approvedAt });
    expect(s.since).toEqual(expect.any(String));
    expect(s.lastExit).toBeUndefined();
    expect(s.log).toHaveLength(50);
    expect(s.log[49]).toBe("n79");
    expect(Object.keys(s).sort()).toEqual(["approvedAt", "log", "name", "restarts", "since", "state"]);
    // The journal's cap and clean-up: the same as the page's last lines.
    fake.setJournal("web", ["a \x1b[31mred\x1b[0m\u202e\u200b\tb", "x".repeat(20000)]);
    const cut = await mgr.snapshot("web");
    expect(cut.log).toHaveLength(1);
    expect(Buffer.byteLength(cut.log.join("\n"), "utf8")).toBeLessThanOrEqual(JOURNAL_MAX_BYTES);
    fake.setJournal("web", ["a \x1b[31mred\x1b[0m\u202e\u200b\tb"]);
    expect((await mgr.snapshot("web")).log).toEqual(["a red b"]);
  });

  it("a failed service: its last exit and when; a stopped one: no time of running", async () => {
    await started();
    for (let i = 0; i < 5; i++) fake.crash("web", { code: 3 });
    await mgr.watch();
    const s = await mgr.snapshot("web");
    expect(s).toMatchObject({ name: "web", state: "failed", lastExit: { reason: "exit", code: 3, at: store.record("web")!.failed!.at } });
    expect(s.since).toBeUndefined();
    await started("other");
    await mgr.stop("other");
    const t = await mgr.snapshot("other");
    expect(t.state).toBe("stopped");
    expect(t.since).toBeUndefined();
  });

  it("an end by the out-of-memory killer and by a signal", async () => {
    await started();
    fake.crash("web", { oom: true, hold: true });
    expect((await mgr.snapshot("web")).lastExit).toEqual({ reason: "oom" });
    await started("other");
    fake.crash("other", { signal: 9, hold: true });
    expect((await mgr.snapshot("other")).lastExit).toEqual({ reason: "signal", code: 9 });
  });

  it("a name with only a proposal waits; a name with nothing is none; a bad name is refused", async () => {
    await ask("web");
    expect(await mgr.snapshot("web")).toEqual({ name: "web", state: "waiting", restarts: 0, log: [] });
    expect(await mgr.snapshot("nothing")).toEqual({ name: "nothing", state: "none", restarts: 0, log: [] });
    await expect(mgr.snapshot("Bad/Name")).rejects.toMatchObject({ status: 400 });
    // No journal read for a service that is not there.
    expect(fake.calls.filter((c) => c.startsWith("journalctl"))).toEqual([]);
  });
});

describe("SvcManager: one ticket for one failure", () => {
  it("two looks make one ticket, Start again closes it, and the next failure makes a new one", async () => {
    await started();
    crashToFailed();
    await mgr.watch();
    await mgr.watch();
    const first = await tickets("failed");
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      kind: "service", status: "open", agentId: "console", title: "Service failed: web", body: "",
      service: { what: "failed", name: "web", reason: "It stopped 5 times in 10 minutes" },
    });
    expect(store.record("web")!.failed!.ticketId).toBe(first[0].id);
    // Something enabled the unit again: the next look disables it, with no second ticket.
    await fake.run("systemctl", ["--user", "enable", fake.unit("web")]);
    expect(fake.state("web").enabled).toBe(true);
    await mgr.watch();
    expect(fake.state("web")).toMatchObject({ active: "failed", enabled: false });
    expect(await tickets("failed")).toHaveLength(1);
    // The console starts again: still one.
    await manager().boot();
    expect(await tickets("failed")).toHaveLength(1);

    await mgr.startAgain("web");
    expect((await queue.get(first[0].id))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.again });
    expect(await openTickets("failed")).toEqual([]);

    fake.crash("web", { oom: true });
    for (let i = 0; i < 4; i++) fake.crash("web", { oom: true });
    await mgr.watch();
    await mgr.watch();
    const all = await tickets("failed");
    expect(all).toHaveLength(2);
    const open = await openTickets("failed");
    expect(open).toHaveLength(1);
    expect(open[0].id).not.toBe(first[0].id);
    expect(open[0].service).toMatchObject({ what: "failed", name: "web", reason: "Out of memory" });
  });

  it("the failure is on record before the unit is disabled", async () => {
    await started();
    crashToFailed();
    fake.failNext = "disable";
    await mgr.watch();
    // The disable did not happen, but the record and the ticket say what is true.
    expect(fake.state("web").enabled).toBe(true);
    expect(store.record("web")).toMatchObject({ desired: "failed", failed: { reason: "start-limit" } });
    expect(await openTickets("failed")).toHaveLength(1);
    // The next look finishes the step, and makes no second ticket.
    await mgr.watch();
    expect(fake.state("web").enabled).toBe(false);
    expect(await tickets("failed")).toHaveLength(1);
  });

  it("the person's Stop of a failed service closes its ticket", async () => {
    await started();
    crashToFailed();
    await mgr.watch();
    const [t] = await openTickets("failed");
    expect((await mgr.stop("web")).state).toBe("stopped");
    expect((await queue.get(t.id))!).toMatchObject({ status: "withdrawn", lastError: SERVICE_CLOSED.stopped });
    expect(store.record("web")!.failed).toBeUndefined();
  });
});

describe("SvcManager: the copy through the helper", () => {
  it("the copy of a proposal comes through the helper, and its refusal is the answer", async () => {
    // A helper that packs as the real verb does, and one whose stream has the error of a refusal
    // (helper-run.test.ts shows that the real stream gives the helper's line in this way).
    const packing: SvcHelper = { version: async () => 1, pack: (dir) => packDir(dir) };
    const { id } = await ask("web", {}, manager({ helper: packing }));
    expect(store.proposal(id)!.files).toEqual([{ path: "bot.py", size: 9 }]);
    let asked = 0;
    const refusing: SvcHelper = {
      version: async () => 1,
      pack: () => {
        asked += 1;
        const out = new PassThrough();
        out.on("error", () => {});
        out.destroy(new Error("choibot-agent-exec: svc-pack: not a folder of the workers"));
        return out;
      },
    };
    const err = await ask("other", {}, manager({ helper: refusing })).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(SvcError);
    expect(err).toMatchObject({ status: 400, message: "choibot-agent-exec: svc-pack: not a folder of the workers" });
    expect(asked).toBe(1);
    expect(store.proposals().map((p) => p.name)).toEqual(["web"]);
    expect(await openTickets("start")).toHaveLength(1);
    // A folder text that is no path gets its answer before any call of the helper.
    await expect(ask("other", { dir: `${src}\0x` }, manager({ helper: refusing }))).rejects.toMatchObject({ status: 400, message: "folder: an absolute path" });
    expect(asked).toBe(1);
  });
});
