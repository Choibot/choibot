// bin/lib/helperconf.ts — the "tsconfig" line of `doctor` for a strong install with the second
// account: the helper's config (root's) names in CHIEF_TSCONFIG the tsconfig.json that each process
// of that account gets. It must be the file of the running code folder: a code folder that moved
// (a new install folder) leaves the old path there, and the second account then uses the old
// folder's file, or starts nothing when that folder is gone.
import type { FileRead } from "./agentjobs.js";

// The path of strong-root.ts STRONG_DEFAULTS.helperConf (a test keeps them equal; doctor runs in
// the console too, so this file does not import the root step).
export const HELPER_CONF = "/etc/choibot-agent-exec.conf";

// The value of a key as the helper's load_conf reads it: a line "KEY=value" with spaces allowed
// before the key and around "=", a final carriage return dropped, the value trimmed; the last line
// wins. null: no such line.
export function helperConfValue(text: string, key: string): string | null {
  let v: string | null = null;
  for (const raw of text.split("\n")) {
    const m = /^[ \t\v\f\r]*([A-Z_][A-Z0-9_]*)[ \t\v\f\r]*=(.*)$/.exec(raw.replace(/\r$/, ""));
    if (m !== null && m[1] === key) v = m[2].replace(/^[ \t\v\f\r]+|[ \t\v\f\r]+$/g, "");
  }
  return v;
}

export const TSCONFIG_HINT =
  "as root: run strong-setup again from the running code folder (a code folder that moved needs it), or the root step (RUNBOOK, \"Close the agents' homes folder\")";

// repoDir: the running code folder (process.cwd(), a real path).
export function tsconfigLine(conf: FileRead, repoDir: string): { ok: boolean; detail: string; hint?: string } {
  const want = `${repoDir}/tsconfig.json`;
  if ("missing" in conf) return { ok: false, detail: `${HELPER_CONF} is missing`, hint: TSCONFIG_HINT };
  if ("unreadable" in conf) return { ok: false, detail: `${HELPER_CONF} is not readable (${conf.unreadable})` };
  const v = helperConfValue(conf.text, "CHIEF_TSCONFIG");
  if (v === null || v === "") {
    return { ok: false, detail: `CHIEF_TSCONFIG is not in ${HELPER_CONF}: the second account starts nothing`, hint: TSCONFIG_HINT };
  }
  if (v !== want) {
    return { ok: false, detail: `CHIEF_TSCONFIG in ${HELPER_CONF} is ${v}, not the file of the running code folder (${want})`, hint: TSCONFIG_HINT };
  }
  return { ok: true, detail: want };
}
