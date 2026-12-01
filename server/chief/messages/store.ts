// server/chief/messages/store.ts — the log of the messages between agents: one JSONL file per
// month (UTC) of a message's `at`, <chief data dir>/messages/<yyyy-mm>.jsonl. A new message is one
// line {id, at, from, to, bytes, state, [reason,] text}; each change of its state is one short line
// {id, state, at[, reason]} in the file of the message's own month; a read folds the lines. A line
// that does not parse or has a bad shape is skipped.
//
// The folder is 0700 and each file 0600, owned by the console's account: made with these modes,
// set again on each open, and a folder or file of another account is refused. Writes go on one
// promise chain (onChain on the folder). After the first load the metadata of the last 31 days and
// the text of each open message stay in memory; `list` reads the files for the other texts. A file
// is read by lines in chunks (never as one string), so a file of any size reads; a line over
// MAX_LINE is skipped. The deliverer writes few lines for each message (deliver.ts) and the API
// limits the messages (api.ts), so at most two month files (about 61 days) are kept.
import { randomInt } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { onChain } from "../files.js";

// stored: waits for the deliverer; delivering: a send is out (on disk before the send); waiting:
// the receiver is stopped (reason); delivered, expired (24 h with no delivery) and failed (the
// receiver is gone or refused it) are final.
export type MsgState = "stored" | "delivering" | "delivered" | "waiting" | "expired" | "failed";

/** `from`: an agent id or "user". `stateAt`: the time of the last state line (`at` for a new one). */
export type MsgMeta = { id: string; at: number; from: string; to: string; bytes: number; state: MsgState; stateAt: number; reason?: string };
export type Message = MsgMeta & { text: string };

export const MESSAGE_ID_RE = /^m_[0-9a-z]{8}$/;
export const OPEN_STATES: ReadonlySet<MsgState> = new Set<MsgState>(["stored", "delivering", "waiting"]);

const STATES: ReadonlySet<string> = new Set<MsgState>(["stored", "delivering", "delivered", "waiting", "expired", "failed"]);
const DAY_MS = 86_400_000;
// A month file goes this long after its newest line (and only once its month has ended).
const KEEP_MS = 30 * DAY_MS;
// The metadata kept in memory: every message of a month file that can still be written to.
const MEMORY_MS = 31 * DAY_MS;
const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;
const NEW_ID_TRIES = 10;
// A read takes this much of a file at a time.
const CHUNK = 64 * 1024;
// The longest line a read takes (bytes, without its line break): more than the API's body limit
// (1 MiB), so each line that a send can make reads.
export const MAX_LINE = 2 * 1024 * 1024;
// Read and append opens: never follow a link, and never wait on a file that is not a regular file
// (a FIFO); `owned` then refuses it.
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const APPEND_FLAGS = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";
function newMessageId(): string {
  let s = "m_";
  for (let i = 0; i < 8; i++) s += B36[randomInt(36)];
  return s;
}

const pad = (n: number) => String(n).padStart(2, "0");
// "2027-01": the month (UTC) of a time, the name of its file.
function monthOf(at: number): string {
  const d = new Date(at);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
// The first millisecond after the month of a file.
function monthEnd(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return Date.UTC(y, m, 1);
}
const fileOf = (dir: string, month: string) => join(dir, `${month}.jsonl`);

type MsgLine = Omit<MsgMeta, "stateAt"> & { text: string };
type StateLine = { id: string; state: MsgState; at: number; reason?: string };

// One line of a month file, or null for a line to skip.
function parseLine(raw: string): { msg: MsgLine } | { change: StateLine } | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (typeof o.id !== "string" || !MESSAGE_ID_RE.test(o.id)) return null;
  if (typeof o.state !== "string" || !STATES.has(o.state)) return null;
  if (typeof o.at !== "number" || !Number.isFinite(o.at)) return null;
  if (o.reason !== undefined && typeof o.reason !== "string") return null;
  const base = { id: o.id, state: o.state as MsgState, at: o.at, ...(o.reason === undefined ? {} : { reason: o.reason as string }) };
  if (!("text" in o)) return { change: base };
  if (typeof o.text !== "string" || typeof o.from !== "string" || typeof o.to !== "string") return null;
  if (typeof o.bytes !== "number" || !Number.isSafeInteger(o.bytes) || o.bytes < 0) return null;
  return { msg: { ...base, from: o.from, to: o.to, bytes: o.bytes, text: o.text } };
}

// Each line of a file (UTF-8, without its line break), read CHUNK bytes at a time. A line longer
// than MAX_LINE is skipped, so no string is longer than that.
async function* linesOf(fh: FileHandle): AsyncGenerator<string> {
  const buf = Buffer.alloc(CHUNK);
  let parts: Buffer[] = [];
  let len = 0;
  let tooLong = false;
  for (let pos = 0; ;) {
    const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
    if (bytesRead === 0) break;
    pos += bytesRead;
    const chunk = buf.subarray(0, bytesRead);
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
      const piece = chunk.subarray(start, nl);
      const line = !tooLong && len + piece.length <= MAX_LINE ? Buffer.concat([...parts, piece]).toString("utf8") : null;
      parts = [];
      len = 0;
      tooLong = false;
      start = nl + 1;
      if (line !== null) yield line;
    }
    const rest = chunk.subarray(start);
    if (tooLong || rest.length === 0) continue;
    if (len + rest.length > MAX_LINE) {
      tooLong = true;
      parts = [];
      len = 0;
    } else {
      // A copy: the next read writes into buf.
      parts.push(Buffer.from(rest));
      len += rest.length;
    }
  }
  if (!tooLong && len > 0) yield Buffer.concat(parts).toString("utf8");
}

// Which texts a fold keeps: those of the messages that are open at the end of the file, or those
// of the ids in a set.
type KeepTexts = "open" | ReadonlySet<string>;
type Fold = { metas: Map<string, MsgMeta>; texts: Map<string, string>; newest: number };

// The messages of one month file with their lines folded, and the `at` of its newest line. A
// message line of another month, a second message line of one id and a state line of an id the
// file has not named are skipped. Only the texts that `keep` names stay in memory.
async function foldLines(lines: AsyncIterable<string>, month: string, keep: KeepTexts): Promise<Fold> {
  const metas = new Map<string, MsgMeta>();
  const texts = new Map<string, string>();
  let newest = -Infinity;
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    const line = parseLine(raw);
    if (!line) continue;
    if ("msg" in line) {
      const { text, ...m } = line.msg;
      if (metas.has(m.id) || monthOf(m.at) !== month) continue;
      metas.set(m.id, { ...m, stateAt: m.at });
      if (keep === "open" ? OPEN_STATES.has(m.state) : keep.has(m.id)) texts.set(m.id, text);
      newest = Math.max(newest, m.at);
      continue;
    }
    const c = line.change;
    const cur = metas.get(c.id);
    if (!cur) continue;
    const { reason: _old, ...rest } = cur;
    metas.set(c.id, { ...rest, state: c.state, stateAt: c.at, ...(c.reason === undefined ? {} : { reason: c.reason }) });
    // An end is final (the deliverer never opens a message again): its text goes.
    if (keep === "open" && !OPEN_STATES.has(c.state)) texts.delete(c.id);
    newest = Math.max(newest, c.at);
  }
  return { metas, texts, newest };
}

const metaOf = (m: Message): MsgMeta => {
  const { text: _text, ...meta } = m;
  return meta;
};

type NewMessage = { from: string; to: string; text: string; state: "stored" | "waiting"; reason?: string };

export class MessageStore {
  private readonly key: string;
  private readonly now: () => number;
  // The owner each folder and file must have; undefined where the platform has no uids.
  private readonly uid: number | undefined;
  private loading: Promise<void> | null = null;
  // By id, in the order of the lines.
  private readonly metas = new Map<string, MsgMeta>();
  // The text of each open message.
  private readonly texts = new Map<string, string>();

  constructor(private readonly dir: string, o: { now?: () => number; uid?: number } = {}) {
    this.key = resolve(dir);
    this.now = o.now ?? Date.now;
    this.uid = o.uid ?? process.getuid?.();
  }

  // A new message (state stored or waiting) with a new id; `bytes` is the UTF-8 length of its text.
  async add(m: NewMessage): Promise<Message> {
    return (await this.addWithin(m, Infinity))!;
  }

  // As add, but only while the receiver has fewer than `maxOpen` open messages (else null): the
  // count and the write are one step of the store's chain.
  async addWithin(m: NewMessage, maxOpen: number): Promise<Message | null> {
    await this.load();
    return onChain(this.key, async () => {
      if (maxOpen !== Infinity && this.openTo(m.to) >= maxOpen) return null;
      let id = newMessageId();
      for (let i = 1; this.metas.has(id); i++) {
        if (i >= NEW_ID_TRIES) throw new Error("messages: no free id");
        id = newMessageId();
      }
      const at = this.now();
      const reason = m.reason === undefined ? {} : { reason: m.reason };
      const bytes = Buffer.byteLength(m.text, "utf8");
      await this.append(monthOf(at), { id, at, from: m.from, to: m.to, bytes, state: m.state, ...reason, text: m.text });
      const msg: Message = { id, at, from: m.from, to: m.to, bytes, state: m.state, stateAt: at, ...reason, text: m.text };
      this.metas.set(id, metaOf(msg));
      this.texts.set(id, m.text);
      return { ...msg };
    });
  }

  // One state line in the file of the message's own month. An id the store does not hold (none
  // such, or older than the memory) writes nothing.
  async setState(id: string, state: MsgState, reason?: string): Promise<void> {
    await this.load();
    await onChain(this.key, async () => {
      const cur = this.metas.get(id);
      if (!cur) return;
      const month = monthOf(cur.at);
      const at = this.now();
      await this.append(month, { id, state, at, ...(reason === undefined ? {} : { reason }) });
      const { reason: _old, ...rest } = cur;
      this.metas.set(id, { ...rest, state, stateAt: at, ...(reason === undefined ? {} : { reason }) });
      if (!OPEN_STATES.has(state)) this.texts.delete(id);
      else if (!this.texts.has(id)) {
        const text = (await this.readMonth(month, new Set([id]))).texts.get(id);
        if (text !== undefined) this.texts.set(id, text);
      }
    });
  }

  // How many open messages `to` has.
  openTo(to: string): number {
    let n = 0;
    for (const m of this.metas.values()) if (m.to === to && OPEN_STATES.has(m.state)) n++;
    return n;
  }

  // The open messages with their text, oldest first.
  async open(): Promise<Message[]> {
    await this.load();
    return [...this.metas.values()].filter((m) => OPEN_STATES.has(m.state)).sort((a, b) => a.at - b.at)
      .map((m) => ({ ...m, text: this.texts.get(m.id) ?? "" }));
  }

  // New first. `party`: only the messages from or to it; `with`: only those between `party` and
  // `with` (with no `party`: those from or to `with`).
  async list(o: { party?: string; with?: string; limit: number }): Promise<Message[]> {
    await this.load();
    const { party, with: other } = o;
    const match = (m: MsgMeta): boolean => {
      if (party !== undefined && other !== undefined) return (m.from === party && m.to === other) || (m.from === other && m.to === party);
      const who = party ?? other;
      return who === undefined || m.from === who || m.to === who;
    };
    return onChain(this.key, async () => {
      // Reversed, then a stable sort: of two messages of one millisecond the later one comes first.
      const picked = [...this.metas.values()].reverse().filter(match).sort((a, b) => b.at - a.at).slice(0, Math.max(0, o.limit));
      const need = new Map<string, Set<string>>();
      for (const m of picked) {
        if (this.texts.has(m.id)) continue;
        const month = monthOf(m.at);
        need.set(month, (need.get(month) ?? new Set<string>()).add(m.id));
      }
      const read = new Map<string, string>();
      for (const [month, ids] of need) for (const [id, text] of (await this.readMonth(month, ids)).texts) read.set(id, text);
      const out: Message[] = [];
      for (const m of picked) {
        const text = this.texts.get(m.id) ?? read.get(m.id);
        if (text !== undefined) out.push({ ...m, text });
      }
      return out;
    });
  }

  // The messages from `from` with `at` >= sinceMs, and the sum of their bytes (for the limits; the
  // log is the source, so a restart does not reset them).
  async countFrom(from: string, sinceMs: number): Promise<{ n: number; bytes: number }> {
    await this.load();
    let n = 0;
    let bytes = 0;
    for (const m of this.metas.values()) {
      if (m.from !== from || m.at < sinceMs) continue;
      n++;
      bytes += m.bytes;
    }
    return { n, bytes };
  }

  // The `at` of the newest message from → to.
  async lastAt(from: string, to: string): Promise<number | undefined> {
    await this.load();
    let last: number | undefined;
    for (const m of this.metas.values()) if (m.from === from && m.to === to && (last === undefined || m.at > last)) last = m.at;
    return last;
  }

  // Removes each month file whose month has ended and whose newest line is more than 30 days old,
  // and its messages from memory; drops the metadata older than 31 days of the closed messages.
  // Returns how many files it removed.
  async purge(): Promise<number> {
    await this.load();
    return onChain(this.key, async () => {
      await this.ensureDir();
      const now = this.now();
      let removed = 0;
      for (const name of (await readdir(this.dir)).filter((n) => MONTH_FILE.test(n)).sort()) {
        const month = name.slice(0, 7);
        if (monthEnd(month) > now) continue;
        if (now - (await this.readMonth(month, new Set())).newest <= KEEP_MS) continue;
        await unlink(fileOf(this.dir, month));
        removed++;
        for (const [id, m] of this.metas) if (monthOf(m.at) === month) { this.metas.delete(id); this.texts.delete(id); }
      }
      const cut = now - MEMORY_MS;
      for (const [id, m] of this.metas) if (m.at < cut && !OPEN_STATES.has(m.state)) { this.metas.delete(id); this.texts.delete(id); }
      return removed;
    });
  }

  // The first call reads every month file; a failed read is tried again by the next call.
  private load(): Promise<void> {
    this.loading ??= onChain(this.key, () => this.readAll()).catch((e: unknown) => {
      this.loading = null;
      throw e;
    });
    return this.loading;
  }

  private async readAll(): Promise<void> {
    await this.ensureDir();
    const cut = this.now() - MEMORY_MS;
    for (const name of (await readdir(this.dir)).filter((n) => MONTH_FILE.test(n)).sort()) {
      const f = await this.readMonth(name.slice(0, 7), "open");
      for (const m of f.metas.values()) {
        const open = OPEN_STATES.has(m.state);
        if (!open && m.at < cut) continue;
        this.metas.set(m.id, m);
        if (open) this.texts.set(m.id, f.texts.get(m.id) ?? "");
      }
    }
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const st = await lstat(this.dir);
    if (!st.isDirectory()) throw new Error(`${this.dir} is not a folder`);
    if (this.uid !== undefined && st.uid !== this.uid) throw new Error(`${this.dir} belongs to another user`);
    await chmod(this.dir, 0o700);
  }

  // A regular file of the console's account, set to 0600; returns its size.
  private async owned(fh: FileHandle, path: string): Promise<number> {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error(`${path} is not a file`);
    if (this.uid !== undefined && st.uid !== this.uid) throw new Error(`${path} belongs to another user`);
    await fh.chmod(0o600);
    return st.size;
  }

  // A missing file folds to nothing.
  private async readMonth(month: string, keep: KeepTexts): Promise<Fold> {
    const path = fileOf(this.dir, month);
    let fh: FileHandle;
    try {
      fh = await open(path, READ_FLAGS);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { metas: new Map(), texts: new Map(), newest: -Infinity };
      throw e;
    }
    try {
      await this.owned(fh, path);
      return await foldLines(linesOf(fh), month, keep);
    } finally {
      await fh.close();
    }
  }

  // One line at the end of a month file. A torn last line (a crash in a write) gets a line break
  // first, so it stays a line of its own and this one parses. A line that a read would skip (over
  // MAX_LINE) is refused: the store never writes what it cannot read back.
  private async append(month: string, line: object): Promise<void> {
    const json = JSON.stringify(line);
    if (Buffer.byteLength(json, "utf8") > MAX_LINE) throw new Error("messages: a line is too long for the log");
    await this.ensureDir();
    const path = fileOf(this.dir, month);
    const fh = await open(path, APPEND_FLAGS, 0o600);
    try {
      const size = await this.owned(fh, path);
      const last = size > 0 ? (await fh.read(Buffer.alloc(1), 0, 1, size - 1)).buffer[0] : undefined;
      await fh.appendFile(`${last !== undefined && last !== 0x0a ? "\n" : ""}${json}\n`);
    } finally {
      await fh.close();
    }
  }
}
