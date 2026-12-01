import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NO_SIGN_IN_EXIT, noSignInExit } from "./loginwords.mjs";
import {
  checkOneSignIn, oneSignInMode, oneSignInSwitch, parseTokenStatus, probeOneSignIn, readMintRecord, refreshOneSignIn,
  setOneSignIn, tokenStatusCommand, writeMintRecord, mintRecordFile, ONE_SIGN_IN_MIN_CLAUDE,
} from "./onesignin.js";
import type { AgentExec, HelperRun } from "./terminal.js";

const chief: AgentExec = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
const agent: AgentExec = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1002 };
const ON = { CLAUDE_ONE_SIGN_IN: "1" };

function fakeRun(answers: (uid: string) => { code: number; stdout: string; stderr: string } | Error) {
  const calls: string[][] = [];
  const run: HelperRun = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const uid = args[2].slice(1);
    const a = answers(uid);
    if (a instanceof Error) throw a;
    return a;
  };
  return { run, calls };
}
const okRun = () => fakeRun((uid) => ({ code: 0, stdout: uid === "1001" ? "set 1764500000\n" : "none\n", stderr: "" }));
const ver = (v: string | null) => async () => v;

describe("one sign-in gate", () => {
  it('switch: only "1" is on', () => {
    expect(oneSignInSwitch({ CLAUDE_ONE_SIGN_IN: "1" })).toBe(true);
    for (const v of ["", "0", "true", undefined]) expect(oneSignInSwitch({ CLAUDE_ONE_SIGN_IN: v })).toBe(false);
    expect(oneSignInSwitch({})).toBe(false);
  });

  it("gate: both accounts answer and Claude 2.1.332 -> available", async () => {
    const f = okRun();
    const r = await probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: f.run, rootClaudeVersion: ver("2.1.332") });
    expect(r).toEqual({ available: true, why: null });
    expect(f.calls).toHaveLength(2);
  });

  it("gate: switch off -> not available, no call", async () => {
    const f = okRun();
    const r = await probeOneSignIn({ env: {}, agentExec: agent, chiefExec: chief, run: f.run, rootClaudeVersion: ver("2.1.332") });
    expect(r).toEqual({ available: false, why: "switch off" });
    expect(f.calls).toHaveLength(0);
  });

  it("gate: an old helper keeps two sign-ins", async () => {
    const f = fakeRun(() => ({ code: 2, stdout: "", stderr: "unknown verb: claude-token\n" }));
    const r = await probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: f.run, rootClaudeVersion: ver("2.1.332") });
    expect(r).toEqual({ available: false, why: "helper has no claude-token" });
    const g = fakeRun(() => new Error("unknown verb: claude-token"));
    const r2 = await probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: g.run, rootClaudeVersion: ver("2.1.332") });
    expect(r2).toEqual({ available: false, why: "helper has no claude-token" });
  });

  it("gate: a status that is not the contract shape -> not available", async () => {
    const f = fakeRun(() => ({ code: 0, stdout: "ok\n", stderr: "" }));
    const r = await probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: f.run, rootClaudeVersion: ver("2.1.332") });
    expect(r.available).toBe(false);
  });

  it("gate: root Claude versions", async () => {
    const t = async (v: string | null) =>
      probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: okRun().run, rootClaudeVersion: ver(v) });
    expect(await t("2.1.331")).toEqual({ available: false, why: "root Claude below 2.1.332" });
    expect((await t("2.1.332")).available).toBe(true);
    expect((await t("2.2.0")).available).toBe(true);
    expect((await t("2.10.0")).available).toBe(true);
    expect(await t(null)).toEqual({ available: false, why: "root Claude not found" });
    expect(ONE_SIGN_IN_MIN_CLAUDE).toBe("2.1.332");
  });

  it("gate: no chief exec -> not available (no run call made)", async () => {
    const f = okRun();
    const r = await probeOneSignIn({ env: ON, agentExec: agent, run: f.run, rootClaudeVersion: ver("2.1.332") });
    expect(r).toEqual({ available: false, why: "no chief account" });
    expect(f.calls).toHaveLength(0);
  });

  it("gate: the place does not change the mode", async () => {
    const mk = (env: Record<string, string>) =>
      probeOneSignIn({ env, agentExec: agent, chiefExec: chief, run: okRun().run, rootClaudeVersion: ver("2.1.332") });
    expect(await mk({ CLAUDE_ONE_SIGN_IN: "1", CHOIBOT_HOSTED: "1", ACCESS: "hosted" })).toEqual(await mk({ CLAUDE_ONE_SIGN_IN: "1" }));
    // The mirror: a gate that is not available stays not available, with the same reason, when the
    // place or hosted flags are set (an old root Claude, an old helper, the switch off).
    const place = { CHOIBOT_HOSTED: "1", ACCESS: "hosted" };
    const no = (env: Record<string, string>, run: HelperRun = okRun().run, v = ver("2.1.332")) =>
      probeOneSignIn({ env, agentExec: agent, chiefExec: chief, run, rootClaudeVersion: v });
    const old = () => fakeRun(() => ({ code: 2, stdout: "", stderr: "unknown verb: claude-token\n" })).run;
    for (const [env, run, v, why] of [
      [ON, okRun().run, ver("2.1.331"), "root Claude below 2.1.332"],
      [ON, old(), ver("2.1.332"), "helper has no claude-token"],
      [{}, okRun().run, ver("2.1.332"), "switch off"],
    ] as const) {
      const plain = await no({ ...env }, run, v);
      expect(plain).toEqual({ available: false, why });
      expect(await no({ ...env, ...place }, run, v)).toEqual(plain);
    }
  });

  it("gate: each reason is DEFINITE or NOT KNOWN (R28)", async () => {
    const t = (run: HelperRun, v: (() => Promise<string | null>) = ver("2.1.332"), env: Record<string, string> = ON) =>
      checkOneSignIn({ env, agentExec: agent, chiefExec: chief, run, rootClaudeVersion: v });
    // DEFINITE: the switch, the config, the helper that does not know the verb, a parsed old version.
    expect(await t(okRun().run, ver("2.1.332"), {})).toEqual({ why: "switch off", definite: true });
    expect(await checkOneSignIn({ env: ON, agentExec: agent, run: okRun().run })).toEqual({ why: "no chief account", definite: true });
    expect(await t(fakeRun(() => ({ code: 2, stdout: "", stderr: "unknown verb: claude-token\n" })).run)).toEqual({ why: "helper has no claude-token", definite: true });
    expect(await t(fakeRun(() => new Error("unknown verb: claude-token")).run)).toEqual({ why: "helper has no claude-token", definite: true });
    expect(await t(okRun().run, ver("2.1.331"))).toEqual({ why: "root Claude below 2.1.332", definite: true });
    // NOT KNOWN: a timeout or a kill (no code), a sudo error, a throw, an answer not understood,
    // no version, a version that is not x.y.z, a version read that throws.
    const failed = { why: "claude-token status failed", definite: false };
    expect(await t(fakeRun(() => ({ code: -1, stdout: "", stderr: "" })).run)).toEqual(failed);
    expect(await t(fakeRun(() => ({ code: 1, stdout: "", stderr: "sudo: a password is required\n" })).run)).toEqual(failed);
    expect(await t(fakeRun(() => new Error("spawn EAGAIN")).run)).toEqual(failed);
    // The agent's status only: the chief answers.
    expect(await t(fakeRun((uid) => (uid === "1001" ? { code: 0, stdout: "none\n", stderr: "" } : { code: 1, stdout: "", stderr: "" })).run)).toEqual(failed);
    expect(await t(fakeRun(() => ({ code: 0, stdout: "ok\n", stderr: "" })).run)).toEqual({ why: "claude-token status not understood", definite: false });
    const noVersion = { why: "root Claude not found", definite: false };
    expect(await t(okRun().run, ver(null))).toEqual(noVersion);
    expect(await t(okRun().run, ver("beta"))).toEqual(noVersion);
    expect(await t(okRun().run, async () => { throw new Error("timeout"); })).toEqual(noVersion);
    expect(await t(okRun().run)).toEqual({ why: null });
  });

  it("gate: never calls probe or caps", async () => {
    const f = okRun();
    await probeOneSignIn({ env: ON, agentExec: agent, chiefExec: chief, run: f.run, rootClaudeVersion: ver("2.1.332") });
    for (const c of f.calls) {
      expect(c[5]).toBe("claude-token");
      expect(c[6]).toBe("status");
    }
  });
});

describe("token status", () => {
  it("parseTokenStatus", () => {
    expect(parseTokenStatus("set 123\n")).toEqual({ set: true, at: 123 });
    expect(parseTokenStatus("none\n")).toEqual({ set: false });
    for (const s of ["ok", "set x", "", "set 1 2", "none now"]) expect(parseTokenStatus(s)).toBeNull();
  });

  it("tokenStatusCommand", () => {
    expect(tokenStatusCommand(chief)).toEqual({
      bin: "/usr/bin/sudo", args: ["-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-token", "status"],
    });
  });
});

describe("record and mode", () => {
  const dirs: string[] = [];
  afterEach(() => { setOneSignIn({ available: false, active: false }); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), "onesignin-")); dirs.push(d); return d; };

  it("mintRecordFile", () => {
    expect(mintRecordFile("/x/y")).toBe("/x/y/claude-token.json");
  });

  it("record: active only with the file", async () => {
    const file = mintRecordFile(tmp());
    expect(oneSignInMode()).toEqual({ available: false, active: false });
    expect(await readMintRecord(file)).toBeNull();
    await refreshOneSignIn(file, true);
    expect(oneSignInMode()).toEqual({ available: true, active: false });
    await writeMintRecord(file, { mintedAt: 1764500000, setOn: { chief: true, agent: false } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readMintRecord(file)).toEqual({ mintedAt: 1764500000, setOn: { chief: true, agent: false } });
    await refreshOneSignIn(file, true);
    expect(oneSignInMode()).toEqual({ available: true, active: true });
    await refreshOneSignIn(file, false);
    expect(oneSignInMode()).toEqual({ available: false, active: false });
  });
});

describe("noSignInExit", () => {
  it("is 78 and active only", () => {
    expect(NO_SIGN_IN_EXIT).toBe(78);
    expect(noSignInExit(78, true)).toBe(true);
    expect(noSignInExit(78, false)).toBe(false);
    expect(noSignInExit(1, true)).toBe(false);
    expect(noSignInExit(null, true)).toBe(false);
  });
});
