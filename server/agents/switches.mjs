// server/agents/switches.mjs — the settings-file switches of the agents with no terminal.
// One reader for the console (onesignin.ts, headless/wiring.ts, settings/noterminal.ts) and for the
// cron runner (bin/lib/cron-login.mjs). Plain JS with no imports: the runner starts with a bare node.
//
//   CLAUDE_ONE_SIGN_IN    one Claude sign-in for both agent accounts (onesignin.ts)
//   AGENT_HEADLESS        new workers start with no terminal (headless/wiring.ts)
//   AGENT_HEADLESS_LEADS  new leads start with no terminal (headless/wiring.ts)
//
// Two rules:
//   AGENT_HEADLESS*  on when the key has no value, or its value, trimmed, is "" or "1". Off for any
//                    other value: "0" is the documented way back ("false", "no", "01" are off too).
//   CLAUDE_ONE_SIGN_IN  on only when the value, trimmed, is exactly "1" (as before).
// No place flag: hosted and self-hosted follow the same rule.

export const ONE_SIGN_IN_KEY = "CLAUDE_ONE_SIGN_IN";
export const HEADLESS_WORKERS_KEY = "AGENT_HEADLESS";
export const HEADLESS_LEADS_KEY = "AGENT_HEADLESS_LEADS";
export const HEADLESS_CHIEF_KEY = "AGENT_HEADLESS_CHIEF";

/** The four keys, in one list (set-up writes them; Settings turns them on together). */
export const NO_TERMINAL_KEYS = /** @type {readonly ["CLAUDE_ONE_SIGN_IN", "AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]} */ (
  Object.freeze([ONE_SIGN_IN_KEY, HEADLESS_WORKERS_KEY, HEADLESS_LEADS_KEY, HEADLESS_CHIEF_KEY])
);

/** The three keys of the agents with no terminal (workers, leads, the fleet master and the Coordinator). */
export const HEADLESS_KEYS = /** @type {readonly ["AGENT_HEADLESS", "AGENT_HEADLESS_LEADS", "AGENT_HEADLESS_CHIEF"]} */ (
  Object.freeze([HEADLESS_WORKERS_KEY, HEADLESS_LEADS_KEY, HEADLESS_CHIEF_KEY])
);

/** @typedef {Record<string, string | undefined>} Env */

/**
 * The "1" rule: a string that, trimmed, is exactly "1".
 * @param {unknown} value
 * @returns {boolean}
 */
export function switchOn(value) {
  return typeof value === "string" && value.trim() === "1";
}

/** @param {Env} env @returns {boolean} */
export function oneSignInOn(env) { return switchOn(env[ONE_SIGN_IN_KEY]); }

/**
 * The default-on rule of the three headless keys: no value, "" or "1" (trimmed) is on; else off.
 * @param {unknown} value
 * @returns {boolean}
 */
export function defaultOn(value) {
  if (value === undefined) return true;
  return typeof value === "string" && (value.trim() === "" || value.trim() === "1");
}

/** @param {Env} env @returns {boolean} */
export function headlessWorkersOn(env) { return defaultOn(env[HEADLESS_WORKERS_KEY]); }

/** @param {Env} env @returns {boolean} */
export function headlessLeadsOn(env) { return defaultOn(env[HEADLESS_LEADS_KEY]); }

/** @param {Env} env @returns {boolean} */
export function headlessChiefOn(env) { return defaultOn(env[HEADLESS_CHIEF_KEY]); }

/**
 * One key by its own rule.
 * @param {string} key
 * @param {Env} env
 * @returns {boolean}
 */
export function keyOn(key, env) {
  return key === ONE_SIGN_IN_KEY ? switchOn(env[key]) : defaultOn(env[key]);
}

/** All four keys on, each by its own rule. @param {Env} env @returns {boolean} */
export function noTerminalOn(env) { return NO_TERMINAL_KEYS.every((k) => keyOn(k, env)); }

/** The three headless keys on. @param {Env} env @returns {boolean} */
export function headlessOn(env) { return HEADLESS_KEYS.every((k) => keyOn(k, env)); }
