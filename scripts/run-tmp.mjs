// scripts/run-tmp.mjs — ONE temp folder for one test run: the unit tests (vitest.config.ts) and
// the path test (scripts/path-test/run.mjs). Many tests make temp folders and leave them; with this,
// whatever a run leaves goes with its one folder.
//
// useRunTmp(prefix) makes a new folder in the temp folder of the caller (os.tmpdir(): a TMPDIR that
// the caller set is kept, the folder goes into it) and points TMPDIR of this process at it. So
// os.tmpdir() and mktemp of the run, and of each worker or child that the run starts later with
// this env, give paths in that folder. The folder goes at the end of the process:
//   - a normal end, process.exit(), an uncaught error: the "exit" event;
//   - SIGINT, SIGTERM, SIGHUP: the handler of this file sends the signal on to the direct children
//     (Linux), removes the folder and ends the process by the same signal (as with no handler).
//     A caller with its own handlers that end with process.exit() calls dropSignals() when they
//     are in place: the "exit" event then removes the folder.
// The prefix is short ("vt-", "pt-"): a Unix socket path has a limit of about 100 bytes, and the
// tests make sockets below the temp folder.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

const KEY = Symbol.for("test-run-tmp");
const SIGNALS = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);

// The pids of the direct children of this process (Linux; elsewhere none).
function children() {
  try {
    return readFileSync(`/proc/${process.pid}/task/${process.pid}/children`, "utf8").split(" ").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

/**
 * @param {string} prefix
 * @returns {{ dir: string, outer: string, remove: () => void, dropSignals: () => void }}
 */
export function useRunTmp(prefix) {
  const g = /** @type {Record<symbol, ReturnType<typeof useRunTmp> | undefined>} */ (/** @type {unknown} */ (globalThis));
  // A second load in the same process (vitest reloads its config in watch mode): the same folder.
  const had = g[KEY];
  if (had) return had;
  const outer = tmpdir();
  const dir = mkdtempSync(join(outer, prefix));
  process.env.TMPDIR = dir;
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a process of the run still writes there */ }
  };
  /** @param {NodeJS.Signals} sig */
  const onSignal = (sig) => {
    for (const pid of children()) { try { process.kill(pid, sig); } catch { /* gone */ } }
    remove();
    dropSignals();
    // Another handler of the signal can end the process with process.exit(): the code of a signal.
    process.exitCode = 128 + (constants.signals[sig] ?? 0);
    process.kill(process.pid, sig);
  };
  const dropSignals = () => { for (const s of SIGNALS) process.off(s, onSignal); };
  process.once("exit", remove);
  for (const s of SIGNALS) process.on(s, onSignal);
  const run = { dir, outer, remove, dropSignals };
  g[KEY] = run;
  return run;
}
