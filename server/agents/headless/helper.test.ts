// server/agents/headless/helper.test.ts — the helper transport (helper.ts) with the fake helper
// (../testdata/headless/fake-helper.mjs) behind the fake sudo, in real systemd user scopes. The
// host tests (host.test.ts) run on this transport too; here: what only the helper transport has
// (caps, the order of its calls, its refusals, untrusted output, the stream's reconnect).
// After each test: a new host closes every worker of the test with remove(), then the test fails if
// a unit of this file is left.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUDO_ENV_KEEP, helperCaps } from "../terminal.js";
import { helperRig, type HelperRig } from "../testdata/headless/helper-rig.js";
import { HelperTransport } from "./helper.js";
import { HeadlessHost, type HeadlessOpts } from "./host.js";
import type { StreamEvent } from "./stream.js";

const FAKE = fileURLToPath(new URL("../testdata/headless/fake-stream-claude.mjs", import.meta.url));
const FAKE_ARGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"];
const PREFIX = `hl-test-${process.pid}-${randomBytes(3).toString("hex")}-`;
const UNIT_PREFIX = `${PREFIX}headless-`;
const SYSTEMCTL = existsSync("/usr/bin/systemctl") ? "/usr/bin/systemctl" : "/bin/systemctl";
const OK = { ok: true, notResent: [] };

function userSystemd(): boolean {
  try { execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--no-legend"], { stdio: "ignore" }); return true; } catch { return false; }
}
function ourUnits(): string[] {
  const out = execFileSync(SYSTEMCTL, ["--user", "list-units", "--type=scope", "--all", "--plain", "--no-legend"], { encoding: "utf8", maxBuffer: 64 << 20 });
  return out.split("\n").map((l) => l.split(/\s+/).find((t) => t.startsWith(PREFIX))).filter((u): u is string => !!u);
}
function stopOurUnits(): void {
  const units = ourUnits();
  if (units.length === 0) return;
  try { execFileSync(SYSTEMCTL, ["--user", "stop", ...units], { stdio: "ignore" }); } catch { /* gone already */ }
  try { execFileSync(SYSTEMCTL, ["--user", "reset-failed", ...units], { stdio: "ignore" }); } catch { /* not failed */ }
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(20);
  }
}

let tmp: string;
let hr: HelperRig;
let hosts: HeadlessHost[] = [];
let logs: string[] = [];

const transport = (more: { reconnectBytes?: number } = {}) => new HelperTransport({
  exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: UNIT_PREFIX, onData: () => {}, log: (l) => logs.push(l), ...more,
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "headless-helper-"));
  hr = helperRig(tmp);
  logs = [];
});
afterEach(async () => {
  for (const h of hosts) h.shutdown();
  hosts = [];
  let leaked: string[] = [];
  if (userSystemd()) {
    const closer = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: UNIT_PREFIX, transport: transport() });
    const ids = new Set<string>();
    for (const d of [join(tmp, "state"), hr.runDir]) try { for (const id of readdirSync(d)) ids.add(id); } catch { /* none */ }
    for (const id of ids) await closer.remove(id);
    closer.shutdown();
    const end = Date.now() + 3_000;
    while ((leaked = ourUnits()).length > 0 && Date.now() < end) await sleep(50);
    stopOurUnits();
  }
  rmSync(tmp, { recursive: true, force: true });
  expect(leaked).toEqual([]);
}, 30_000);

type Rig = { h: HeadlessHost; t: HelperTransport; events: StreamEvent[]; exits: Array<[string, number | null, boolean]> };
function rig(extra: Partial<HeadlessOpts> = {}, more: { reconnectBytes?: number } = {}): Rig {
  const events: StreamEvent[] = [];
  const exits: Array<[string, number | null, boolean]> = [];
  const t = transport(more);
  const h = new HeadlessHost({
    runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: UNIT_PREFIX, tickMs: 30, transport: t,
    onEvent: (_id, e) => events.push(e), onExit: (id, code, killed) => exits.push([id, code, killed]), ...extra,
  });
  hosts.push(h);
  return { h, t, events, exits };
}
const env = (id: string) => ({ PATH: process.env.PATH, HOME: process.env.HOME, FAKE_LOG: join(tmp, `${id}.fake.log`) });
const spawnFake = (h: HeadlessHost, id: string) => h.spawn({ id, cwd: tmp, command: hr.node, args: [FAKE, ...FAKE_ARGS], env: env(id) });
const results = (r: Rig) => r.events.filter((e): e is Extract<StreamEvent, { kind: "result" }> => e.kind === "result");
// Only the holder ends (its relay and the tool live on): the first field of its holder file.
const killHolder = (id: string) => process.kill(Number(readFileSync(join(hr.runDir, id, "holder"), "utf8").split(" ")[0]), "SIGKILL");
async function aliveSoon(t: HelperTransport, id: string, ok: (a: Awaited<ReturnType<HelperTransport["alive"]>>) => boolean) {
  const end = Date.now() + 5_000;
  for (;;) {
    const a = await t.alive(id);
    if (ok(a) || Date.now() > end) return a;
    await sleep(50);
  }
}
// The user lines that the fake got (all its runs).
function fakeGot(id: string): string[] {
  let raw = "";
  try { raw = readFileSync(join(tmp, `${id}.fake.log`), "utf8"); } catch { return []; }
  return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { type: string; message?: { content: Array<{ text: string }> } })
    .filter((m) => m.type === "user").map((m) => m.message!.content[0]!.text);
}
const resultLine = (text: string) => JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: text, session_id: "s" });

describe.skipIf(!userSystemd())("HelperTransport with the fake helper", { timeout: 40_000 }, () => {
  it("caps: the h-verbs and the tools on AGENT_PATH; a bad HEADLESS_DIR; an old helper; no answer in time", async () => {
    writeFileSync(join(hr.bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 }); // a stand-in on AGENT_PATH; no test runs it
    expect(await helperCaps(hr.exec)).toEqual({ hverbs: true, tools: ["claude"] });
    chmodSync(hr.runDir, 0o755);
    expect(await helperCaps(hr.exec)).toEqual({ hverbs: false, tools: ["claude"] });
    chmodSync(hr.runDir, 0o700);
    hr.conf({ FAKE_HELPER_OLD: "1" });
    expect(await helperCaps(hr.exec)).toEqual({ hverbs: false, old: true });
    hr.conf({ FAKE_HELPER_OLD: "0" });
    hr.fault("caps", "sleep");
    const t0 = Date.now();
    expect(await helperCaps(hr.exec, 500)).toEqual({ hverbs: false, failed: expect.stringMatching(/timed out/) });
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  it("a start: hkill, the drain's hstream and hread passed, then hspawn in the worker's scope, then halive; only keep keys reach the helper", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    const calls = hr.calls();
    const verbs = calls.map((c) => (c.verb === "hread" ? `hread ${c.args[1]}` : c.verb));
    const spawnAt = verbs.indexOf("hspawn");
    expect(spawnAt).toBeGreaterThan(0);
    expect(verbs.indexOf("hkill")).toBeGreaterThanOrEqual(0);
    expect(verbs.indexOf("hkill")).toBeLessThan(verbs.indexOf("hstream"));
    expect(verbs.indexOf("hstream")).toBeLessThan(verbs.indexOf("hread passed"));
    expect(verbs.indexOf("hread passed")).toBeLessThan(spawnAt);
    expect(verbs.indexOf("halive", spawnAt)).toBeGreaterThan(spawnAt);
    expect(verbs).not.toContain("hspawn-claude");
    expect(calls[spawnAt]!.args).toEqual(["w1", tmp, "stream", "--", hr.node, FAKE, ...FAKE_ARGS]);
    expect(calls[spawnAt]!.cgroup.endsWith(`/${UNIT_PREFIX}w1.scope`)).toBe(true);
    for (const c of calls) expect(c.keys.filter((k) => k !== "CHOIBOT_AGENT_EXEC_CONF" && !SUDO_ENV_KEEP.includes(k)), c.verb).toEqual([]);
    expect(await r.h.send("w1", "hi")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    expect(results(r)[0]!.text).toBe("echo: hi");
    expect(logs.filter((l) => /systemctl/.test(l))).toEqual([]); // the stop before a start: the unit is not loaded (exit 5)
  });

  it("the one sign-in's launch: hspawn-claude with the clone or \"-\" and only Claude's args; the helper adds the stream flags; the program runs", async () => {
    // A fake `claude` first on the helper's AGENT_PATH (never a real one).
    writeFileSync(join(hr.bin, "claude"), `#!/bin/sh\nexec '${hr.node}' '${FAKE}' "$@"\n`, { mode: 0o755 });
    const r = rig();
    const clone = join(tmp, "clone");
    mkdirSync(clone);
    expect(await r.h.spawn({ id: "w1", cwd: tmp, command: "", args: [], env: env("w1"), claude: { clone: null } })).toEqual(OK);
    expect(await r.h.spawn({ id: "w2", cwd: tmp, command: "", args: ["--model", "opus"], env: env("w2"), claude: { clone } })).toEqual(OK);
    const spawns = hr.calls().filter((c) => c.verb === "hspawn-claude" || c.verb === "hspawn");
    expect(spawns.map((c) => [c.verb, c.args])).toEqual([
      ["hspawn-claude", ["w1", tmp, "-", "--"]],
      ["hspawn-claude", ["w2", tmp, clone, "--", "--model", "opus"]],
    ]);
    expect(await r.h.send("w1", "hi")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    expect(results(r)[0]!.text).toBe("echo: hi");
  });

  it("hspawn-claude exit 78 (no Claude sign-in, before any start): no start, no exit, the code comes back; a launch with a command or a NUL in the clone is refused with no helper call", async () => {
    const r = rig();
    hr.conf({ FAKE_HELPER_NO_TOKEN: "1" });
    expect(await r.h.spawn({ id: "w1", cwd: tmp, command: "", args: [], env: env("w1"), claude: { clone: null } }))
      .toEqual({ ok: false, why: expect.stringMatching(/did not start: .*no Claude sign-in for this account/), code: 78 });
    expect(r.h.has("w1")).toBe(false);
    expect(existsSync(join(hr.runDir, "w1", "holder"))).toBe(false);
    await sleep(200);
    expect(r.exits).toEqual([]);
    const before = hr.calls().length;
    expect(await r.h.spawn({ id: "w2", cwd: tmp, command: hr.node, args: [], env: env("w2"), claude: { clone: null } }))
      .toEqual({ ok: false, why: expect.stringMatching(/bad command/) });
    expect(await r.h.spawn({ id: "w3", cwd: tmp, command: "", args: [], env: env("w3"), claude: { clone: `${tmp}/a\0b` } }))
      .toEqual({ ok: false, why: expect.stringMatching(/a NUL byte/) });
    expect(hr.calls().length).toBe(before);
  });

  it("hspawn exit 4: no start, the why names another holder; exit 5: the why carries the tail of err.log; then a start works", async () => {
    const r = rig();
    hr.fault("hspawn", "4");
    expect(await spawnFake(r.h, "w1")).toEqual({ ok: false, why: expect.stringMatching(/another holder runs/), code: 4 });
    expect(r.h.has("w1")).toBe(false);
    writeFileSync(join(hr.runDir, "w1", "err.log"), "a line of the last run: marker-7f3\n", { mode: 0o600 });
    hr.fault("hspawn", "5");
    expect(await spawnFake(r.h, "w1")).toEqual({ ok: false, why: expect.stringContaining("marker-7f3"), code: 5 });
    expect(r.h.has("w1")).toBe(false);
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    await r.h.send("w1", "after");
    await until("its result", () => results(r).length === 1);
    expect(r.exits).toEqual([]);
  });

  it("the why of a failed start has no bidi controls and no U+2028/U+2029: the tail of err.log (exit 5), the helper's line (exit 2)", async () => {
    const r = rig();
    const bad = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029]/;
    const sd = join(hr.runDir, "w1");
    mkdirSync(sd, { mode: 0o700 });
    chmodSync(sd, 0o700);
    writeFileSync(join(sd, "err.log"), "a\u202Eb\u2066c\u200Fd\u061Ce\u2028f\u2029 marker-5b1\n", { mode: 0o600 });
    hr.fault("hspawn", "5");
    const five = await spawnFake(r.h, "w1");
    expect(five).toEqual({ ok: false, why: expect.stringContaining("abcdef marker-5b1"), code: 5 });
    expect(five.ok ? "" : five.why).not.toMatch(bad);
    const two = await r.h.spawn({ id: "w2", cwd: join(tmp, "no\u202Esuch\u2028dir"), command: hr.node, args: [FAKE], env: env("w2") });
    expect(two).toEqual({ ok: false, why: expect.stringMatching(/the helper refused it: .*bad cwd: .*nosuchdir/), code: 2 });
    expect(two.ok ? "" : two.why).not.toMatch(bad);
    expect(logs.filter((l) => /refused hspawn/.test(l))).toEqual([expect.stringContaining("nosuchdir")]);
    expect(logs.join("\n")).not.toMatch(bad);
  });

  it("hspawn exit 4 while this console's program runs (a second console, the same state): the mark of that run stays, so alive() still says started with its gen", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    const before = await r.t.alive("w1");
    expect(before).toMatchObject({ holder: true, started: true });
    expect(before.gen).not.toBeNull();
    // Its own scope name: the helper itself answers 4 (a holder runs), not systemd-run.
    const second = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: `${PREFIX}second-headless-`, onData: () => {}, log: (l) => logs.push(l) });
    const res = await second.launch({ id: "w1", cwd: tmp, command: hr.node, args: [FAKE, ...FAKE_ARGS], env: env("w1") });
    expect(res).toMatchObject({ ok: false, code: 4, why: expect.stringMatching(/another holder runs/) });
    expect(await r.t.alive("w1")).toMatchObject({ holder: true, started: true, gen: before.gen });
    expect(r.h.has("w1")).toBe(true);
  });

  it("a stop whose hkill fails: the program lives on, so kill() and stop() report no end; stopAsWriter says failed; a stop that works then ends it", async () => {
    // A holder outside this console's scope (as on a real server, where the console's systemctl
    // cannot reach the agent account): only hkill ends it.
    const xp = `${PREFIX}x-headless-`;
    const other = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: xp, tickMs: 30,
      transport: new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: xp, onData: () => {}, log: (l) => logs.push(l) }) });
    hosts.push(other);
    expect(await spawnFake(other, "w1")).toEqual(OK);
    other.shutdown();
    hr.fault("hkill", "fail");
    expect(await rig().h.stopAsWriter("w1")).toBe("failed");
    const r = rig();
    expect(await r.h.reattach("w1")).toBe(true);
    hr.fault("hkill", "fail", "fail");
    await r.h.stop("w1");
    expect(r.h.has("w1")).toBe(true);
    r.h.kill("w1");
    await sleep(1500);
    expect(r.exits).toEqual([]);
    expect(r.h.has("w1")).toBe(true);
    expect(await r.t.alive("w1")).toMatchObject({ holder: true, tool: true, started: true });
    expect(logs.filter((l) => /hkill failed/.test(l))).toHaveLength(3);
    expect(await r.h.send("w1", "still here")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    r.h.kill("w1");
    await until("onExit", () => r.exits.length === 1);
    expect(r.exits.map(([id, , killed]) => [id, killed])).toEqual([["w1", true]]);
    expect(r.h.has("w1")).toBe(false);
  });

  it("a holder that dies while its tool lives: a send ends the program (the tool is stopped, onExit once, has() false); the message stays open and a new start gives it once", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    expect(await r.h.send("w1", "one")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    killHolder("w1");
    expect(await aliveSoon(r.t, "w1", (a) => !a.holder)).toMatchObject({ holder: false, tool: true });
    expect(await r.h.send("w1", "two")).toBe("sent");
    await until("onExit", () => r.exits.length === 1);
    expect(r.exits).toEqual([["w1", null, false]]);
    expect(r.h.has("w1")).toBe(false);
    expect(await r.t.alive("w1")).toMatchObject({ holder: false, tool: false });
    await sleep(300);
    expect(r.exits).toHaveLength(1);
    // The next start: the open message arrives once.
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    await until("its result", () => results(r).length === 2);
    await sleep(300);
    expect(fakeGot("w1")).toEqual(["one", "two"]);
  });

  it("a stream that ends while the holder is dead and its tool lives: the end of the program (no new stream for ever)", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    expect(await r.h.send("w1", "one")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    killHolder("w1");
    expect(await aliveSoon(r.t, "w1", (a) => !a.holder)).toMatchObject({ holder: false, tool: true });
    // The stream breaks (as a helper whose stream follows the holder).
    const conn = (r.t as unknown as { ws: Map<string, { conn: { child: { kill(s: string): void } | null } | null }> }).ws.get("w1")?.conn;
    conn?.child?.kill("SIGKILL");
    await until("onExit", () => r.exits.length === 1);
    expect(r.exits).toEqual([["w1", null, false]]);
    expect(r.h.has("w1")).toBe(false);
    expect(await r.t.alive("w1")).toMatchObject({ holder: false, tool: false });
  });

  it("a stream that ends while the holder is dead, its tool lives and hkill fails: no end while the tool lives; the end comes after a stop that works", async () => {
    // A holder outside this console's scope (as on a real server): only hkill ends its tool.
    const xp = `${PREFIX}y-headless-`;
    const other = new HeadlessHost({ runDir: join(tmp, "run"), stateDir: join(tmp, "state"), unitPrefix: xp, tickMs: 30,
      transport: new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: xp, onData: () => {}, log: (l) => logs.push(l) }) });
    hosts.push(other);
    expect(await spawnFake(other, "w1")).toEqual(OK);
    other.shutdown();
    const r = rig();
    expect(await r.h.reattach("w1")).toBe(true);
    expect(await r.h.send("w1", "one")).toBe("sent");
    await until("its result", () => results(r).length === 1);
    killHolder("w1");
    expect(await aliveSoon(r.t, "w1", (a) => !a.holder)).toMatchObject({ holder: false, tool: true });
    hr.fault("hkill", ...Array<string>(100).fill("fail"));
    const breakStream = () => (r.t as unknown as { ws: Map<string, { conn: { child: { kill(s: string): void } | null } | null }> }).ws.get("w1")?.conn?.child?.kill("SIGKILL");
    breakStream();
    await until("a failed hkill", () => logs.some((l) => /hkill failed/.test(l)));
    await sleep(500);
    expect(r.exits).toEqual([]);
    expect(r.h.has("w1")).toBe(true);
    expect(await r.t.alive("w1")).toMatchObject({ holder: false, tool: true });
    hr.fault("hkill");
    await until("onExit", () => { breakStream(); return r.exits.length === 1; }, 15_000);
    expect(r.exits).toEqual([["w1", null, false]]);
    expect(r.h.has("w1")).toBe(false);
    expect(await r.t.alive("w1")).toMatchObject({ holder: false, tool: false });
  });

  it("an old helper (halive refused): while the console's scope runs, the refusal stays; a scope that is gone proves the end, so a stop says stopped and a remove takes the console's folders", async () => {
    const first = rig();
    expect(await spawnFake(first.h, "w1")).toEqual(OK);
    first.h.shutdown();
    hr.conf({ FAKE_HELPER_OLD: "1" });
    const r = rig();
    await expect(r.t.alive("w1")).rejects.toThrow("halive gave no state: the helper refused it");
    // hkill is refused; the console's stop of its own scope ends the run.
    expect(await r.h.stopAsWriter("w1")).toBe("stopped");
    expect(ourUnits()).toEqual([]);
    expect(await r.t.alive("w1")).toMatchObject({ holder: false, tool: false, started: false });
    expect(await r.h.remove("w1")).toBe("removed");
    expect(r.h.owns("w1")).toBe(false);
    expect(r.exits).toEqual([]);
  });

  // A real server (I4): the old helper's holder runs as the agent uid in the console's scope, so
  // the console's stop does not end it, and the scope stays "deactivating", then "failed". A test
  // of one uid cannot make that: the systemctl seam answers as such a server.
  for (const state of ["deactivating", "failed"]) {
    it(`an old helper whose holder outlives the console's stop (its scope "${state}"): the stop is failed, no end is reported, a remove keeps the folders`, async () => {
      const first = rig();
      expect(await spawnFake(first.h, "w1")).toEqual(OK);
      first.h.shutdown();
      const pid = Number(readFileSync(join(hr.runDir, "w1", "holder"), "utf8").split(" ")[0]);
      hr.conf({ FAKE_HELPER_OLD: "1" });
      const asked: string[][] = [];
      const t = new HelperTransport({
        exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: UNIT_PREFIX, onData: () => {}, log: (l) => logs.push(l),
        systemctl: async (args) => {
          asked.push(args);
          return args[0] === "is-active" ? { code: 3, out: `${state}\n`, err: "" } : { code: 0, out: "", err: "" };
        },
      });
      const r = rig({ transport: t });
      await expect(t.alive("w1")).rejects.toThrow("halive gave no state: the helper refused it");
      expect(await r.h.stopAsWriter("w1")).toBe("failed");
      expect(asked).toContainEqual(["stop", t.unit("w1")]);
      expect(asked).toContainEqual(["is-active", t.unit("w1")]);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(JSON.parse(readFileSync(join(tmp, "state", "w1", "run.json"), "utf8"))).toMatchObject({ taken: false });
      expect(await r.h.remove("w1")).toBe("failed");
      expect(r.h.owns("w1")).toBe(true);
      expect(r.exits).toEqual([]);
    });
  }

  it("a drain that ends on its time limit (the stream gave no end) is one log line", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    // A second transport on the same state that did not start the program: its stream never ends.
    const t = new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix: UNIT_PREFIX, onData: () => {}, log: (l) => logs.push(l), moreWaitMs: 400 });
    await until("the stream", () => t.peek("w1", null, 0, 1 << 20) !== null);
    const t0 = Date.now();
    expect(await t.more("w1")).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(logs.filter((l) => /no end/.test(l))).toEqual([expect.stringMatching(/^\[headless\] w1: the stream gave no end in 0\.4 s: the last lines of the run before may be missing$/)]);
    t.close();
  });

  it("a program's exit code 78 reaches onExit as 78, not killed", async () => {
    const r = rig();
    expect(await r.h.spawn({ id: "w1", cwd: tmp, command: "bash", args: ["-c", "sleep 0.3; exit 78"], env: env("w1") })).toEqual(OK);
    await until("onExit", () => r.exits.length === 1);
    expect(r.exits).toEqual([["w1", 78, false]]);
  });

  it("untrusted output: a line of 17 MiB, a line that is not JSON, NULs, then a result: only the result; the worker stays live", async () => {
    const r = rig();
    const prog = join(tmp, "hostile.cjs");
    writeFileSync(prog, [
      `const fs = require("fs");`,
      `fs.writeSync(1, Buffer.alloc(${17 << 20}, 0x78));`,
      `fs.writeSync(1, "\\nnot json\\n\\u0000\\u0000\\nx\\u0000y\\n");`,
      `fs.writeSync(1, ${JSON.stringify(`${resultLine("after the hostile lines")}\n`)});`,
      `setInterval(() => {}, 1 << 30);`,
    ].join("\n"));
    expect(await r.h.spawn({ id: "w1", cwd: tmp, command: hr.node, args: [prog], env: env("w1") })).toEqual(OK);
    await until("the result", () => results(r).length === 1, 25_000);
    await sleep(200);
    expect(r.events.map((e) => e.kind)).toEqual(["result"]);
    expect(results(r)[0]!.text).toBe("after the hostile lines");
    expect(r.h.has("w1")).toBe(true);
    expect(r.exits).toEqual([]);
  });

  it("a bad hstream header: one log line, then a new stream; no throw; the worker works", async () => {
    const a = rig();
    expect(await spawnFake(a.h, "w1")).toEqual(OK);
    await a.h.send("w1", "one");
    await until("its result", () => results(a).length === 1);
    a.h.shutdown();
    const before = hr.calls().filter((c) => c.verb === "hstream").length;
    hr.fault("hstream", "bad");
    const b = rig();
    expect(await b.h.reattach("w1")).toBe(true);
    await b.h.send("w1", "two");
    await until("its result", () => results(b).length === 1);
    expect(results(b).map((e) => e.text)).toEqual(["echo: two"]);
    expect(logs.filter((l) => /bad header/.test(l))).toHaveLength(1);
    expect(logs.filter((l) => /bad header/.test(l))[0]).toMatch(/^\[headless\] w1: /);
    expect(hr.calls().filter((c) => c.verb === "hstream").length - before).toBeGreaterThanOrEqual(2);
  });

  it("a bad halive line is a failed read: a second read decides; two bad ones reject; at a program's end the code still arrives", async () => {
    const r = rig();
    expect(await spawnFake(r.h, "w1")).toEqual(OK);
    hr.fault("halive", "bad");
    expect(await r.t.alive("w1")).toMatchObject({ holder: true, tool: true, started: true });
    hr.fault("halive", "bad", "bad");
    await expect(r.t.alive("w1")).rejects.toThrow(/no state/);
    expect(await r.h.hasSession("w1")).toBe(true);
    expect(r.h.has("w1")).toBe(true);                    // a failed read is no end

    expect(await r.h.spawn({ id: "w2", cwd: tmp, command: "bash", args: ["-c", "sleep 1; exit 9"], env: env("w2") })).toEqual(OK);
    hr.fault("halive", "bad");                            // the read at the end of its stream
    await until("onExit", () => r.exits.length === 1);
    expect(r.exits).toEqual([["w2", 9, false]]);
    expect(r.h.has("w1")).toBe(true);
  });

  it("a stream goes on at the read place after reconnectBytes: 3 MiB of lines in order, none twice", async () => {
    const r = rig({}, { reconnectBytes: 1 << 20 });
    const prog = join(tmp, "batches.cjs");
    writeFileSync(prog, [
      `const fs = require("fs");`,
      `const pad = "y".repeat(1000);`,
      `let i = 0, b = 0;`,
      `const t = setInterval(() => {`,
      `  for (let k = 0; k < 1024; k++, i++) fs.writeSync(1, JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "r" + i, pad, session_id: "s" }) + "\\n");`,
      `  if (++b === 3) clearInterval(t);`,
      `}, 300);`,
      `setInterval(() => {}, 1 << 30);`,
    ].join("\n"));
    expect(await r.h.spawn({ id: "w1", cwd: tmp, command: hr.node, args: [prog], env: env("w1") })).toEqual(OK);
    await until("every line", () => results(r).length >= 3072, 25_000);
    await sleep(300);
    expect(results(r).map((e) => e.text)).toEqual(Array.from({ length: 3072 }, (_, i) => `r${i}`));
    const spawnAt = hr.calls().findIndex((c) => c.verb === "hspawn");
    const streams = hr.calls().slice(spawnAt).filter((c) => c.verb === "hstream");
    expect(streams.length).toBeGreaterThanOrEqual(3);    // the first one, then one each time 1 MiB was read
    const gen = streams[0]!.args[1];
    expect(streams.slice(1).every((c) => c.args[1] === gen && Number(c.args[2]) >= 1 << 20)).toBe(true);
    expect(r.h.has("w1")).toBe(true);
  });

  it("an id that the helper does not take (a \"_\" or \"-\" first): the start is refused with no helper call", async () => {
    const r = rig();
    for (const id of ["_w", "-w"]) {
      expect(await spawnFake(r.h, id)).toEqual({ ok: false, why: expect.stringMatching(/did not start: .*letter or digit first/), code: null });
      expect(r.h.has(id)).toBe(false);
    }
    expect(hr.calls().filter((c) => c.verb === "hspawn")).toEqual([]);
    expect(hr.calls().filter((c) => c.args[0] === "_w" || c.args[0] === "-w")).toEqual([]);
  });
});

// errTail needs no scope: only the hread call of the fake helper.
describe("HelperTransport.errTail with the fake helper", () => {
  it("the bytes of err.log; empty for no session folder or no file; a failed hread rejects", async () => {
    const t = transport();
    const sd = join(hr.runDir, "w1");
    expect(await t.errTail("w1")).toBe("");
    mkdirSync(sd, { mode: 0o700 });
    chmodSync(sd, 0o700);
    expect(await t.errTail("w1")).toBe("");
    writeFileSync(join(sd, "err.log"), "one\ntwo\n");
    expect(await t.errTail("w1")).toBe("one\ntwo\n");
    hr.fault("hread", "fail");
    await expect(t.errTail("w1")).rejects.toThrow(/^hread err: exit 1: /);
    expect(await t.errTail("w1")).toBe("one\ntwo\n");
  });

  it("hsend exit 3 (no session folder, or no holder in it) rejects with \"the program ended\"", async () => {
    const t = transport();
    const frame = Buffer.from(`${resultLine("x")}\n`);
    await expect(t.write("w1", frame)).rejects.toThrow(/^the program ended$/);
    const sd = join(hr.runDir, "w1");
    mkdirSync(sd, { mode: 0o700 });
    chmodSync(sd, 0o700);
    await expect(t.write("w1", frame)).rejects.toThrow(/^the program ended$/);
    expect(hr.calls().filter((c) => c.verb === "hsend")).toHaveLength(2);
  });

  it("a systemctl stop that fails (no user bus) is one log line", async () => {
    const keep = { x: process.env.XDG_RUNTIME_DIR, d: process.env.DBUS_SESSION_BUS_ADDRESS };
    process.env.XDG_RUNTIME_DIR = join(tmp, "no-bus");
    delete process.env.DBUS_SESSION_BUS_ADDRESS;
    try { await transport().stop("w1"); } finally {
      if (keep.x === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = keep.x;
      if (keep.d !== undefined) process.env.DBUS_SESSION_BUS_ADDRESS = keep.d;
    }
    expect(logs).toEqual([expect.stringMatching(/^\[headless\] w1: systemctl --user stop failed: exit 1: Failed to connect to bus/)]);
  });

  it("a unit prefix must start with a letter or digit and end in \"headless-\": \"-x-headless-\" and \"_x-headless-\" are refused (M12)", () => {
    const make = (unitPrefix: string) => () => new HelperTransport({ exec: hr.exec, stateDir: join(tmp, "state"), unitPrefix, onData: () => {}, log: () => {} });
    for (const bad of ["-x-headless-", "_x-headless-", "-headless-", "headless-", "x-headless", "x/headless-", ""]) {
      expect(make(bad), bad).toThrow(`bad unit prefix ${JSON.stringify(bad)}`);
    }
    for (const good of ["agent-headless-", "x-headless-", "xheadless-", "A9_b-headless-", UNIT_PREFIX]) expect(make(good), good).not.toThrow();
  });
});
