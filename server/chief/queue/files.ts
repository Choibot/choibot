// server/chief/queue/files.ts — the files of a ticket: what an agent hands to the user to save (a
// video, a PDF, an archive). Each is one file of the agent's folder, copied once at add time; the
// item stores the copy (QueueStore.filePath), so a later change of the agent's file changes
// nothing. The console never shows or runs a file: its one use is the user's Download
// (GET /api/queue/:id/files/:n, an attachment of type application/octet-stream).
import { lstat, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { maskSecrets } from "../../secrets/mask.js";
import { copyAgentFile, type AsAgent } from "./media.js";

export const FILES_MAX = 4;
// The largest file: 50 MB.
export const FILE_MAX_BYTES = 50 * 1024 * 1024;
export const FILE_MAX_TEXT = "50 MB";
// With strong protection a file is read as the agent through the helper, which gives at most 8 MB
// (deploy/choibot-agent-exec READ_FILE_MAX) and refuses a larger ask for any file.
export const FILE_HELPER_MAX_BYTES = 8 * 1024 * 1024;
export const FILE_HELPER_MAX_TEXT = "8 MB";
// The files of all tickets together: 1 GB (the smallest hosted server has 40 GB of disk for
// everything). Counted on the disk (filesInUse) inside the copy lock (withFileLock).
export const TICKET_FILES_MAX_BYTES = 1024 * 1024 * 1024;
export const TICKET_FILES_MAX_TEXT = "1 GB";
// The longest wait of an add for the copy lock.
export const FILE_LOCK_WAIT_MS = 60_000;
// The longest turn of one copy: 30 s, the helper's own limit for one read (strong protection). A
// file of 50 MB then needs 1.7 MB/s, far below a disk; a waiter (60 s) outlasts two stuck turns.
export const FILE_COPY_MAX_MS = 30_000;
const NAME_MAX = 100;

// The name the user's browser saves under: the file's base name with only A-Z a-z 0-9 . _ -, no
// dot at its start (never a hidden file) and at most NAME_MAX characters (the end is kept: it has
// the extension). The agent controls the name, so it shows as it is in every line and header.
export function fileName(path: string): string {
  const safe = basename(path).replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  return safe.length > NAME_MAX ? safe.slice(safe.length - NAME_MAX).replace(/^\.+/, "") || "file" : safe || "file";
}

/**
 * One file of a ticket copied to `dest`, with the boundary of a ticket page (media.ts
 * copyAgentFile: inside the agent's real folder, a regular file, no link as its last part, no
 * other hard link; through the helper with strong protection). Any type of bytes; not empty; at
 * most FILE_MAX_BYTES (FILE_HELPER_MAX_BYTES with strong protection). `room(size)`: see
 * copyAgentFile.
 */
export async function copyTicketFile(d: {
  roots: string[]; cwd: string; path: string; asAgent?: AsAgent; dest: string; room: (size: number) => Promise<string | null>; signal?: AbortSignal;
}): Promise<{ ok: true; name: string; bytes: number } | { ok: false; error: string; diskFull?: true }> {
  const strong = d.asAgent !== undefined;
  const f = await copyAgentFile({
    roots: d.roots, cwd: d.cwd, path: d.path, dest: d.dest, room: d.room, ...(d.signal ? { signal: d.signal } : {}),
    maxBytes: strong ? FILE_HELPER_MAX_BYTES : FILE_MAX_BYTES,
    maxText: strong ? `${FILE_HELPER_MAX_TEXT} (the limit of a file on a console with strong protection)` : `${FILE_MAX_TEXT} (the limit of a file)`,
    ...(d.asAgent ? { asAgent: d.asAgent } : {}),
  });
  if (!f.ok) return f;
  // The mask of secrets (server/secrets/mask.ts) before the safe characters: a secret with a
  // character that fileName changes would no longer match after it.
  return { ok: true, name: fileName(maskSecrets(d.path)), bytes: f.bytes };
}

const mb = (bytes: number): string => `${(bytes / 1048576).toFixed(1)} MB`;

// The reason of a refusal for want of room (copyAgentFile names the path before it).
export function noRoomText(used: number, size: number): string {
  return `no room: the files of all tickets may use ${TICKET_FILES_MAX_TEXT}; ${mb(used)} are in use and this file has ${mb(size)}. ` +
    "Send a smaller file, or name its path in the body. Room comes back when old tickets with files go (30 days after their close).";
}

const gone = (e: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException | undefined)?.code ?? "");

// The bytes of every ticket's files on the disk: the regular files of media/<id>/files/, in one
// walk. Copies in progress and leftovers count too. No media folder: 0.
export async function filesInUse(mediaDir: string): Promise<number> {
  let ids: string[];
  try { ids = await readdir(mediaDir); } catch (e) {
    if (gone(e)) return 0;
    throw e;
  }
  let sum = 0;
  for (const id of ids) {
    const dir = join(mediaDir, id, "files");
    let names: string[];
    try { names = await readdir(dir); } catch (e) {
      if (gone(e)) continue;
      throw e;
    }
    for (const n of names) {
      const st = await lstat(join(dir, n)).catch((e: unknown) => { if (gone(e)) return null; throw e; });
      if (st?.isFile()) sum += st.size;
    }
  }
  return sum;
}

export class FileLockTimeout extends Error {
  constructor(waitMs: number) { super(`waited ${waitMs} ms for the copy of another ticket's files`); this.name = "FileLockTimeout"; }
}

export class FileCopyTooLong extends Error {
  constructor(maxMs: number) { super(`the copy took more than ${maxMs} ms`); this.name = "FileCopyTooLong"; }
}

// The end of the last turn in line (one line for the whole console, not one per ticket).
let fileLockTail: Promise<void> = Promise.resolve();

/**
 * One file copy at a time for the whole console: `fn` runs when every turn before it has ended,
 * and its turn ends when `fn` ends (also when it throws). A caller that waits longer than `waitMs`
 * gets FileLockTimeout, and its `fn` never runs; its turn ends at once, so the callers behind it
 * wait only for the turns before it. A turn that lasts longer than `turnMs` ends at that time: the
 * caller gets FileCopyTooLong, and the signal given to `fn` aborts (copyAgentFile then stops; a
 * read that never returns cannot be stopped, but it writes nothing more).
 */
export function withFileLock<T>(fn: (signal: AbortSignal) => Promise<T>, waitMs = FILE_LOCK_WAIT_MS, turnMs = FILE_COPY_MAX_MS): Promise<T> {
  const before = fileLockTail;
  let end!: () => void;
  const ended = new Promise<void>((r) => { end = r; });
  fileLockTail = before.then(() => ended);
  return new Promise<T>((resolve, reject) => {
    let state: "wait" | "gone" | "run" = "wait";
    const timer = setTimeout(() => {
      if (state !== "wait") return;
      state = "gone";
      end();
      reject(new FileLockTimeout(waitMs));
    }, waitMs);
    timer.unref();
    void before.then(async () => {
      clearTimeout(timer);
      if (state === "gone") return;
      state = "run";
      const stop = new AbortController();
      const limit = setTimeout(() => {
        const e = new FileCopyTooLong(turnMs);
        stop.abort(e);
        end();
        reject(e);
      }, turnMs);
      limit.unref();
      try {
        resolve(await fn(stop.signal));
      } catch (e) {
        reject(e);
      } finally {
        clearTimeout(limit);
        end();
      }
    });
  });
}
