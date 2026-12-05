// server/settings/noterminal.test.ts — Settings > Agents with no terminal: two presses (Turn on, Use
// terminals) over the four switches. Only the paired user, a strict body, the machine check before
// the write of Turn on, the one .env writer, then one restart at an idle moment. A temp .env, a fake
// restarter, a fake machine check. Made-up values only.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { WHY_TERMINAL, endHeadless, headless, headlessHoldWhy, initHeadless, setupHeadless, type WiringDeps } from "../agents/headless/wiring.js";
import { LocalTransport } from "../agents/headless/local.js";
import { STREAM_MIN_CLAUDE } from "../agents/launch.js";
import type { Caps } from "../agents/terminal.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";
import { envWriteBusy, writeEnvFile } from "./envfile.js";
import { NOT_READY, noTerminalReady, registerNoTerminalSettings, type Ready } from "./noterminal.js";
import { PENDING_MS, systemdRestarter, type Restarter } from "./setup.js";

const rec: AgentRecord = { id: "a1", label: "a1", repo: "/ws/app", worktree: "/ws/wt", branch: "agent/a1", baseBranch: "main", sessionId: null, hookToken: "tok-a1", status: "idle", createdAt: 1 };
const SECRET = "not-a-real-secret-0123456789abcdef";
const ORIGINAL = `# mine\nPORT=3000\nCONSOLE_COOKIE_SECRET=${SECRET}\n\n# Agents with no terminal\n# AGENT_HEADLESS=1\nAGENT_HEADLESS_LEADS=0\n`;
const READY: Ready = { ready: true, why: null };
// The file after a press: the three keys "1".
const SAVED = `# mine\nPORT=3000\nCONSOLE_COOKIE_SECRET=${SECRET}\n\n# Agents with no terminal\n# AGENT_HEADLESS=1\nAGENT_HEADLESS_LEADS=1\nCLAUDE_ONE_SIGN_IN=1\nAGENT_HEADLESS=1\nAGENT_HEADLESS_CHIEF=1\n`;
const SAVED_WAITS = "Saved. It is used after the next restart of the console.";
const RESTARTING = "The console restarts now. Try again after it is back.";

// When the console of the test started (index.ts gives both Settings routes one value).
const BOOT_AT = 1_700_000_000_000;

describe("Settings: Agents with no terminal", () => {
  let dir: string;
  let app: FastifyInstance;
  let file: string;
  let user: Record<string, string>;
  let env: Record<string, string | undefined>;
  let logs: string[];
  let ready: ReturnType<typeof vi.fn<() => Promise<Ready>>>;
  let restarter: Restarter & { armed: ReturnType<typeof vi.fn>; schedule: ReturnType<typeof vi.fn> };
  const boot = async (o: { gate?: boolean; misconfigured?: string; envFile?: string | null; restarter?: Restarter | null; holdWhy?: () => string | null; more?: Partial<Parameters<typeof registerNoTerminalSettings>[1]> } = {}) => {
    const devices = new DeviceStore(join(dir, "devices.json"));
    user = { [USER_HEADER]: await devices.add("laptop") };
    const gate = makeGate({ misconfigured: o.misconfigured ?? null, userAuth: "log", deps: { devices, agents: { load: async (id: string) => (id === "a1" ? rec : null) } } });
    app = Fastify();
    registerNoTerminalSettings(app, {
      envFile: o.envFile === null ? undefined : o.envFile ?? file,
      gate: o.gate === false ? undefined : gate,
      env, ready,
      restarter: o.restarter === null ? undefined : o.restarter ?? restarter,
      log: (s) => logs.push(s), bootAt: BOOT_AT,
      ...(o.holdWhy ? { holdWhy: o.holdWhy } : {}),
      ...(o.more ?? {}),
    });
    await app.ready();
  };
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "noterminal-settings-"));
    file = join(dir, ".env");
    writeFileSync(file, ORIGINAL, { mode: 0o600 });
    // An install from before: the headless keys are "0" (no value would mean on).
    env = { CONSOLE_COOKIE_SECRET: SECRET, AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0" };
    logs = [];
    ready = vi.fn(async () => READY);
    restarter = { armed: vi.fn(async () => ({ ok: true as const })), schedule: vi.fn(async () => {}) };
    await boot();
  });
  afterEach(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = (payload: unknown, headers = user) => app.inject({ method: "POST", url: "/api/settings/no-terminal", headers, payload: payload as object });
  const read = async () => (await app.inject({ method: "GET", url: "/api/settings/no-terminal" })).json();
  const unchanged = () => {
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    expect(readdirSync(dir).sort()).toEqual([".env", "devices.json"].sort());
    expect(restarter.schedule).not.toHaveBeenCalled();
  };
  const NOT_USER: Array<[string, Record<string, string>]> = [
    ["no token", {}],
    ["a wrong user token", { [USER_HEADER]: "nope" }],
    ["an agent", { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" }],
    ["an agent with a user token too", { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1", [USER_HEADER]: "nope" }],
  ];

  describe("GET", () => {
    it("off and ready: the button can save", async () => {
      expect(await read()).toEqual({ on: false, ready: true, why: null, canSave: true, bootAt: BOOT_AT });
    });
    it("on when the three headless keys are on (basic protection)", async () => {
      Object.assign(env, { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1" });
      expect(await read()).toMatchObject({ on: false, canSave: true, some: true, any: true, canOff: true });
      env.AGENT_HEADLESS_CHIEF = " 1 ";
      ready.mockClear();
      // On: no machine check (nothing to save), so "ready" is false; the way back is open.
      expect(await read()).toEqual({ on: true, ready: false, why: null, canSave: false, any: true, canOff: true, bootAt: BOOT_AT });
      expect(ready).not.toHaveBeenCalled();
      // No value at all means on (the default rule).
      for (const k of ["AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]) delete env[k];
      expect(await read()).toMatchObject({ on: true, any: true, canOff: true });
    });
    it("strong protection: on only with the one sign-in too; basic protection: not needed", async () => {
      const strong = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "1001" };
      for (const k of ["AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]) delete env[k];
      expect((await read()).on).toBe(true);
      await app.close();
      Object.assign(env, strong);
      await boot();
      expect(await read()).toMatchObject({ on: false, some: true, any: true, canOff: true });
      env.CLAUDE_ONE_SIGN_IN = "1";
      await app.close();
      await boot();
      expect((await read()).on).toBe(true);
    });
    // "some": not on, but a headless key is on (the rest of the answer is the answer of the switches
    // off; no key name in it).
    it.each([
      ["zero", {}, false],
      ["zero (a value that is not 0 or 1)", { AGENT_HEADLESS: "no", AGENT_HEADLESS_LEADS: "yes" }, false],
      ["one", { AGENT_HEADLESS: "1" }, true],
      ["two", { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: " 1 " }, true],
    ] as const)("%s of the headless keys on %j: \"some\" %s", async (_n, keys, some) => {
      Object.assign(env, keys);
      const bits = some ? { any: true, canOff: true } : {};
      const r = await read();
      expect(r).toEqual({ on: false, ready: true, why: null, canSave: true, ...(some ? { some: true } : {}), ...bits, bootAt: BOOT_AT });
      expect(JSON.stringify(r)).not.toMatch(/CLAUDE_ONE_SIGN_IN|AGENT_HEADLESS/);
      ready.mockResolvedValue({ ready: false, why: WHY_TERMINAL.noScope });
      await app.close();
      await boot();
      expect(await read()).toEqual({ on: false, ready: false, why: WHY_TERMINAL.noScope, canSave: false, ...(some ? { some: true } : {}), ...bits, bootAt: BOOT_AT });
    });
    it("one key on and saved, not used yet: \"some\" with \"saved\"", async () => {
      env.AGENT_HEADLESS = "1";
      writeFileSync(file, SAVED);
      expect(await read()).toEqual({ on: false, ready: true, why: null, canSave: true, saved: true, some: true, any: true, canOff: true, bootAt: BOOT_AT });
    });
    it("the way back saved, not used yet: savedOff, the press restarts again", async () => {
      Object.assign(env, { AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" });
      writeFileSync(file, "AGENT_HEADLESS=0\nAGENT_HEADLESS_LEADS=0\nAGENT_HEADLESS_CHIEF=0\n");
      expect(await read()).toEqual({ on: true, ready: false, why: null, canSave: false, any: true, canOff: true, savedOff: true, bootAt: BOOT_AT });
      expect((await post({ on: false })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      expect(restarter.schedule).toHaveBeenCalledTimes(1);
      expect(readFileSync(file, "utf8")).toBe("AGENT_HEADLESS=0\nAGENT_HEADLESS_LEADS=0\nAGENT_HEADLESS_CHIEF=0\n");
    });

    // On: "why" is the sentence of the boot's hold (index.ts gives headlessHoldWhy), else null.
    describe("on, with the wiring of the boot", () => {
      const ON = { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" };
      const quiet = { agentEnv: () => ({}), onExit: () => {}, load: async () => null, postHook: async () => {}, tellUser: () => {}, log: () => {} };
      const wiring = (more: Partial<WiringDeps>) => {
        const host = { runDir: join(dir, "run"), stateDir: join(dir, "state"), unitPrefix: "noterminal-test-" };
        initHeadless({ ...quiet, host, accounts: { agent: new LocalTransport({ runDir: host.runDir, unitPrefix: host.unitPrefix }) }, workers: true, leads: true, chief: true, env: {}, ...more });
      };
      const readOn = async () => {
        Object.assign(env, ON);
        await app.close();
        await boot({ holdWhy: headlessHoldWhy });
        return read();
      };
      afterEach(() => endHeadless());

      it.each([
        ["noScope", {}, WHY_TERMINAL.noScope],
        ["oldClaude", {}, WHY_TERMINAL.oldClaude],
        ["noAnswer", {}, WHY_TERMINAL.noAnswer],
        ["noAnswer", { holdCause: "otherForm" }, WHY_TERMINAL.otherForm],
      ] as const)("the hold %s %j: its sentence", async (hold, more, why) => {
        wiring({ hold, ...more });
        expect(await readOn()).toEqual({ on: true, ready: false, why, canSave: false, any: true, canOff: true, bootAt: BOOT_AT });
        expect(ready).not.toHaveBeenCalled();
      });
      it("a wiring with no hold: null", async () => {
        wiring({});
        expect(await readOn()).toEqual({ on: true, ready: false, why: null, canSave: false, any: true, canOff: true, bootAt: BOOT_AT });
      });
      // A failed stream check (wiring.ts fail()) holds every new agent: its sentence, also over a hold
      // of the boot; after a check that passes again, the answer of the wiring with no failure.
      it.each([
        ["no hold", {}, null],
        ["the hold noScope", { hold: "noScope" }, WHY_TERMINAL.noScope],
      ] as const)("a failed stream check, %s: its sentence, until the check passes", async (_n, more, after) => {
        wiring(more);
        const failed = vi.spyOn(headless()!, "streamCheckFailed").mockReturnValue(true);
        expect(await readOn()).toEqual({ on: true, ready: false, why: WHY_TERMINAL.checkFailed, canSave: false, any: true, canOff: true, bootAt: BOOT_AT });
        failed.mockReturnValue(false);
        expect((await read()).why).toBe(after);
      });
      it("no wiring (strong protection, no helper): the reason of no wiring", async () => {
        const strong = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "1001", AGENT_HEADLESS: "1" };
        expect((await setupHeadless({ env: strong, deps: quiet })).wiring).toBeNull();
        expect(await readOn()).toEqual({ on: true, ready: false, why: WHY_TERMINAL.noHelper, canSave: false, any: true, canOff: true, bootAt: BOOT_AT });
      });
    });
    it("not ready: the machine's reason, no save", async () => {
      ready.mockResolvedValue({ ready: false, why: WHY_TERMINAL.noScope });
      expect(await read()).toEqual({ on: false, ready: false, why: WHY_TERMINAL.noScope, canSave: false, bootAt: BOOT_AT });
    });
    it("no paired device, no settings file, a restart pending: the reason, no save, no machine check", async () => {
      await app.close();
      await boot({ gate: false });
      expect(await read()).toEqual({ on: false, ready: false, why: "Saving needs a paired device: the chief of staff is off", canSave: false, bootAt: BOOT_AT });
      await app.close();
      await boot({ envFile: null });
      expect(await read()).toEqual({ on: false, ready: false, why: "Saving is off: the console has no settings file (.env)", canSave: false, bootAt: BOOT_AT });
      await app.close();
      await boot({ restarter: { ...restarter, pending: () => true } });
      expect(await read()).toEqual({ on: false, ready: false, why: "The console restarts now. Try again after it is back.", canSave: false, bootAt: BOOT_AT });
      expect(ready).not.toHaveBeenCalled();
    });
    it("a chief that does not start (misconfigured): a fixed reason, no save, no machine check; the POST is 503", async () => {
      await app.close();
      await boot({ misconfigured: `CHIEF_CONSOLE_URL is not set ${SECRET}` });
      const r = await read();
      expect(r).toEqual({ on: false, ready: false, why: "Saving needs a paired device: the chief of staff does not start", canSave: false, bootAt: BOOT_AT });
      expect(JSON.stringify(r)).not.toMatch(/CHIEF_CONSOLE_URL|not-a-real/);
      expect(ready).not.toHaveBeenCalled();
      expect((await post({ on: true })).statusCode).toBe(503);
      unchanged();
    });
    it("saved, not used yet, and the console can restart itself: the press restarts it again", async () => {
      writeFileSync(file, SAVED);
      expect(await read()).toEqual({ on: false, ready: true, why: null, canSave: true, saved: true, bootAt: BOOT_AT });
      expect(restarter.armed).toHaveBeenCalledTimes(1);
      // The press: the same POST; nothing to write, the restart starts.
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      expect(readFileSync(file, "utf8")).toBe(SAVED);
      expect(restarter.schedule).toHaveBeenCalledTimes(1);
      // A restart is pending now: no press.
      expect(await read()).toEqual({ on: false, ready: false, why: RESTARTING, canSave: false, bootAt: BOOT_AT });
    });
    it("saved, not used yet, and a machine check that fails: no machine check, the press restarts the console", async () => {
      writeFileSync(file, SAVED);
      ready.mockResolvedValue({ ready: false, why: WHY_TERMINAL.noScope });
      expect(await read()).toEqual({ on: false, ready: true, why: null, canSave: true, saved: true, bootAt: BOOT_AT });
      expect(ready).not.toHaveBeenCalled();
      // The press: no check, the restart starts.
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      expect(restarter.schedule).toHaveBeenCalledTimes(1);
      expect(ready).not.toHaveBeenCalled();
      // The console cannot restart itself: the reason of the saved state, not the machine's.
      await app.close();
      restarter = { armed: vi.fn(async () => ({ ok: false as const, why: "no unit" })), schedule: vi.fn(async () => {}) };
      await boot();
      expect(await read()).toEqual({ on: false, ready: true, why: SAVED_WAITS, canSave: false, saved: true, bootAt: BOOT_AT });
      expect(ready).not.toHaveBeenCalled();
    });
    it("saved, not used yet: no press while a restart is pending or when the console cannot restart itself", async () => {
      writeFileSync(file, SAVED);
      await app.close();
      await boot({ restarter: { ...restarter, pending: () => true } });
      expect(await read()).toEqual({ on: false, ready: false, why: RESTARTING, canSave: false, bootAt: BOOT_AT });
      await app.close();
      restarter.armed.mockResolvedValue({ ok: false, why: "this console is a dev server, not a production build" });
      await boot();
      expect(await read()).toEqual({ on: false, ready: true, why: SAVED_WAITS, canSave: false, saved: true, bootAt: BOOT_AT });
      restarter.armed.mockRejectedValue(new Error("no"));
      expect(await read()).toMatchObject({ why: SAVED_WAITS, canSave: false });
      await app.close();
      await boot({ restarter: null });
      expect(await read()).toEqual({ on: false, ready: true, why: SAVED_WAITS, canSave: false, saved: true, bootAt: BOOT_AT });
      expect(restarter.schedule).not.toHaveBeenCalled();
    });
    it("a machine check that throws: not ready, one plain reason", async () => {
      ready.mockRejectedValue(new Error(`/run/user/1000/bus: ${SECRET}`));
      const r = await read();
      expect(r).toEqual({ on: false, ready: false, why: NOT_READY.failed, canSave: false, bootAt: BOOT_AT });
      expect(JSON.stringify(r)).not.toMatch(/\/|not-a-real/);
    });
    it("keeps the machine check for a short time: two reads, one check", async () => {
      await read();
      await read();
      expect(ready).toHaveBeenCalledTimes(1);
    });
  });

  describe("POST", () => {
    it("no settings file: 404", async () => {
      await app.close();
      await boot({ envFile: null });
      expect((await post({ on: true })).statusCode).toBe(404);
      expect(ready).not.toHaveBeenCalled();
    });
    it("not paired (chief off): 403, nothing checked or written", async () => {
      await app.close();
      await boot({ gate: false });
      const r = await post({ on: true });
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toBe("needs-chief");
      expect(ready).not.toHaveBeenCalled();
      unchanged();
    });
    it("only the paired user: every other caller is refused, nothing checked or written", async () => {
      for (const [who, h] of NOT_USER) expect((await post({ on: true }, h)).statusCode, who).toBe(403);
      expect(ready).not.toHaveBeenCalled();
      unchanged();
    });
    it("a strict body: only { on: boolean }", async () => {
      for (const p of [{}, { on: "1" }, { on: 1 }, { on: null }, { on: true, extra: 1 }, { on: false, extra: 1 }, []]) {
        const r = await post(p);
        expect(r.statusCode, JSON.stringify(p)).toBe(400);
        expect(r.json()).toEqual({ error: "The request was not understood." });
      }
      expect(ready).not.toHaveBeenCalled();
      unchanged();
    });
    it("not ready: 409 with the reason, nothing written, no restart", async () => {
      ready.mockResolvedValue({ ready: false, why: WHY_TERMINAL.noScope });
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: WHY_TERMINAL.noScope, why: WHY_TERMINAL.noScope });
      unchanged();
      expect(restarter.armed).not.toHaveBeenCalled();
    });
    it("the machine check runs again on the press, not from the kept answer", async () => {
      expect((await read()).ready).toBe(true);
      ready.mockResolvedValue({ ready: false, why: NOT_READY.helperOld });
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json().why).toBe(NOT_READY.helperOld);
      expect(ready).toHaveBeenCalledTimes(2);
      unchanged();
    });
    it("ready: the three keys in the file, every other line and comment kept, one restart; the running env stays", async () => {
      const r = await post({ on: true });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      const text = readFileSync(file, "utf8");
      // The active line of the leads is changed in place; the commented line stays a comment.
      expect(text).toBe(`# mine\nPORT=3000\nCONSOLE_COOKIE_SECRET=${SECRET}\n\n# Agents with no terminal\n# AGENT_HEADLESS=1\nAGENT_HEADLESS_LEADS=1\nCLAUDE_ONE_SIGN_IN=1\nAGENT_HEADLESS=1\nAGENT_HEADLESS_CHIEF=1\n`);
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(ORIGINAL);
      expect(restarter.armed).toHaveBeenCalledTimes(1);
      expect(restarter.schedule).toHaveBeenCalledTimes(1);
      // Not set live: the restart applies it.
      expect([env.CLAUDE_ONE_SIGN_IN, env.AGENT_HEADLESS, env.AGENT_HEADLESS_LEADS, env.AGENT_HEADLESS_CHIEF]).toEqual([undefined, "0", "0", "0"]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^\[settings\] agents with no terminal: turned on by device \S+; the console restarts$/);
    });
    it("each 200 answer gives bootAt: the start time of the console that took the press", async () => {
      // Saved, and the restart starts.
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      // Until the restart, a read gives the same value (the page waits for a new one).
      expect((await read()).bootAt).toBe(BOOT_AT);
      // Saved, not used yet (no restart came): the same field.
      await app.close();
      await boot({ restarter: null });
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      // Already on: the same field.
      Object.assign(env, { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1" });
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
    });
    it("a second press while the console restarts: 409, nothing more written, no second restart", async () => {
      expect((await post({ on: true })).statusCode).toBe(200);
      const after = readFileSync(file, "utf8");
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe("The console restarts now. Try again after it is back.");
      expect(readFileSync(file, "utf8")).toBe(after);
      expect(restarter.schedule).toHaveBeenCalledTimes(1);
      expect(await read()).toMatchObject({ canSave: false, why: "The console restarts now. Try again after it is back." });
    });
    it("a restart that another Settings save started (the one restarter): 409, nothing written", async () => {
      await app.close();
      const shared = { ...restarter, pending: () => true };
      await boot({ restarter: shared });
      expect((await post({ on: true })).statusCode).toBe(409);
      expect(ready).not.toHaveBeenCalled();
      unchanged();
    });
    it("a restart that did not come (the one restarter clears itself): the button saves again", async () => {
      await app.close();
      let t = 1_000;
      const shared = systemdRestarter("no-such-unit-for-tests.service", async () => {}, () => t);
      await shared.schedule();
      await boot({ restarter: { ...shared, armed: async () => ({ ok: false as const, why: "x" }) } });
      expect((await post({ on: true })).statusCode).toBe(409);
      t += PENDING_MS;
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      expect(readFileSync(file, "utf8")).toMatch(/^AGENT_HEADLESS=1$/m);
    });
    it("a busy writer: 409, nothing of this press written", async () => {
      const slow = writeEnvFile(file, { SHARE_TOOL: "/bin/true" });
      expect(envWriteBusy()).toBe(true);
      const r = await post({ on: true });
      await slow;
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe("Another save is running. Try again in a moment.");
      expect(readFileSync(file, "utf8")).not.toMatch(/^(CLAUDE_ONE_SIGN_IN|AGENT_HEADLESS|AGENT_HEADLESS_LEADS)=1$/m);
      expect(restarter.schedule).not.toHaveBeenCalled();
    });
    it("a console that is not its own unit: saved, no restart", async () => {
      restarter.armed.mockResolvedValue({ ok: false, why: "this console is a dev server, not a production build" });
      const r = await post({ on: true });
      expect(r.json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      expect(readFileSync(file, "utf8")).toContain("CLAUDE_ONE_SIGN_IN=1\n");
      expect(restarter.schedule).not.toHaveBeenCalled();
      expect(logs[0]).toMatch(/turned on by device \S+; restart the console to use it$/);
      // Saved, not used yet: no second save, a plain reason.
      expect(await read()).toEqual({ on: false, ready: true, why: SAVED_WAITS, canSave: false, saved: true, bootAt: BOOT_AT });
      // A second press: nothing to write (the file and its backup stay as the first press left
      // them); the restart is tried again and is still not armed.
      const after = readFileSync(file, "utf8");
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      expect(readFileSync(file, "utf8")).toBe(after);
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(ORIGINAL);
      // The first press, the read, the second press.
      expect(restarter.armed).toHaveBeenCalledTimes(3);
      expect(restarter.schedule).not.toHaveBeenCalled();
      expect(logs).toEqual([expect.stringMatching(/restart the console to use it$/), "[settings] agents with no terminal: saved before; restart the console to use it"]);
      // No restarter at all: the same.
      await app.close();
      writeFileSync(file, ORIGINAL);
      await boot({ restarter: null });
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
    });
    it("a restart that cannot start: saved, restarting false", async () => {
      restarter.schedule.mockRejectedValue(new Error("systemd-run: /run/user/1000 failed"));
      const r = await post({ on: true });
      expect(r.json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      expect(logs.join("\n")).not.toContain("/run/user");
    });
    it("saved, the restart did not start: a second press writes nothing and starts the restart again", async () => {
      restarter.schedule.mockRejectedValueOnce(new Error("no"));
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      const after = readFileSync(file, "utf8");
      expect(after).toMatch(/^AGENT_HEADLESS=1$/m);
      ready.mockClear();
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
      expect(readFileSync(file, "utf8")).toBe(after);
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(ORIGINAL);
      expect(ready).not.toHaveBeenCalled();
      expect([restarter.armed.mock.calls.length, restarter.schedule.mock.calls.length]).toEqual([2, 2]);
      expect(logs[1]).toBe("[settings] agents with no terminal: saved before; the console restarts");
      // Now a restart from here: a third press waits for it.
      expect((await post({ on: true })).statusCode).toBe(409);
      expect(restarter.schedule).toHaveBeenCalledTimes(2);
    });
    it("a Claude below the floor of the stream path (the real machine check): 409 with the reason before any write, no restart", async () => {
      ready.mockImplementation(noTerminalReady({ env: {}, probe: async () => ({ ok: true }), claudeVersion: async () => "2.1.331" }));
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json()).toEqual({ error: NOT_READY.oldClaude, why: NOT_READY.oldClaude });
      unchanged();
      expect(restarter.armed).not.toHaveBeenCalled();
      expect(await read()).toEqual({ on: false, ready: false, why: NOT_READY.oldClaude, canSave: false, bootAt: BOOT_AT });
    });
    it("already on: nothing to do, nothing written", async () => {
      Object.assign(env, { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" });
      expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
      unchanged();
    });
    describe("Use terminals (the way back)", () => {
      const ON_ALL = { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" };
      it("writes 0 to the three headless keys only, never the one sign-in; no machine check; one restart", async () => {
        Object.assign(env, ON_ALL);
        writeFileSync(file, `${ORIGINAL}CLAUDE_ONE_SIGN_IN=1\nAGENT_HEADLESS=1\n`);
        const r = await post({ on: false });
        expect(r.json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
        const text = readFileSync(file, "utf8");
        expect(text).toMatch(/^CLAUDE_ONE_SIGN_IN=1$/m);
        expect(text).toMatch(/^AGENT_HEADLESS=0$/m);
        expect(text).toMatch(/^AGENT_HEADLESS_LEADS=0$/m);
        expect(text).toMatch(/^AGENT_HEADLESS_CHIEF=0$/m);
        expect(ready).not.toHaveBeenCalled();
        expect(restarter.schedule).toHaveBeenCalledTimes(1);
        expect(logs[0]).toMatch(/turned off by device \S+; the console restarts$/);
      });
      it("no headless key on: nothing to do; not paired: refused", async () => {
        expect((await post({ on: false })).json()).toEqual({ ok: true, restarting: false, bootAt: BOOT_AT });
        unchanged();
        env.AGENT_HEADLESS = "1";
        for (const [who, h] of NOT_USER) expect((await post({ on: false }, h)).statusCode, who).toBe(403);
        unchanged();
      });
    });
    describe("the restart at an idle moment", () => {
      // A fake clock: sleep moves it; busy answers from a list.
      let clock: number;
      let slept: number;
      const sleepFake = async (ms: number) => { slept += 1; clock += ms; };
      const bootIdle = async (busy: () => Promise<boolean>) => {
        await app.close();
        clock = 1_000_000; slept = 0;
        await boot({ more: { busy, sleep: sleepFake, now: () => clock } });
      };
      const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
      it("not busy: the restart at once, no waits", async () => {
        await bootIdle(async () => false);
        expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
        expect(restarter.schedule).toHaveBeenCalledTimes(1);
      });
      it("busy, then idle: answers waits at once, one schedule after the turn", async () => {
        let n = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        await bootIdle(async () => { n += 1; if (n <= 3) return true; await gate; return false; });
        const r = await post({ on: true });
        expect(r.json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT, waits: true });
        expect(readFileSync(file, "utf8")).toBe(SAVED);
        expect(restarter.schedule).not.toHaveBeenCalled();
        // A second press while it waits: the same answer, no second write, no second wait.
        const before = n;
        expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT, waits: true });
        expect((await post({ on: false })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT, waits: true });
        expect(readFileSync(file, "utf8")).toBe(SAVED);
        expect(await read()).toMatchObject({ waits: true, canSave: false });
        await settle();
        expect(restarter.schedule).not.toHaveBeenCalled();
        release();
        await settle();
        expect(restarter.schedule).toHaveBeenCalledTimes(1);
        expect(n).toBeGreaterThan(before - 1);
        expect(slept).toBeGreaterThanOrEqual(1);
      });
      it("busy all the time: the restart comes after 10 minutes", async () => {
        await bootIdle(async () => true);
        expect((await post({ on: true })).json()).toMatchObject({ waits: true });
        await settle();
        expect(restarter.schedule).toHaveBeenCalledTimes(1);
        expect(clock - 1_000_000).toBeGreaterThanOrEqual(10 * 60_000);
        expect(slept).toBe(120);
      });
      it("a busy that throws counts as not busy", async () => {
        await bootIdle(async () => { throw new Error("no"); });
        expect((await post({ on: true })).json()).toEqual({ ok: true, restarting: true, bootAt: BOOT_AT });
        expect(restarter.schedule).toHaveBeenCalledTimes(1);
      });
    });
    it("a settings file that is a symlink: 409, nothing written", async () => {
      const link = join(dir, "link.env");
      symlinkSync(file, link);
      await app.close();
      await boot({ envFile: link });
      const r = await post({ on: true });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe("Saving is off: the settings file is a symlink");
      expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    });
    it("a write that fails: 500 with a plain text; the answer and the log hold no path and no value", async () => {
      // A folder where no temp file can be made: the writer fails (its error names the path; the
      // route does not).
      await app.close();
      const sub = join(dir, "sub");
      mkdirSync(sub);
      const inSub = join(sub, ".env");
      writeFileSync(inSub, ORIGINAL, { mode: 0o600 });
      await boot({ envFile: inSub });
      chmodSync(sub, 0o500);
      try {
        const r = await post({ on: true });
        expect(r.statusCode).toBe(500);
        expect(r.json()).toEqual({ error: "Not saved: the settings file of your server could not be written." });
        for (const s of [r.body, ...logs]) {
          expect(s).not.toContain(dir);
          expect(s).not.toContain(SECRET);
        }
        expect(restarter.schedule).not.toHaveBeenCalled();
      } finally {
        chmodSync(sub, 0o700);
      }
    });
    it("no answer and no log line holds a path or a value of the file", async () => {
      ready.mockResolvedValueOnce({ ready: false, why: NOT_READY.helperOld });
      const answers = [await post({ on: true }), await post({ on: true }), await post({ on: true })].map((r) => r.body);
      answers.push(JSON.stringify(await read()));
      for (const s of [...answers, ...logs]) {
        expect(s).not.toContain(dir);
        expect(s).not.toContain(SECRET);
        expect(s).not.toMatch(/\.env/);
      }
    });
  });
});

describe("the machine check of the button", () => {
  const exec = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
  const chiefExec = { ...exec, uid: 1002 };
  const STRONG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "1001" };
  const caps = (by: Record<number, Caps>) => vi.fn(async (x: { uid: number }) => by[x.uid] ?? { hverbs: false as const, failed: "no answer" });
  const atFloor = async () => STREAM_MIN_CLAUDE;

  it("basic protection: the probe of a systemd user scope", async () => {
    const probe = vi.fn(async () => ({ ok: true as const }));
    const helper = caps({});
    expect(await noTerminalReady({ claudeVersion: atFloor, env: {}, probe, caps: helper })()).toEqual({ ready: true, why: null });
    probe.mockResolvedValue({ ok: false, why: "Failed to connect to bus" } as never);
    expect(await noTerminalReady({ claudeVersion: atFloor, env: {}, probe, caps: helper })()).toEqual({ ready: false, why: WHY_TERMINAL.noScope });
    expect(helper).not.toHaveBeenCalled();
  });
  it("strong protection: the helper of the workers' account and of the leads' account, each with the h-verbs", async () => {
    const probe = vi.fn(async () => ({ ok: true as const }));
    const good: Caps = { hverbs: true, tools: [] };
    let helper = caps({ 1001: good, 1002: good });
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, probe, caps: helper })()).toEqual({ ready: true, why: null });
    expect(helper.mock.calls.map(([x]) => x.uid)).toEqual([1001, 1002]);
    expect(probe).not.toHaveBeenCalled();
    // No second account: the workers' account only.
    helper = caps({ 1001: good });
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, probe, caps: helper })()).toEqual({ ready: true, why: null });
    // An old helper, a conf with no h-verbs, a caps that failed: not ready.
    for (const bad of [{ hverbs: false, old: true }, { hverbs: false, tools: [] }] as Caps[]) {
      expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, probe, caps: caps({ 1001: good, 1002: bad }) })()).toEqual({ ready: false, why: NOT_READY.helperOld });
      expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, probe, caps: caps({ 1001: bad, 1002: good }) })()).toEqual({ ready: false, why: NOT_READY.helperOld });
    }
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, probe, caps: caps({ 1001: good }) })()).toEqual({ ready: false, why: NOT_READY.noHelper });
    // Strong protection with no helper at all: not ready.
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, probe, caps: caps({}) })()).toEqual({ ready: false, why: NOT_READY.noHelper });
  });
  it("a caps with no answer is tried once more: the second answer counts; no answer twice is not ready, a fixed sentence", async () => {
    const good: Caps = { hverbs: true, tools: [] };
    const quiet: Caps = { hverbs: false, failed: "no answer" };
    const once = vi.fn<(x: { uid: number }) => Promise<Caps>>().mockResolvedValueOnce(quiet).mockResolvedValue(good);
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, caps: once })()).toEqual({ ready: true, why: null });
    expect(once.mock.calls.map(([x]) => x.uid)).toEqual([1001, 1001, 1002]);
    // An old helper is not tried again.
    const old = vi.fn(async (): Promise<Caps> => ({ hverbs: false, old: true }));
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, caps: old })()).toEqual({ ready: false, why: NOT_READY.helperOld });
    expect(old).toHaveBeenCalledTimes(1);
    const never = vi.fn(async (): Promise<Caps> => quiet);
    expect(await noTerminalReady({ claudeVersion: atFloor, env: STRONG, agentExec: exec, chiefExec, caps: never })()).toEqual({ ready: false, why: NOT_READY.noHelper });
    expect(never).toHaveBeenCalledTimes(2);
  });
  it("the version of the launch's Claude, both protections: below the floor too old; not known the check failed; at the floor or later ready", async () => {
    const good: Caps = { hverbs: true, tools: [] };
    const machines = [
      { env: {}, probe: async () => ({ ok: true as const }) },
      { env: STRONG, agentExec: exec, chiefExec, caps: caps({ 1001: good, 1002: good }) },
    ];
    const cases: Array<[() => Promise<string | null>, Ready]> = [
      [async () => "2.1.331", { ready: false, why: NOT_READY.oldClaude }],
      [async () => "2.0.999", { ready: false, why: NOT_READY.oldClaude }],
      [async () => null, { ready: false, why: NOT_READY.failed }],
      [async () => { throw new Error("spawn /x/claude ENOENT"); }, { ready: false, why: NOT_READY.failed }],
      [atFloor, READY],
      [async () => "2.1.400", READY],
      [async () => "3.0.0", READY],
    ];
    for (const m of machines) for (const [claudeVersion, want] of cases) expect(await noTerminalReady({ ...m, claudeVersion })()).toEqual(want);
  });
  it("the machine's own reason comes first; the version is read at the same time as the probe", async () => {
    let probed = false;
    let readBeforeProbe: boolean | null = null;
    const probe = async () => { await new Promise((ok) => setTimeout(ok, 30)); probed = true; return { ok: false as const, why: "no bus" }; };
    const claudeVersion = async () => { readBeforeProbe = !probed; return "2.1.331"; };
    expect(await noTerminalReady({ env: {}, probe, claudeVersion })()).toEqual({ ready: false, why: WHY_TERMINAL.noScope });
    expect(readBeforeProbe).toBe(true);
  });
  it("each reason is one plain sentence with no path", () => {
    for (const w of [...Object.values(NOT_READY), WHY_TERMINAL.noScope]) {
      expect(w).toMatch(/^[A-Z][^\n/]*\.$/);
      expect(w.split(/\s+/).length).toBeLessThanOrEqual(20);
    }
  });
});

describe("the one restarter", () => {
  it("says pending once a restart is scheduled; a schedule that fails leaves it off", async () => {
    const calls: string[][] = [];
    let fail = true;
    const r = systemdRestarter("no-such-unit-for-tests.service", async (_file, args) => { calls.push(args); if (fail) throw new Error("no"); });
    expect(r.pending?.()).toBe(false);
    await expect(r.schedule()).rejects.toThrow();
    expect(r.pending?.()).toBe(false);
    fail = false;
    await r.schedule();
    expect(r.pending?.()).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("--unit=no-such-unit-for-tests-settings-restart");
  });
  it("is pending while systemd-run runs: a second save in that time starts no second restart and waits for the first", async () => {
    let calls = 0;
    let end!: () => void;
    const r = systemdRestarter("no-such-unit-for-tests.service", () => { calls++; return new Promise<void>((res) => { end = res; }); });
    const first = r.schedule();
    expect(r.pending?.()).toBe(true);
    const second = r.schedule();
    expect(second).toBe(first);
    expect(calls).toBe(1);
    end();
    await Promise.all([first, second]);
    expect(r.pending?.()).toBe(true);
  });
  it("a schedule that fails while a second save waits on it: both see the failure, and it is no longer pending", async () => {
    let fail!: (e: Error) => void;
    let calls = 0;
    const r = systemdRestarter("no-such-unit-for-tests.service", () => { calls++; return new Promise<void>((_ok, no) => { fail = no; }); });
    const first = r.schedule();
    const second = r.schedule();
    fail(new Error("systemd-run failed"));
    await expect(first).rejects.toThrow("systemd-run failed");
    await expect(second).rejects.toThrow("systemd-run failed");
    expect(calls).toBe(1);
    expect(r.pending?.()).toBe(false);
  });
  it("clears itself when the restart did not come in PENDING_MS; then a new one can start", async () => {
    let t = 1_000;
    let calls = 0;
    const r = systemdRestarter("no-such-unit-for-tests.service", async () => { calls++; }, () => t);
    await r.schedule();
    t += PENDING_MS - 1;
    expect(r.pending?.()).toBe(true);
    t += 1;
    expect(r.pending?.()).toBe(false);
    await r.schedule();
    expect(calls).toBe(2);
    expect(r.pending?.()).toBe(true);
  });
});
