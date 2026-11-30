// server/chief/leads/purge.ts — the delete of a removed lead, REMOVED_KEEP_MS after its removal
// (areas.ts, remove.ts). The hourly tick of agents/closed.ts runs it (index.ts: chief and leads on).
//
// Per due area, in this order, and the first failure stops that area: the lead home under
// AGENT_HOME_ROOT (the helper deletes the agent's own files, then the console deletes the rest),
// the console dir <chiefDir>/leads/<area>, the lead's open reminders, the lead's record, and last
// the areas entry. A failure marks the entry (markDeleteFailed) and the entry stays, so "Bring
// back" stays possible; the next tick tries again. Each step can run again.
//
// An old helper (OLD_HELPER_RE: it has no home-remove) is not a failure: the home folder stays
// as it is, the other steps run, and the entry gets homeLeftAt (markHomeLeft) instead of being
// deleted. One line says so. Each next tick asks the helper again for the home; with a working
// helper the home goes and then the entry. Until then the name stays blocked.
//
// The steps of one area run under the area's lock (arealock.ts): a Bring back or a Remove pressed
// during them runs when they are done, and reads the result.
import { execFile, type ExecFileException } from "node:child_process";
import { lstat, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { at, errCode, openDirNoFollow } from "../../agents/nofollow.js";
import { persistentHomeRoot } from "../homes.js";
import { chiefPaths, type Env } from "../paths.js";
import { isOpenReminder, type ReminderStore } from "../remind/store.js";
import { withAreaLock } from "./arealock.js";
import { REMOVED_KEEP_MS, leadId as leadIdOf, type AreaStore, type RemovedArea } from "./areas.js";

// The helper's answer to a verb it does not know (agents/tasksread.ts has the same test).
export const OLD_HELPER_RE = /\bunknown verb\b/;

export type PurgeLeadsDeps = {
  areas: Pick<AreaStore, "removed" | "markDeleteFailed" | "markHomeLeft" | "deleteEntry">;
  chiefDir: string;
  env?: Env;
  // The helper's home-remove (homes.ts leadHomeRemove); null: no helper.
  homeRemove: ((area: string) => Promise<void>) | null;
  reminders: Pick<ReminderStore, "mutateAll">;
  // agents/api.ts removeAgent: the kill through the host seam (none when not live), the record
  // (a missing one is fine) and the listeners.
  remove: (id: string) => Promise<void>;
  now?: () => number;
  log?: (s: string) => void;
};

const NO_HELPER = "no helper";
const BROUGHT_BACK = "the lead was brought back";

// True when the path is there (a link too), false when it is not.
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (e) {
    if (errCode(e) === "ENOENT") return false;
    throw e;
  }
}

// Step 1: the home under AGENT_HOME_ROOT. No such root: the lead's home is the console dir.
// Returns "left" when the helper is an old one: the home stays as it is.
async function removeHome(d: PurgeLeadsDeps, area: string): Promise<"done" | "left"> {
  const root = persistentHomeRoot("lead", d.env);
  if (root === null) return "done";
  const leads = join(root, "leads");
  // A home that is gone (a run again after a later step failed) needs no helper.
  if (await present(join(leads, area))) {
    if (!d.homeRemove) throw new Error(NO_HELPER);
    try {
      await d.homeRemove(area);
    } catch (e) {
      if (e instanceof Error && OLD_HELPER_RE.test(e.message)) return "left";
      throw e;
    }
  }
  await rmNoFollow(leads, area);
  return "done";
}

// Step 3: the open reminders of the lead are cancelled.
async function cancelReminders(d: PurgeLeadsDeps, lead: string, now: number): Promise<void> {
  await d.reminders.mutateAll((list) => {
    let changed = false;
    const next = list.map((r) => {
      if (r.agentId !== lead || !isOpenReminder(r)) return r;
      changed = true;
      return { ...r, state: "cancelled" as const, cancelledAt: now, cancelledBy: "user", updatedAt: now };
    });
    return changed ? next : null;
  });
}

// Deletes each removed lead whose removal is REMOVED_KEEP_MS old or more. Returns the areas
// deleted fully. A lead that is not due is not touched.
export async function purgeRemovedLeads(d: PurgeLeadsDeps): Promise<string[]> {
  const now = (d.now ?? Date.now)();
  const log = d.log ?? ((s: string) => console.warn(s));
  const due = (a: { removedAt: number }): boolean => now - a.removedAt >= REMOVED_KEEP_MS;
  const deleted: string[] = [];
  for (const { area } of (await d.areas.removed()).filter(due)) {
    // Read the entry again inside the lock: a Bring back, or an earlier purge, can come first.
    const done = await withAreaLock(area, async () => {
      const e = (await d.areas.removed()).find((a) => a.area === area && due(a));
      return e ? purgeArea(d, e, now, due, log) : false;
    });
    if (done) deleted.push(area);
  }
  return deleted;
}

// The steps of one due area, under its lock. True when the area is deleted fully.
async function purgeArea(
  d: PurgeLeadsDeps, entry: RemovedArea, now: number, due: (a: { removedAt: number }) => boolean, log: (s: string) => void,
): Promise<boolean> {
  const { area, homeLeftAt, deleteFailedAt } = entry;
  const lead = leadIdOf(area);
  // True when the helper is an old one: the home stays.
  let left = false;
  // True when the lead was brought back during the delete.
  let back = false;
  const home = async (): Promise<void> => { left = (await removeHome(d, area)) === "left"; };
  const steps: (() => Promise<void>)[] = homeLeftAt !== undefined
    ? [home, async () => { if (!left) await d.areas.deleteEntry(area); }]
    : [
      home,
      () => rmNoFollow(chiefPaths(d.chiefDir).leadsDir, area),
      () => cancelReminders(d, lead, now),
      () => d.remove(lead),
      async () => {
        if (!left) { await d.areas.deleteEntry(area); return; }
        // False: the entry is not removed now. Then no line says that the home stays.
        if (await d.areas.markHomeLeft(area, now)) {
          log(`[leads] ${area}: records deleted; the home stays (the helper has no home-remove)`);
        } else back = true;
      },
    ];
  try {
    for (const step of steps) {
      // Read the mark again before each step: a lead brought back during the delete keeps the rest.
      if (!(await d.areas.removed()).some((a) => a.area === area && due(a))) { back = true; break; }
      await step();
      // An old helper for a home that was left before: nothing more to do. A failure mark of an
      // hour between goes (markHomeLeft keeps the first time); a quiet hour writes nothing.
      if (left && homeLeftAt !== undefined) {
        if (deleteFailedAt !== undefined) await d.areas.markHomeLeft(area, now);
        break;
      }
    }
    if (back) log(`[leads] ${area}: delete did not finish (${BROUGHT_BACK})`);
    return !back && !left;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    log(`[leads] ${area}: delete did not finish (${message})`);
    try {
      await d.areas.markDeleteFailed(area, now, message);
    } catch { /* the line above says it; the next tick tries again */ }
    return false;
  }
}

// The rm child's time limit: a hung rm does not stop the hourly tick.
export const RM_LIMIT_MS = 60_000;
// The most characters of rm's error that go into the log line and into areas.json (deleteError).
export const RM_ERROR_MAX = 500;

// The error line of a failed rm child: its stderr (or the error's message), first RM_ERROR_MAX
// characters; a kill at the time limit says so.
export function rmError(err: ExecFileException, stderr: string): string {
  if (err.killed && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return `rm: time limit (${RM_LIMIT_MS / 1000} s)`;
  return (String(stderr).trim() || err.message).slice(0, RM_ERROR_MAX);
}

const run = (file: string, args: string[], cwd: string): Promise<void> =>
  new Promise((resolve, reject) => {
    execFile(file, args, { cwd, timeout: RM_LIMIT_MS, killSignal: "SIGKILL" }, (err, _out, stderr) => {
      if (err) reject(new Error(rmError(err, String(stderr))));
      else resolve();
    });
  });

// The path of the open folder fh for a child process: its cwd is then that folder itself, so a
// swap of the path after the open does not move it.
export const childCwd = (fh: FileHandle): string => `/proc/${process.pid}/fd/${fh.fd}`;

// Deletes <parent>/<name> and never follows a link: a link (or any other entry that is not a
// folder) is unlinked, a folder is deleted with all it holds. A missing parent or entry is done.
// Refuses a name that is not one plain part, a parent with a link or a non-folder in its path,
// and a parent that the console's uid does not own (an agent could make, rename or swap entries
// in a parent of its own). The parent is opened one part at a time with no link
// (openDirNoFollow); each step after that uses the open handle, never the path again.
export async function rmNoFollow(parent: string, name: string): Promise<void> {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new Error(`name refused: ${JSON.stringify(name)}`);
  }
  let fh: FileHandle;
  try {
    fh = await openDirNoFollow(parent);
  } catch (e) {
    // A parent that is not there (or a part above it) is done; any other failure is the refusal.
    if (!(await present(parent).catch(() => true))) return;
    throw e;
  }
  try {
    const owner = (await fh.stat()).uid;
    if (owner !== process.getuid?.()) throw new Error(`${parent} is owned by uid ${owner}, not the console; refused`);
    let dir: boolean;
    try {
      dir = (await lstat(at(fh, name))).isDirectory();
    } catch (e) {
      if (errCode(e) === "ENOENT") return;
      throw e;
    }
    if (!dir) {
      try { await unlink(at(fh, name)); } catch (e) { if (errCode(e) !== "ENOENT") throw e; }
      return;
    }
    // Not fs.rm: it walks by path, so a folder inside that another process swaps for a link during
    // the walk is followed. coreutils rm walks with openat and never follows a link. Its cwd is the
    // open parent: the handle stays open until rm ends (the finally below).
    await run("rm", ["-rf", "--one-file-system", "--", name], childCwd(fh));
  } finally {
    await fh.close();
  }
}
