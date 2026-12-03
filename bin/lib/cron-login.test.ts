// bin/lib/cron-login.test.ts — the runner's default login (cron-login.mjs) is the console's
// (server/agents/accounts.ts preferredAccount): the same files on disk give the same login. Each
// case is a throwaway folder with the console's data dir, a main Claude folder and an accounts
// folder; the runner reads first, then the server loads the same files.
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accountPaths, forgetDefaultLogin, forgetSignedOut, loadDefaultLogin, loadSignedOut, preferredAccount } from "../../server/agents/accounts.js";
import { ONE_SIGN_IN_MIN_CLAUDE, mintRecordFile, oneSignInMode, probeOneSignIn, refreshOneSignIn, setOneSignIn } from "../../server/agents/onesignin.js";
import { resolveAppDataDir } from "../../server/defaults.js";
import { strongTask, strongTaskCall } from "./chief-cron.mjs";
import { ONE_SIGN_IN_LOGIN, appDataDir, consoleDefaultLogin, pickLogin, readLogins, strongLogin } from "./cron-login.mjs";

let root = "";
let env: Record<string, string | undefined> = {};
const NOW = Date.UTC(2026, 10, 21, 7, 0);

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cron-login-"));
  env = { XDG_DATA_HOME: join(root, "data"), CLAUDE_CONFIG_DIR: join(root, "main"), CLAUDE_ACCOUNTS_DIR: join(root, "accounts") };
  forgetDefaultLogin();
  forgetSignedOut();
});
afterEach(async () => {
  forgetDefaultLogin();
  forgetSignedOut();
  setOneSignIn({ available: false, active: false });
  await rm(root, { recursive: true, force: true });
});

type Case = {
  logins?: string[];                    // account folders (the main login always exists)
  tokens?: Record<string, number>;      // a credentials file with a token, and its time
  pick?: string;                        // the content of default-login.json, as written
  marks?: string;                       // the content of logins-signed-out.json, as written
  setting?: string;                     // CLAUDE_DEFAULT_ACCOUNT
};

async function lay(c: Case): Promise<void> {
  const data = appDataDir(env);
  await mkdir(data, { recursive: true });
  await mkdir(env.CLAUDE_CONFIG_DIR!, { recursive: true });
  for (const id of c.logins ?? []) await mkdir(join(env.CLAUDE_ACCOUNTS_DIR!, id), { recursive: true });
  for (const [id, at] of Object.entries(c.tokens ?? {})) {
    const file = join(id === "default" ? env.CLAUDE_CONFIG_DIR! : join(env.CLAUDE_ACCOUNTS_DIR!, id), ".credentials.json");
    await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: "fake" } }));
    await utimes(file, at / 1000, at / 1000);
  }
  if (c.pick !== undefined) await writeFile(join(data, "default-login.json"), c.pick);
  if (c.marks !== undefined) await writeFile(join(data, "logins-signed-out.json"), c.marks);
  env.CLAUDE_DEFAULT_ACCOUNT = c.setting;
}

// The runner's answer first (the server may drop a renewed mark from the file), then the server's.
async function both(c: Case): Promise<[string, string]> {
  await lay(c);
  const runner = consoleDefaultLogin(env);
  const data = resolveAppDataDir(env);
  await loadDefaultLogin(join(data, "default-login.json"));
  await loadSignedOut(join(data, "logins-signed-out.json"), accountPaths(env));
  return [runner, preferredAccount(env) ?? "default"];
}

const mark = (m: Record<string, number>) => JSON.stringify(m);
const CASES: [string, Case, string][] = [
  ["no file and no setting: the main login", {}, "default"],
  ["the setting alone", { logins: ["work"], setting: "work" }, "work"],
  ["the page's pick before the setting", { logins: ["work", "alt"], pick: '{"id":"alt"}', setting: "work" }, "alt"],
  ["the page picked the main login", { logins: ["work"], pick: '{"id":"default"}', setting: "work" }, "default"],
  ["2026-11-21: the setting's login is signed out, the main login works", {
    logins: ["work"], tokens: { default: NOW - 1e6, work: NOW - 1e6 }, marks: mark({ work: NOW }), setting: "work" }, "default"],
  ["the pick is signed out and the main login too: the first login that works", {
    logins: ["alt", "work"], tokens: { default: NOW - 1e6, alt: NOW - 1e6, work: NOW - 1e6 }, marks: mark({ work: NOW, default: NOW }), pick: '{"id":"work"}' }, "alt"],
  ["the main login is signed out and nothing is set: another login that works", {
    logins: ["work"], tokens: { default: NOW - 1e6, work: NOW - 1e6 }, marks: mark({ default: NOW }) }, "work"],
  ["no login works: it keeps the login", { logins: ["work"], marks: mark({ work: NOW }), setting: "work" }, "work"],
  ["a login with no token does not work", { logins: ["alt", "work"], tokens: { work: NOW - 1e6 }, marks: mark({ work: NOW, default: NOW }), setting: "work" }, "work"],
  ["signed in again since the mark: the login is the default again", {
    logins: ["work"], tokens: { default: NOW - 1e6, work: NOW + 1e6 }, marks: mark({ work: NOW }), setting: "work" }, "work"],
  ["broken files: the setting", { logins: ["work"], pick: "{not json", marks: "[1,", setting: "work" }, "work"],
  ["a pick that is not an id, marks that are not valid: the setting", {
    logins: ["work"], tokens: { default: NOW - 1e6 }, pick: '{"id":"Bad Id"}', marks: '{"work":"soon","Bad Id":1}', setting: " work " }, "work"],
  ["a mark of a login with no folder", { tokens: { default: NOW - 1e6 }, marks: mark({ ghost: NOW }), setting: "ghost" }, "default"],
];

describe("the runner's default login is the console's", () => {
  for (const [what, c, want] of CASES) {
    it(what, async () => {
      expect(await both(c)).toEqual([want, want]);
    });
  }
  it("the data dir is the console's", () => {
    expect(appDataDir(env)).toBe(resolveAppDataDir(env));
    const { XDG_DATA_HOME: _x, ...noXdg } = env;
    expect(appDataDir(noXdg)).toBe(resolveAppDataDir(noXdg));
  });
});

describe("readLogins", () => {
  it("reads no credentials file when no mark holds", async () => {
    await lay({ logins: ["work"], tokens: { default: NOW, work: NOW }, setting: "work" });
    expect(readLogins(env)).toEqual({ picked: undefined, signedOut: new Set(), working: [] });
  });
  it("the marks that hold now, and the logins that work, main first", async () => {
    await lay({ logins: ["b", "a", "c"], tokens: { default: NOW - 1e6, a: NOW - 1e6, b: NOW + 1e6, c: NOW - 1e6 }, marks: mark({ a: NOW, b: NOW }), pick: '{"id":"c"}' });
    expect(readLogins(env)).toEqual({ picked: "c", signedOut: new Set(["a"]), working: ["default", "b", "c"] });
  });
});

describe("pickLogin", () => {
  it("the pick, the setting, the main login; never a signed-out login while another works", () => {
    const none = { signedOut: new Set<string>(), working: [] };
    expect(pickLogin({ ...none, picked: undefined, setting: undefined })).toBe("default");
    expect(pickLogin({ ...none, picked: undefined, setting: "  " })).toBe("default");
    expect(pickLogin({ ...none, picked: "a", setting: "b" })).toBe("a");
    expect(pickLogin({ picked: undefined, setting: "b", signedOut: new Set(["b"]), working: ["default", "a"] })).toBe("default");
    expect(pickLogin({ picked: undefined, setting: "b", signedOut: new Set(["b"]), working: [] })).toBe("b");
  });
});

// The one sign-in (piece S). In strong protection a run with the switch on and a mint record
// follows the token: `claude-task --token` and login "one". The runner is a process of its own:
// it reads the switch and the record file itself and never runs the gate (no `claude-token
// status`, no version check). The console's side here is its real gate with helpers that answer
// and a root Claude that is new enough, then its mode from the same record file: the switch rule
// and "the record parses" of both sides cannot drift.
describe("the one sign-in: the runner's choice is the console's", () => {
  const STRONG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "1001", AGENT_CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude" };
  const X = { sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 };
  const TODAY = ["-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-task", "/srv/w/repo", "30", "--", "-p", "x"];
  const RECORD = JSON.stringify({ mintedAt: NOW, setOn: { chief: true, agent: true } });

  async function layOne(sw: string | undefined, record: string | undefined): Promise<Record<string, string | undefined>> {
    const e = { ...env, ...STRONG, CLAUDE_ONE_SIGN_IN: sw };
    await mkdir(appDataDir(e), { recursive: true });
    if (record !== undefined) await writeFile(mintRecordFile(resolveAppDataDir(e)), record);
    return e;
  }
  // The console's boot: the gate, then its mode from the record (the wiring passes the reason).
  // Default: available. `old`: a helper of today (a DEFINITE no); `version`: the root Claude.
  async function consoleLogin(e: Record<string, string | undefined>, o: { old?: boolean; version?: string } = {}): Promise<string> {
    const gate = await probeOneSignIn({
      env: e, agentExec: X, chiefExec: { ...X, uid: 1002 },
      run: async () => (o.old ? { code: 2, stdout: "", stderr: "unknown verb: claude-token\n" } : { code: 0, stdout: "none\n", stderr: "" }),
      rootClaudeVersion: async () => o.version ?? ONE_SIGN_IN_MIN_CLAUDE,
    });
    await refreshOneSignIn(mintRecordFile(resolveAppDataDir(e)), gate.available, gate.why);
    return oneSignInMode().active ? ONE_SIGN_IN_LOGIN : "default";
  }
  const recordOf = async (e: Record<string, string | undefined>): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(mintRecordFile(resolveAppDataDir(e)), "utf8")) as Record<string, unknown>;
  function runner(e: Record<string, string | undefined>): { login: string; args: string[] } {
    const s = strongLogin(e);
    return { login: s.login, args: strongTaskCall(strongTask(e)!, "/srv/w/repo", 30, ["-p", "x"], {}, s.oneSignIn).args };
  }

  it("parity: with a mint record the runner follows the token", async () => {
    const e = await layOne("1", RECORD);
    const r = runner(e);
    expect([r.login, await consoleLogin(e)]).toEqual(["one", "one"]);
    expect(r.args).toEqual(["-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-task", "--token", "/srv/w/repo", "30", "--", "-p", "x"]);
  });

  it("parity: a record with off gives today's choice; the console writes off and takes it out (R33)", async () => {
    // A DEFINITE no of the console (an old helper, an old root Claude): `off` in the record, and
    // the runner takes today's login, as the console does.
    for (const [o, word] of [[{ old: true }, "old-helper"], [{ version: "2.1.300" }, "old-claude"]] as const) {
      const e = await layOne("1", RECORD);
      expect(await consoleLogin(e, o)).toBe("default");
      expect(await recordOf(e)).toEqual({ mintedAt: NOW, setOn: { chief: true, agent: true }, off: word });
      const r = runner(e);
      expect(r.login).toBe("default");
      expect(r.args).toEqual(TODAY);
      // Then the console is available again: `off` is gone, both take the token.
      expect(await consoleLogin(e)).toBe("one");
      expect(await recordOf(e)).toEqual({ mintedAt: NOW, setOn: { chief: true, agent: true } });
      expect(runner(e).args).toEqual([...TODAY.slice(0, 5), "--token", ...TODAY.slice(5)]);
    }
    // A record that has `off` (any value) is no record for the runner; with no `off`, the token.
    for (const off of ["switch", "", null, 0]) {
      const e = await layOne("1", JSON.stringify({ mintedAt: NOW, setOn: { chief: true, agent: true }, off }));
      expect(runner(e)).toEqual({ login: "default", args: TODAY });
    }
    const e = await layOne("1", RECORD);
    expect(runner(e).login).toBe("one");
  });

  it("runner: no record keeps today's argv", async () => {
    const e = await layOne("1", undefined);
    const r = runner(e);
    expect([r.login, await consoleLogin(e)]).toEqual(["default", "default"]);
    expect(r.args).toEqual(TODAY);
  });

  const SAME: [string, string | undefined, string | undefined, string][] = [
    ["a sign-out keeps the record with both false: the token still", "1", JSON.stringify({ mintedAt: NOW, setOn: { chief: false, agent: false } }), "one"],
    ["a setOn of another shape still parses", "1", JSON.stringify({ mintedAt: NOW, setOn: 1 }), "one"],
    ["the switch off", undefined, RECORD, "default"],
    ...["", "0", "true", "yes", "01", "11"].map((sw): [string, string, string, string] => [`the switch ${JSON.stringify(sw)} is not on`, sw, RECORD, "default"]),
    // One rule for the three switches (server/agents/switches.mjs): spaces around the 1 are trimmed.
    ...[" 1", "1 ", " 1 "].map((sw): [string, string, string, string] => [`the switch ${JSON.stringify(sw)} is on`, sw, RECORD, "one"]),
    ["a broken record", "1", "{not json", "default"],
    ["an empty record file", "1", "", "default"],
    ["a record with no mintedAt", "1", JSON.stringify({ setOn: {} }), "default"],
    ["a mintedAt that is not a number", "1", JSON.stringify({ mintedAt: String(NOW), setOn: {} }), "default"],
    ["a record with no setOn", "1", JSON.stringify({ mintedAt: NOW }), "default"],
    ["a setOn of null", "1", JSON.stringify({ mintedAt: NOW, setOn: null }), "default"],
    ["a setOn of false", "1", JSON.stringify({ mintedAt: NOW, setOn: false }), "default"],
    ["a record that is null", "1", "null", "default"],
    ["a record that is a list", "1", "[]", "default"],
    ["a record that is a number", "1", "5", "default"],
  ];
  for (const [what, sw, record, want] of SAME) {
    it(what, async () => {
      const e = await layOne(sw, record);
      const r = runner(e);
      expect([r.login, await consoleLogin(e)]).toEqual([want, want]);
      expect(r.args).toEqual(want === "one" ? [...TODAY.slice(0, 5), "--token", ...TODAY.slice(5)] : TODAY);
    });
  }
});
