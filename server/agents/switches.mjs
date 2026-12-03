// server/agents/switches.mjs — the three settings-file switches of the agents with no terminal.
// One reader for the console (onesignin.ts, headless/wiring.ts, settings/noterminal.ts) and for the
// cron runner (bin/lib/cron-login.mjs). Plain JS with no imports: the runner starts with a bare node.
//
//   CLAUDE_ONE_SIGN_IN    one Claude sign-in for both agent accounts (onesignin.ts)
//   AGENT_HEADLESS        new workers start with no terminal (headless/wiring.ts)
//   AGENT_HEADLESS_LEADS  new leads start with no terminal (headless/wiring.ts)
//
// One rule for all three: on only when the value, trimmed, is exactly "1". Anything else (absent,
// "", "0", "true", "yes", "01") is off. No place flag: hosted and self-hosted follow the same rule.

export const ONE_SIGN_IN_KEY = "CLAUDE_ONE_SIGN_IN";
export const HEADLESS_WORKERS_KEY = "AGENT_HEADLESS";
export const HEADLESS_LEADS_KEY = "AGENT_HEADLESS_LEADS";

/** The three keys, in one list (set-up writes them; Settings turns them on together). */
export const NO_TERMINAL_KEYS = /** @type {readonly ["CLAUDE_ONE_SIGN_IN", "AGENT_HEADLESS", "AGENT_HEADLESS_LEADS"]} */ (
  Object.freeze([ONE_SIGN_IN_KEY, HEADLESS_WORKERS_KEY, HEADLESS_LEADS_KEY])
);

/** @typedef {Record<string, string | undefined>} Env */

/**
 * The rule of each switch: a string that, trimmed, is exactly "1".
 * @param {unknown} value
 * @returns {boolean}
 */
export function switchOn(value) {
  return typeof value === "string" && value.trim() === "1";
}

/** @param {Env} env @returns {boolean} */
export function oneSignInOn(env) { return switchOn(env[ONE_SIGN_IN_KEY]); }

/** @param {Env} env @returns {boolean} */
export function headlessWorkersOn(env) { return switchOn(env[HEADLESS_WORKERS_KEY]); }

/** @param {Env} env @returns {boolean} */
export function headlessLeadsOn(env) { return switchOn(env[HEADLESS_LEADS_KEY]); }

/**
 * All three switches on: the state that set-up gives a new install and that one Settings button gives
 * an install from before.
 * @param {Env} env
 * @returns {boolean}
 */
export function noTerminalOn(env) { return NO_TERMINAL_KEYS.every((k) => switchOn(env[k])); }
