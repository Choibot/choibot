// bin/lib/look/leave.ts — nothing of `widget look` stays on the machine when it ends before its end: a
// signal, a closed pipe, an error. The copy of a widget holds its data, so the folder must go each time.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SIGNALS = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
const work = new Set<() => void>();
const all = () => { for (const fn of [...work].reverse()) try { fn(); } catch { /* the next one */ } };
const stop = (signal: NodeJS.Signals) => process.exit(SIGNALS[signal as keyof typeof SIGNALS]);

// Runs fn (it cannot wait) if the process ends before the function that this gives is called. The newest
// goes first.
export function onLeave(fn: () => void): () => void {
  if (!work.size) {
    process.on("exit", all);
    for (const s of Object.keys(SIGNALS)) process.on(s as NodeJS.Signals, stop);
  }
  work.add(fn);
  return () => {
    if (!work.delete(fn) || work.size) return;
    process.off("exit", all);
    for (const s of Object.keys(SIGNALS)) process.off(s as NodeJS.Signals, stop);
  };
}

// A folder of its own in the temp folder. It is made and noted in one step: no signal comes between.
export function tempFolder(prefix: string): { path: string; remove: () => void } {
  const path = mkdtempSync(join(tmpdir(), prefix));
  // A browser that was just ended can still write one file more.
  const gone = () => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const done = onLeave(gone);
  // A failure hides no other error: the folder stays noted, so the end of the process tries again.
  return { path, remove: () => { try { gone(); done(); } catch { /* at the end */ } } };
}
