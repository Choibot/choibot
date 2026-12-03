// server/agents/uploadSweep.ts — the clean-up of old uploads: the files that the user gave an agent
// (the composer's uploads and the pictures of a ticket answer, upload.ts) go after 7 days. Nothing
// else removes them while the agent is there.
// It deletes files in folders that an agent can write, so it is strict:
//   - only a name of the exact form that the upload route writes (uploadName). It goes by the name,
//     the kind and the age: a file with such a name, whoever wrote it;
//   - only a regular file (lstat: a link, also with a good name, stays);
//   - only in the uploads folders. Each is opened with no link on the way (openDirIn) and a name is
//     removed relative to the OPEN folder: a folder that is swapped for a link changes nothing.
// It makes no folder and removes no folder. A program that has a file open still reads it (Linux).
// It takes each place from its deps and reads nothing from the environment.
import { lstat, opendir, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { AREA_RE } from "../chief/leads/areas.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";
import { isAgentId } from "../ids.js";
import { isClone, ownOpenOrThrow, type CloneFolders } from "./agentclone.js";
import { at, errCode, fdPath, openDirIn } from "./nofollow.js";
import type { SessionStore } from "./store.js";
import { uploadDirs, uploadName } from "./upload.js";

const DAY_MS = 86_400_000;
export const UPLOAD_KEEP_MS = 7 * DAY_MS;
const FIRST_MS = 60_000;
// The lines of one round for what failed. An agent can make a folder that fails for each of its
// thousands of names: the rest is one count.
const FAIL_LINES = 20;

export type UploadSweepDeps = {
  agents: Pick<SessionStore, "list">; workspaceDir: string;
  clones: CloneFolders | null; // agentclone.ts cloneFolders(): null with no separate users
  now: () => number; log?: (s: string) => void;
  unlink?: (path: string) => Promise<void>; // a test's fake
};

// `own`: a folder of the console's alone (the layout with separate users).
type Place = { base: string; rel: string[]; own?: true };

// Runs `each` for the entries of a place, with the open folder. A missing place has none. opendir
// reads a few names at a time: a very big folder does not hold the console.
async function walk(p: Place, each: (name: string, dir: FileHandle, link: boolean, folder: boolean) => Promise<void> | void): Promise<void> {
  const dir = await openDirIn(p.base, p.rel);
  if (!dir) return;
  try {
    if (p.own) await ownOpenOrThrow(dir, join(p.base, ...p.rel));
    for await (const e of await opendir(fdPath(dir))) await each(e.name, dir, e.isSymbolicLink(), e.isDirectory());
  } finally {
    await dir.close();
  }
}

// The sub-folders of a place. A link counts: the open of it then refuses it with a line.
async function subfolders(p: Place): Promise<string[]> {
  const found: string[] = [];
  await walk(p, (name, _dir, link, folder) => { if (link || folder) found.push(name); });
  return found;
}

type Fail = (shown: string, e: unknown) => void;

// Each uploads folder, one time.
async function places(d: UploadSweepDeps, fail: Fail): Promise<Place[]> {
  const found = new Map<string, Place>();
  const add = (p: Place): void => { const key = resolve(p.base, ...p.rel); if (!found.has(key)) found.set(key, p); };

  // The workspace folder (agents with no repo, also after their delete) and each work folder in it.
  const ws = resolve(d.workspaceDir);
  const work = join(ws, WORK_FOLDER);
  const inWs = uploadDirs({ id: "", repo: "", worktree: ws });
  inWs.forEach(add);
  try {
    for (const area of await subfolders({ base: ws, rel: [WORK_FOLDER] })) {
      if (AREA_RE.test(area)) for (const p of inWs) add({ base: ws, rel: [WORK_FOLDER, area, ...p.rel] });
    }
  } catch (e) { fail(work, e); }

  // Each record, a closed one too. The worktree itself can be no link: an agent can put one in its
  // place. (The workspace folder can be one: it is the user's, and it is in the list already.) A
  // work folder is done above, where the folder of them all can be no link too. An own clone: its
  // uploads are below.
  try {
    for (const rec of await d.agents.list()) {
      if (isClone(rec)) continue;
      for (const p of uploadDirs(rec)) {
        const wt = resolve(p.base);
        if (dirname(wt) !== work) add({ base: dirname(wt), rel: [basename(wt), ...p.rel] });
      }
    }
  } catch (e) { fail("the records of the agents", e); }

  // Separate users: each uploads/<id>, also with no record.
  if (d.clones) {
    const { uploads } = d.clones;
    const [base, name] = [dirname(uploads), basename(uploads)];
    try {
      for (const id of (await subfolders({ base, rel: [name], own: true })).filter(isAgentId)) add({ base, rel: [name, id], own: true });
    } catch (e) { fail(uploads, e); }
  }
  return [...found.values()];
}

export async function sweepUploads(d: UploadSweepDeps): Promise<{ files: number; bytes: number }> {
  const log = d.log ?? ((s: string): void => console.log(s));
  const remove = d.unlink ?? unlink;
  const now = d.now();
  const sum = { files: 0, bytes: 0 };
  // One line for each file or folder that fails (the first FAIL_LINES), and the round goes on. Gone
  // already is no failure.
  let failed = 0;
  const fail: Fail = (shown, e) => {
    const code = errCode(e);
    if (code === "ENOENT" || ++failed > FAIL_LINES) return;
    log(`[uploads] ${code ? `${shown}: ${code}` : (e instanceof Error ? e.message : String(e)).replace(/^\[chief\] /, "")}`);
  };
  for (const p of await places(d, fail)) {
    const shown = join(p.base, ...p.rel);
    try {
      await walk(p, async (name, dir) => {
        if (!uploadName(name)) return;
        try {
          const st = await lstat(at(dir, name));
          if (!st.isFile() || !(now - st.mtimeMs > UPLOAD_KEEP_MS)) return;
          await remove(at(dir, name));
          sum.files += 1;
          sum.bytes += st.size;
        } catch (e) { fail(join(shown, name), e); }
      });
    } catch (e) { fail(shown, e); }
  }
  if (failed > FAIL_LINES) log(`[uploads] ${failed - FAIL_LINES} more ${failed - FAIL_LINES === 1 ? "failure" : "failures"}`);
  if (sum.files > 0) log(`[uploads] removed ${sum.files} ${sum.files === 1 ? "file" : "files"} (${(sum.bytes / 1024 / 1024).toFixed(1)} MB) older than 7 days`);
  return sum;
}

// Soon after the start of the console, then each 24 hours.
export function startUploadSweep(d: UploadSweepDeps, everyMs: number = DAY_MS): () => void {
  let busy = false;
  const run = (): void => {
    if (busy) return;
    busy = true;
    // A round that fails as a whole is one line (not through `log`: that can be what failed). With no
    // catch, Node would stop the console.
    void sweepUploads(d).catch((e: unknown) => { console.warn("[uploads] the round failed:", e); }).finally(() => { busy = false; });
  };
  const first = setTimeout(run, Math.min(FIRST_MS, everyMs));
  const timer = setInterval(run, everyMs);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
