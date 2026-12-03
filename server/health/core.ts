// server/health/core.ts — the warning "a crash of Claude can leave its sign-in on your server".
// The kernel gives the memory of a program that crashes to a program ("|") or a socket ("@") of
// kernel.core_pattern, and a core limit of 0 does not stop that. A limit of 1 byte stops the program:
// the helper runs with it (its sudoers file), and its verb core-check proves it. The guard checks only
// when the pattern is a pipe or a socket.
import { readFileSync } from "node:fs";
import { execHelper, helperArgv, type AgentExec, type HelperRun } from "../agents/terminal.js";
import { CORE_NOT_SAFE, CORE_NOT_SAFE_ONE, CORE_NOT_SAFE_SOCKET, type Warning } from "./warn.js";

export const CORE_PATTERN_FILE = "/proc/sys/kernel/core_pattern";
// A check that did not pass starts again after this time (the line goes when the owner fixes it).
export const CORE_RECHECK_MS = 5 * 60_000;
// A check that passed starts again after this time (an older sudoers file can come back).
export const CORE_OK_MS = 60 * 60_000;

export type CoreGuardDeps = {
  // True when every helper account passes core-check.
  check: () => Promise<boolean>;
  // This server has one account for all agents: its line names the repair by hand.
  oneAccount?: boolean;
  pattern?: () => string | null;
  now?: () => number;
  log?: (line: string) => void;
};

export const CORE_CHECK_MS = 20_000;

// The check of the console: the helper verb core-check as each account that has a probed helper.
// Ok only when all of them exit 0 and print "ok". An old helper has no such verb (exit 2): not ok.
export function coreCheckOf(execs: AgentExec[], run: HelperRun = execHelper(CORE_CHECK_MS)): () => Promise<boolean> {
  return async () => {
    if (execs.length === 0) return false;
    const rs = await Promise.all(execs.map(async (x) => {
      const [cmd, ...args] = helperArgv(x, "core-check", []);
      try {
        const r = await run(cmd, args);
        return r.code === 0 && r.stdout.trim() === "ok";
      } catch { return false; }
    }));
    return rs.every(Boolean);
  };
}

// Only the line end goes: for the kernel a space before "|" makes the pattern a file.
export function readPattern(file: string = CORE_PATTERN_FILE): string | null {
  try { return readFileSync(file, "utf8").replace(/\n$/, ""); } catch { return null; }
}

export function coreGuard(d: CoreGuardDeps): { warning(): Warning | null } {
  const pattern = d.pattern ?? (() => readPattern());
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s) => console.warn(s));
  let seen: string | null = null; // the pattern of the last result
  let ok: boolean | null = null; // the result for `seen`, null = not known
  let at = 0;
  let running = false;

  const start = (p: string): void => {
    running = true;
    void d.check().catch(() => false).then((r) => {
      running = false;
      at = now();
      if (r && ok === false) log("[core] a crash of Claude gives its memory to no program now");
      if (!r && ok !== false) log("[core] a crash of Claude can give its memory to another program of this server (core-check did not pass)");
      seen = p;
      ok = r;
    });
  };

  return {
    warning() {
      const p = pattern();
      if (p === null || !(p.startsWith("|") || p.startsWith("@"))) return null;
      if (p !== seen && !running) ok = null;
      if (!running) {
        if (p !== seen || ok === null) start(p);
        else if (now() - at >= (ok ? CORE_OK_MS : CORE_RECHECK_MS)) start(p);
      }
      if (p !== seen || ok !== false) return null;
      return p.startsWith("@") ? CORE_NOT_SAFE_SOCKET : d.oneAccount ? CORE_NOT_SAFE_ONE : CORE_NOT_SAFE;
    },
  };
}
