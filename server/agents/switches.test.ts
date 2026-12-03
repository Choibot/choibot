import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HEADLESS_LEADS_KEY, HEADLESS_WORKERS_KEY, NO_TERMINAL_KEYS, ONE_SIGN_IN_KEY,
  headlessLeadsOn, headlessWorkersOn, noTerminalOn, oneSignInOn, switchOn,
} from "./switches.mjs";
import { oneSignInSwitch } from "./onesignin.js";
import { headlessWanted, leadsHeadlessWanted } from "./headless/wiring.js";
import { appDataDir, strongLogin } from "../../bin/lib/cron-login.mjs";

const VALUES: [string | undefined, boolean][] = [
  ["1", true], [" 1 ", true], ["1\n", true], ["", false], ["0", false], ["true", false], ["yes", false], ["01", false],
  ["11", false], [undefined, false],
];

describe("the switches of the agents with no terminal: one reader", () => {
  it("names the three keys in one frozen list", () => {
    expect([...NO_TERMINAL_KEYS]).toEqual([ONE_SIGN_IN_KEY, HEADLESS_WORKERS_KEY, HEADLESS_LEADS_KEY]);
    expect([...NO_TERMINAL_KEYS]).toEqual(["CLAUDE_ONE_SIGN_IN", "AGENT_HEADLESS", "AGENT_HEADLESS_LEADS"]);
    expect(Object.isFrozen(NO_TERMINAL_KEYS)).toBe(true);
  });

  it("one rule for each switch: on only when the value, trimmed, is exactly 1", () => {
    for (const [v, want] of VALUES) {
      expect(switchOn(v), JSON.stringify(v)).toBe(want);
      expect(oneSignInOn({ CLAUDE_ONE_SIGN_IN: v }), JSON.stringify(v)).toBe(want);
      expect(headlessWorkersOn({ AGENT_HEADLESS: v }), JSON.stringify(v)).toBe(want);
      expect(headlessLeadsOn({ AGENT_HEADLESS_LEADS: v }), JSON.stringify(v)).toBe(want);
    }
    expect(switchOn(1 as unknown as string)).toBe(false);
  });

  it("each function reads only its own key", () => {
    expect(oneSignInOn({ AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1" })).toBe(false);
    expect(headlessWorkersOn({ CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS_LEADS: "1" })).toBe(false);
    expect(headlessLeadsOn({ CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1" })).toBe(false);
  });

  it("all three on: only when each of the three keys is on", () => {
    expect(noTerminalOn({ CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: " 1", AGENT_HEADLESS_LEADS: "1 " })).toBe(true);
    for (const k of NO_TERMINAL_KEYS) {
      const env: Record<string, string | undefined> = { CLAUDE_ONE_SIGN_IN: "1", AGENT_HEADLESS: "1", AGENT_HEADLESS_LEADS: "1" };
      env[k] = "0";
      expect(noTerminalOn(env), k).toBe(false);
      delete env[k];
      expect(noTerminalOn(env), k).toBe(false);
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
      for (const [v, want] of VALUES) {
        const env = { ...base, CLAUDE_ONE_SIGN_IN: v };
        expect([oneSignInSwitch(env), strongLogin(env).oneSignIn], JSON.stringify(v)).toEqual([want, want]);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("the readers of the workers and the leads follow the same rule", () => {
    for (const [v, want] of VALUES) {
      expect(headlessWanted({ AGENT_HEADLESS: v }), JSON.stringify(v)).toBe(want);
      expect(leadsHeadlessWanted({ AGENT_HEADLESS_LEADS: v }), JSON.stringify(v)).toBe(want);
    }
  });
});
