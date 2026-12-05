import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HEADLESS_CHIEF_KEY, HEADLESS_KEYS, HEADLESS_LEADS_KEY, HEADLESS_WORKERS_KEY, NO_TERMINAL_KEYS, ONE_SIGN_IN_KEY,
  defaultOn, headlessChiefOn, headlessLeadsOn, headlessOn, headlessWorkersOn, keyOn, noTerminalOn, oneSignInOn, switchOn,
} from "./switches.mjs";
import { oneSignInSwitch } from "./onesignin.js";
import { headlessWanted, leadsHeadlessWanted } from "./headless/wiring.js";
import { appDataDir, strongLogin } from "../../bin/lib/cron-login.mjs";

// The "1" rule (the one sign-in).
const ONE_VALUES: [string | undefined, boolean][] = [
  ["1", true], [" 1 ", true], ["1\n", true], ["", false], ["0", false], ["true", false], ["yes", false], ["01", false],
  ["11", false], [undefined, false],
];
// The default-on rule (the three headless keys).
const DEFAULT_VALUES: [string | undefined, boolean][] = [
  [undefined, true], ["", true], ["  ", true], ["1", true], [" 1 ", true], ["1\n", true],
  ["0", false], ["false", false], ["no", false], ["true", false], ["yes", false], ["01", false], ["11", false],
];
const ALL_ON = { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" };

describe("the switches of the agents with no terminal: one reader", () => {
  it("names the four keys in one frozen list, and the three headless keys", () => {
    expect([...NO_TERMINAL_KEYS]).toEqual([ONE_SIGN_IN_KEY, HEADLESS_WORKERS_KEY, HEADLESS_LEADS_KEY, HEADLESS_CHIEF_KEY]);
    expect([...NO_TERMINAL_KEYS]).toEqual(["CLAUDE_ONE_SIGN_IN", "AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]);
    expect([...HEADLESS_KEYS]).toEqual(["AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]);
    expect(Object.isFrozen(NO_TERMINAL_KEYS)).toBe(true);
    expect(Object.isFrozen(HEADLESS_KEYS)).toBe(true);
  });

  it("the one sign-in: on only when the value, trimmed, is exactly 1", () => {
    for (const [v, want] of ONE_VALUES) {
      expect(switchOn(v), JSON.stringify(v)).toBe(want);
      expect(oneSignInOn({ CLAUDE_ONE_SIGN_IN: v }), JSON.stringify(v)).toBe(want);
      expect(keyOn("CLAUDE_ONE_SIGN_IN", { CLAUDE_ONE_SIGN_IN: v }), JSON.stringify(v)).toBe(want);
    }
    expect(switchOn(1 as unknown as string)).toBe(false);
  });

  it("each headless key: no value, blank or 1 is on; any other value is off", () => {
    for (const [v, want] of DEFAULT_VALUES) {
      expect(defaultOn(v), JSON.stringify(v)).toBe(want);
      expect(headlessWorkersOn({ AGENT_HEADLESS: v }), JSON.stringify(v)).toBe(want);
      expect(headlessLeadsOn({ AGENT_HEADLESS_LEADS: v }), JSON.stringify(v)).toBe(want);
      expect(headlessChiefOn({ AGENT_HEADLESS_CHIEF: v }), JSON.stringify(v)).toBe(want);
      for (const k of HEADLESS_KEYS) expect(keyOn(k, { [k]: v }), `${k} ${JSON.stringify(v)}`).toBe(want);
    }
    expect(defaultOn(1 as unknown as string)).toBe(false);
  });

  it("each function reads only its own key", () => {
    expect(headlessWorkersOn({ AGENT_HEADLESS_LEADS: "0", AGENT_HEADLESS_CHIEF: "0" })).toBe(true);
    expect(headlessLeadsOn({ AGENT_HEADLESS: "0", AGENT_HEADLESS_CHIEF: "0" })).toBe(true);
    expect(headlessChiefOn({ AGENT_HEADLESS: "0", AGENT_HEADLESS_LEADS: "0" })).toBe(true);
    expect(oneSignInOn({ AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1", AGENT_HEADLESS_CHIEF: "1" })).toBe(false);
  });

  it("the headless group and the whole group", () => {
    expect(headlessOn({})).toBe(true);
    expect(noTerminalOn({})).toBe(false); // the one sign-in has no default
    expect(noTerminalOn({ CLAUDE_ONE_SIGN_IN: "1" })).toBe(true);
    expect(noTerminalOn({ ...ALL_ON, AGENT_HEADLESS: " 1", AGENT_HEADLESS_LEADS: "1 " })).toBe(true);
    for (const k of NO_TERMINAL_KEYS) {
      const env: Record<string, string | undefined> = { ...ALL_ON };
      env[k] = "0";
      expect(noTerminalOn(env), k).toBe(false);
      expect(headlessOn(env), k).toBe(k === ONE_SIGN_IN_KEY);
    }
  });

  it("the server reader and the runner reader of the one sign-in give the same answer", () => {
    // The runner (bin/lib/cron-login.mjs strongLogin) takes the one sign-in when its switch is on
    // and the console's mint record parses. With a good record, its answer is the switch alone.
    const home = mkdtempSync(join(tmpdir(), "switches-"));
    try {
      const base = { XDG_DATA_HOME: home };
      mkdirSync(appDataDir(base), { recursive: true });
      writeFileSync(join(appDataDir(base), "claude-token.json"), JSON.stringify({ mintedAt: 1, setOn: { chief: true, agent: true } }));
      for (const [v, want] of ONE_VALUES) {
        const env = { ...base, CLAUDE_ONE_SIGN_IN: v };
        expect([oneSignInSwitch(env), strongLogin(env).oneSignIn], JSON.stringify(v)).toEqual([want, want]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the readers of the workers and the leads follow the same rule", () => {
    for (const [v, want] of DEFAULT_VALUES) {
      expect(headlessWanted({ AGENT_HEADLESS: v }), JSON.stringify(v)).toBe(want);
      expect(leadsHeadlessWanted({ AGENT_HEADLESS_LEADS: v }), JSON.stringify(v)).toBe(want);
    }
  });
});
