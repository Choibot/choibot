// server/svc/pack.ts — the copy of a program folder as one "svcpack 1" stream (R8).
//
//   svcpack 1\n
//   d <path>\n                    a folder, before each entry in it
//   f <size> <path>\n<size bytes> a file
//   end <entries> <bytes>\n       the last line; nothing comes after it
//
// The helper verb svc-pack makes this stream as the agents' account, so unpackStream trusts no
// field of it: it checks the header, each path, each number, the limits of rules.mjs, the end
// line, and takes no mode from the stream. It writes each entry new (O_EXCL, O_NOFOLLOW) with the
// console's modes and the group of the services, and on any error removes what it wrote.
// packDir makes the same stream from a folder the console reads itself.
import { createHash, type Hash } from "node:crypto";
import {
  closeSync, constants as C, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmSync, statSync, writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { cleanText, COPY_MAX_BYTES, COPY_MAX_ENTRIES } from "./rules.mjs";

/** The words when the folder changed while the helper read it (Review Focus 1). */
export const COPY_CHANGED = "The folder changed while it was read. Try again.";

const HEADER = Buffer.from("svcpack 1");
const NOT_SVCPACK = "copy: the stream does not start with svcpack 1";
// A line is "f", a size of at most 16 digits and a path: far below this.
const LINE_MAX = 8192;
// A count or a size: plain digits, no sign, no leading zero.
const DIGITS_RE = /^(?:0|[1-9][0-9]{0,15})$/;
const DIR_RE = /^d (.*)$/s;
const FILE_RE = /^f ([^ ]+) (.*)$/s;
const END_RE = /^end ([^ ]+) ([^ ]+)$/;
/** The modes of a copy: a folder and a file. */
export const DIR_MODE = 0o2750;
export const FILE_MODE = 0o440;
const READ_CHUNK = 65536;

/**
 * A refusal of the stream (a bad field, a limit, an early end, the source's own error): the words
 * are final and are about the stream. Any other error of unpackStream is the console's own (it
 * could not write the copy).
 */
export class CopyRefusal extends Error {}

/** A path for an error line: JSON quotes, every byte past ASCII written as \uXXXX, cut at 200. */
function shown(p: string): string {
  const cut = p.length > 200 ? `${p.slice(0, 200)}...` : p;
  return JSON.stringify(cut).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The first line of an error, plain, at most 300 characters. */
function oneLine(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return cleanText(text.split("\n")[0]).slice(0, 300).trim();
}

/** null = a plain relative path; else the one-line refusal. */
function pathWhy(p: string): string | null {
  if (cleanText(p) !== p) return `copy: a path with a control or hidden character: ${shown(p)}`;
  if (p === "" || p.startsWith("/") || p.split("/").some((x) => x === "" || x === "." || x === "..")) {
    return `copy: a path that is absolute, empty or has an empty, "." or ".." part: ${shown(p)}`;
  }
  return null;
}

/** Sets the group and the mode through an fd, so the umask takes no bit away. */
export function own(fd: number, gid: number, mode: number): void {
  fchownSync(fd, -1, gid);
  fchmodSync(fd, mode);
}

/** A new folder (it must not be there) with the console's mode and the group gid. */
function newDir(path: string, gid: number): void {
  mkdirSync(path, { mode: 0o700 });
  const fd = openSync(path, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
  try {
    own(fd, gid, DIR_MODE);
  } finally {
    closeSync(fd);
  }
}

/**
 * Reads a "svcpack 1" stream into dest, a folder that this call makes (it must not be there).
 * Folders get 02750 and files 0440, each with the group gid. Returns each file in stream order
 * with its size and sha256, and the sum of the sizes. On any error the source is stopped, dest is
 * removed and the Error has one line. A CopyRefusal is the refusal, COPY_CHANGED when the stream
 * ends early, or the first line of the source's own error; a plain Error is the console's own.
 */
export async function unpackStream(
  src: Readable, dest: string, gid: number,
): Promise<{ files: { path: string; size: number; sha256: string }[]; bytes: number }> {
  try {
    mkdirSync(dest, { mode: 0o700 });
  } catch (e) {
    src.destroy();
    throw new Error(`copy: ${oneLine(e)}`);
  }
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const files: { path: string; size: number; sha256: string }[] = [];
  const seen = new Set<string>();
  const dirs = new Set<string>();
  let state: "header" | "entry" | "body" | "done" = "header";
  let pending = Buffer.alloc(0);
  let entries = 0;
  let bytes = 0;
  // The file being written.
  let fd: number | null = null;
  let left = 0;
  let hash: Hash | null = null;
  let cur = { path: "", size: 0 };

  const endFile = (): void => {
    closeSync(fd!);
    fd = null;
    files.push({ path: cur.path, size: cur.size, sha256: hash!.digest("hex") });
    hash = null;
    state = "entry";
  };

  const entryPath = (p: string): string => {
    entries++;
    if (entries > COPY_MAX_ENTRIES) throw new CopyRefusal(`copy: more than ${COPY_MAX_ENTRIES} entries`);
    const why = pathWhy(p);
    if (why) throw new CopyRefusal(why);
    if (seen.has(p)) throw new CopyRefusal(`copy: a path that is twice in the stream: ${shown(p)}`);
    const slash = p.lastIndexOf("/");
    if (slash >= 0 && !dirs.has(p.slice(0, slash))) throw new CopyRefusal(`copy: a path whose folder is not in the stream before it: ${shown(p)}`);
    seen.add(p);
    return join(dest, p);
  };

  const line = (raw: Buffer): void => {
    if (state === "header") {
      if (!raw.equals(HEADER)) throw new CopyRefusal(NOT_SVCPACK);
      state = "entry";
      return;
    }
    let text: string;
    try {
      text = decoder.decode(raw);
    } catch {
      throw new CopyRefusal("copy: a line that is not UTF-8 text");
    }
    let m = DIR_RE.exec(text);
    if (m) {
      const at = entryPath(m[1]);
      newDir(at, gid);
      dirs.add(m[1]);
      return;
    }
    m = FILE_RE.exec(text);
    if (m && DIGITS_RE.test(m[1])) {
      const size = Number(m[1]);
      const at = entryPath(m[2]);
      if (size > COPY_MAX_BYTES - bytes) throw new CopyRefusal(`copy: more than ${COPY_MAX_BYTES} bytes`);
      bytes += size;
      fd = openSync(at, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, FILE_MODE);
      own(fd, gid, FILE_MODE);
      hash = createHash("sha256");
      cur = { path: m[2], size };
      left = size;
      state = "body";
      if (left === 0) endFile();
      return;
    }
    m = END_RE.exec(text);
    if (m && DIGITS_RE.test(m[1]) && DIGITS_RE.test(m[2])) {
      if (Number(m[1]) !== entries || Number(m[2]) !== bytes) {
        throw new CopyRefusal("copy: the end line does not match the entries and bytes that were read");
      }
      state = "done";
      return;
    }
    throw new CopyRefusal("copy: a line that is not an entry");
  };

  const take = (chunk: Buffer): void => {
    let off = 0;
    while (off < chunk.length) {
      if (state === "done") throw new CopyRefusal("copy: the stream has bytes after its end line");
      if (state === "body") {
        const n = Math.min(left, chunk.length - off);
        const part = chunk.subarray(off, off + n);
        for (let w = 0; w < part.length;) w += writeSync(fd!, part, w, part.length - w);
        hash!.update(part);
        left -= n;
        off += n;
        if (left === 0) endFile();
        continue;
      }
      const nl = chunk.indexOf(0x0a, off);
      const end = nl < 0 ? chunk.length : nl;
      if (pending.length + (end - off) > LINE_MAX) {
        throw new CopyRefusal(state === "header" ? NOT_SVCPACK : `copy: a line longer than ${LINE_MAX} bytes`);
      }
      const part = chunk.subarray(off, end);
      if (nl < 0) {
        pending = Buffer.concat([pending, part]);
        return;
      }
      const raw = pending.length ? Buffer.concat([pending, part]) : part;
      pending = Buffer.alloc(0);
      off = nl + 1;
      line(raw);
    }
  };

  try {
    const dfd = openSync(dest, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
    try {
      own(dfd, gid, DIR_MODE);
    } finally {
      closeSync(dfd);
    }
    const it = src[Symbol.asyncIterator]() as AsyncIterator<Buffer | string>;
    for (;;) {
      let r: IteratorResult<Buffer | string>;
      try {
        r = await it.next();
      } catch (e) {
        throw new CopyRefusal(oneLine(e) || "copy: the source failed");
      }
      if (r.done) break;
      take(typeof r.value === "string" ? Buffer.from(r.value) : r.value);
    }
    if (state === "header") throw new CopyRefusal(NOT_SVCPACK);
    if (state !== "done") throw new CopyRefusal(COPY_CHANGED);
    return { files, bytes };
  } catch (e) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch { /* closed */ }
    }
    src.destroy();
    rmSync(dest, { recursive: true, force: true });
    throw e instanceof CopyRefusal ? new CopyRefusal(e.message) : new Error(`copy: ${oneLine(e)}`);
  }
}

type Entry = { kind: "d" | "f"; path: string; size: number };

/** Each entry under base, a folder before its contents, names in code-unit order. */
function listDir(base: string): { list: Entry[]; bytes: number } {
  const list: Entry[] = [];
  let bytes = 0;
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(base, rel)).sort()) {
      const p = rel ? `${rel}/${name}` : name;
      const why = pathWhy(p);
      if (why) throw new CopyRefusal(why);
      const s = lstatSync(join(base, p));
      if (s.isDirectory()) list.push({ kind: "d", path: p, size: 0 });
      else if (s.isFile()) {
        list.push({ kind: "f", path: p, size: s.size });
        bytes += s.size;
      } else throw new CopyRefusal(`copy: a link or special file: ${shown(p)}`);
      if (list.length > COPY_MAX_ENTRIES) throw new CopyRefusal(`copy: more than ${COPY_MAX_ENTRIES} entries`);
      if (bytes > COPY_MAX_BYTES) throw new CopyRefusal(`copy: more than ${COPY_MAX_BYTES} bytes`);
      if (s.isDirectory()) walk(p);
    }
  };
  walk("");
  return { list, bytes };
}

async function* packGen(dir: string): AsyncGenerator<Buffer> {
  try {
    const base = realpathSync(dir);
    if (!statSync(base).isDirectory()) throw new CopyRefusal(`copy: not a folder: ${shown(dir)}`);
    // The whole list first, as the helper does: a refusal comes before any entry.
    const { list, bytes } = listDir(base);
    yield Buffer.from("svcpack 1\n");
    for (const e of list) {
      if (e.kind === "d") {
        yield Buffer.from(`d ${e.path}\n`);
        continue;
      }
      const fh = await open(join(base, e.path), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      try {
        const s = await fh.stat();
        if (!s.isFile() || s.size !== e.size) throw new CopyRefusal(COPY_CHANGED);
        yield Buffer.from(`f ${e.size} ${e.path}\n`);
        for (let left = e.size; left > 0;) {
          const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, left));
          const { bytesRead } = await fh.read(buf, 0, buf.length, null);
          if (bytesRead === 0) throw new CopyRefusal(COPY_CHANGED);
          left -= bytesRead;
          yield buf.subarray(0, bytesRead);
        }
      } finally {
        await fh.close();
      }
    }
    yield Buffer.from(`end ${list.length} ${bytes}\n`);
  } catch (e) {
    throw e instanceof CopyRefusal ? new Error(e.message) : new Error(`copy: ${oneLine(e)}`);
  }
}

/** The "svcpack 1" stream of a folder that the console reads itself: no link, no special file. */
export function packDir(dir: string): Readable {
  return Readable.from(packGen(dir), { objectMode: false });
}
