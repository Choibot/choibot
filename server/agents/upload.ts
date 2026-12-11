import { existsSync } from "node:fs";
import { mkdir, writeFile, readFile, readlink, appendFile, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, isAbsolute, resolve } from "node:path";
import { runGit } from "./git.js";
import { at, errCode, fdPath, openDirBelow, openDirIn, openProven, writeNew } from "./nofollow.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { sniffImage, type ImageExt } from "../chief/queue/media.js";
import { names, repoFoldersToRead } from "../names.mjs";
import { isAgentId } from "../ids.js";
import { cloneFolders, isClone, ownFolderProblem, ownOpenOrThrow, ownSubfolder } from "./agentclone.js";
import type { AgentRecord } from "./store.js";

export const EXT_BY_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export const TYPE_BY_EXT = Object.fromEntries(Object.entries(EXT_BY_TYPE).map(([type, ext]) => [ext, type])) as Record<ImageExt, string>;

// Other files go by the extension of their name: the client sends them as
// application/octet-stream with ?ext=. The list is fixed and has no type a
// browser runs (html, svg). The extension only picks an entry of this list:
// the server makes the file name, the client gives no path. Only a picture is
// ever served back (readUploadPicture): a PDF or a video never.
export const VIDEO_EXTS: ReadonlySet<string> = new Set(["mp4", "mov", "webm"]);
export const FILE_EXTS: ReadonlySet<string> = new Set(["pdf", "txt", "md", "csv", "tsv", "json", "log", "yaml", "yml", ...VIDEO_EXTS]);
// A picture: up to 10 MB (the chat reads it back into memory).
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
// Another file (a PDF, a short screen video): up to 25 MB. The hosted door takes at most 32 MB in one
// request and 64 MB of bodies of one session at one time; the client sends two files at a time.
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const uploadLimit = (ext: string): number => (FILE_EXTS.has(ext) ? MAX_FILE_BYTES : MAX_UPLOAD_BYTES);

// The extension to save an upload under, or null for a type that is not allowed.
export function uploadExt(contentType: string | undefined, ext: unknown): string | null {
  const type = (contentType ?? "").split(";")[0].trim().toLowerCase();
  if (EXT_BY_TYPE[type]) return EXT_BY_TYPE[type];
  const named = typeof ext === "string" ? ext.toLowerCase() : "";
  return type === "application/octet-stream" && FILE_EXTS.has(named) ? named : null;
}

export const ALLOWED_TEXT = [...new Set(Object.values(EXT_BY_TYPE)), ...FILE_EXTS].join(", ");

// An image keeps the old name (screenshot-…); another file is file-….
const stem = (ext: string): string => (FILE_EXTS.has(ext) ? "file" : "screenshot");

// The exact form of a name that the save functions below write, <stem>-<time>-<n>.<ext>, with the
// stem that fits the type; null for any other name. The clean-up (uploadSweep.ts) removes by it.
const NAME_RE = /^(screenshot|file)-\d+-\d+\.([a-z0-9]+)$/;
const PICTURE_EXTS: ReadonlySet<string> = new Set(Object.values(EXT_BY_TYPE));
export function uploadName(name: string): { ext: string; picture: boolean } | null {
  const [, was, ext] = NAME_RE.exec(name) ?? [];
  if (!ext || was !== stem(ext)) return null;
  const picture = PICTURE_EXTS.has(ext);
  return picture || FILE_EXTS.has(ext) ? { ext, picture } : null;
}

// The per-repo folder and the hook settings file (.choibot and .choibot-hooks.json on an install
// with the old names). The hook file holds the agent pass when the chief flag is on: never
// committable.
const UPLOAD_DIR = `${names().repoFolder}/uploads`;
const EXCLUDES = [`${names().repoFolder}/`, names().hooksFile];
let counter = 0;

// The time limit of the one git call of ensureChoiBotExcluded: a start runs it under the agent's lock (recovery.ts), so a
// git that hangs must not hold that agent's next start.
export const EXCLUDE_GIT_MS = 10_000;

// Make the worktree ignore our upload dir so screenshots never show up in the
// Changes rail / review diff. A linked worktree has no literal .git/info/exclude
// (its real exclude lives under .git/worktrees/<name>/info/), so resolve the
// path via git rather than hard-coding it.
// A non-git dir (the workspace agent runs in the bare workspace root) has no
// Changes rail to keep clean, so there is nothing to exclude — skip it.
// main: the agent's main repo, pinned as the common dir in a hardened
// deployment (ruling 2c-6-d), so info/exclude is the main repo's own.
export async function ensureChoiBotExcluded(worktree: string, main?: string, timeoutMs = EXCLUDE_GIT_MS): Promise<void> {
  let stdout: string;
  try {
    ({ stdout } = await runGit(worktree, ["-C", worktree, "rev-parse", "--git-path", "info/exclude"], { timeout: timeoutMs }, main));
  } catch { return; }
  const out = stdout.trim();
  const excludePath = isAbsolute(out) ? out : join(worktree, out);
  let cur = "";
  try { cur = await readFile(excludePath, "utf8"); } catch { /* no exclude file yet */ }
  const have = new Set(cur.split("\n").map((l) => l.trim()));
  const missing = EXCLUDES.filter((e) => !have.has(e));
  if (missing.length === 0) return;
  await appendFile(excludePath, (cur === "" || cur.endsWith("\n") ? "" : "\n") + missing.join("\n") + "\n");
}

export async function saveUpload(worktree: string, buf: Buffer, ext: string, main?: string): Promise<string> {
  if (hardenedDeployment()) return saveUploadNoFollow(worktree, buf, ext, main);
  await mkdir(join(worktree, UPLOAD_DIR), { recursive: true });
  await ensureChoiBotExcluded(worktree, main);
  const rel = `${UPLOAD_DIR}/${stem(ext)}-${Date.now()}-${counter++}.${ext}`;
  await writeFile(join(worktree, rel), buf);
  return rel;
}

// Hardened (ruling 2c-7-a): the worktree is agent-writable, so .choibot/uploads
// is opened (made when missing) without following a symlink and the file is
// a new one (O_EXCL). Same steps and path as saveUpload otherwise.
async function saveUploadNoFollow(worktree: string, buf: Buffer, ext: string, main?: string): Promise<string> {
  const dir = await openDirBelow(worktree, UPLOAD_DIR.split("/"));
  try {
    await ensureChoiBotExcluded(worktree, main);
    const name = `${stem(ext)}-${Date.now()}-${counter++}.${ext}`;
    await writeNew(dir, name, buf);
    return `${UPLOAD_DIR}/${name}`;
  } finally {
    await dir.close();
  }
}

// Strong protection (design B, agentclone.ts): the upload of an agent with its own clone goes to
// AGENT_HOME_ROOT/uploads/<id>/ (the console's, the agents may read), never into the clone. A new
// file (O_EXCL). Returns its full path.
export async function saveCloneUpload(id: string, buf: Buffer, ext: string): Promise<string> {
  const f = cloneFolders();
  if (!f) throw new Error("no uploads folder");
  const dir = await ownSubfolder(f.uploads, id);
  const path = join(dir, `${stem(ext)}-${Date.now()}-${counter++}.${ext}`);
  await writeFile(path, buf, { flag: "wx", mode: 0o640 });
  return path;
}

// Where a file that the user gives an agent goes, and the path that the agent reads: the
// composer's upload and an image of a ticket answer (chief/queue/answerImages.ts) take this one
// way. Strong protection with a clone: AGENT_HOME_ROOT/uploads/<id>/ (a full path). Else the
// agent's worktree (a lead or a master: its home), .choibot/uploads (a path relative to it).
export type UploadTarget = Pick<AgentRecord, "id" | "worktree" | "repo" | "clone">;
export const NO_UPLOAD_FOLDER = "the agent has no worktree to put the file in";
export const uploadFolderMissing = (rec: UploadTarget): boolean => !isClone(rec) && (!rec.worktree || !existsSync(rec.worktree));
export function saveAgentUpload(rec: UploadTarget, buf: Buffer, ext: string): Promise<string> {
  if (uploadFolderMissing(rec)) return Promise.reject(new Error(NO_UPLOAD_FOLDER));
  return isClone(rec) ? saveCloneUpload(rec.id, buf, ext) : saveUpload(rec.worktree, buf, ext, rec.repo);
}

// The folders that can hold the uploads of a record, for nofollow.ts openDirIn: `base` is the
// console's own layout, no part of `rel` may be a link. A worktree: in each per-repo folder that the
// console reads. A clone: AGENT_HOME_ROOT/uploads/<id> (check it with ownFolderProblem before use).
// Empty when there is no such place. Nothing is opened here.
export function uploadDirs(rec: UploadTarget): { base: string; rel: string[] }[] {
  if (isClone(rec)) {
    const f = cloneFolders();
    return f && isAgentId(rec.id) ? [{ base: f.uploads, rel: [rec.id] }] : [];
  }
  // A relative path would depend on the console's own folder.
  if (typeof rec.worktree !== "string" || !isAbsolute(rec.worktree)) return [];
  return repoFoldersToRead().map((folder) => ({ base: rec.worktree, rel: [folder, "uploads"] }));
}

// The READ of one picture that went to an agent, for the user's chat (GET .../upload/:name). The
// agent can write in its folder at any time, so the name and the path prove nothing:
//   - a picture's name of the exact form that the save writes (no separator, no "..");
//   - the folder is opened with no link on the way (the worktree itself is no link too: the agent can
//     put one in its place; the workspace folder is the user's, and it can be one), and the file
//     relative to the OPEN folder, with
//     the checks of openProven: no link, no wait on a FIFO, a regular file with one link, its real
//     path in that folder;
//   - the size of the open file, and never more bytes than that size, also when the file grows;
//   - the bytes say that it is a picture, and of which type.
// Null for all else, an I/O error too: the caller has one answer for each of them. A link in place of
// a folder, a folder that is not the console's, an I/O error: one log line, never a file's bytes.
export type UploadPicture = { buf: Buffer; ext: ImageExt };
export async function readUploadPicture(rec: UploadTarget, name: string, workspaceDir: string): Promise<UploadPicture | null> {
  if (!uploadName(name)?.picture) return null;
  let why = "";
  // A folder that is refused does not hide the next one (an install that reads two repo folders).
  for (const { base, rel } of uploadDirs(rec)) {
    const wt = resolve(base);
    const asGiven = isClone(rec) || wt === resolve(workspaceDir);
    try {
      const found = asGiven ? await pictureIn(base, rel, name, isClone(rec)) : await pictureIn(dirname(wt), [basename(wt), ...rel], name, false);
      if (found) return found;
    } catch (e) {
      why ||= errCode(e) || (e instanceof Error ? e.message.replace(/^\[chief\] /, "") : "error");
    }
  }
  if (why) console.warn(`[uploads] a picture of agent ${rec.id} was not read: ${why}`);
  return null;
}

// `own`: the folder and the one above it are the console's alone, as for the write (ownSubfolder). The
// folder itself is checked open: what has its name by now can be another one.
async function pictureIn(base: string, rel: string[], name: string, own: boolean): Promise<UploadPicture | null> {
  const dir = await openDirIn(base, rel);
  if (!dir) return null;
  try {
    if (own) {
      const problem = await ownFolderProblem(base);
      if (problem) throw new Error(problem);
      await ownOpenOrThrow(dir, join(base, ...rel));
    }
    const fh = await openProven(at(dir, name), { root: await readlink(fdPath(dir)) });
    if (!fh) return null;
    try { return await pictureOf(fh); } finally { await fh.close(); }
  } finally {
    await dir.close();
  }
}

async function pictureOf(fh: FileHandle): Promise<UploadPicture | null> {
  const { size } = await fh.stat();
  if (size < 1 || size > MAX_UPLOAD_BYTES) return null;
  const buf = Buffer.alloc(size);
  for (let n = 0; n < size; ) {
    const { bytesRead } = await fh.read(buf, n, size - n, n);
    if (bytesRead === 0) return null; // shorter now
    n += bytesRead;
  }
  const ext = sniffImage(buf);
  return ext && { buf, ext };
}
