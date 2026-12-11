// server/tokens/reader.ts — reads the token numbers of one session record file (the Usage page).
//
// It reads from a saved byte position to the end, whole lines only, and keeps NUMBERS only: per
// answer of the model its usage fields (and the part of its cache write with the long lifetime),
// its model name (a strict pattern, else "other"), its UTC day, whether it is a sub-agent's, and
// whether its prompt is over the size where its model has a higher price; per prompt its day. It
// never returns, logs or keeps a text of a record (a prompt, an answer, a tool input, a path).
//
// One answer is written on several lines with the same message.id: it counts once, with the
// largest value of each field (the cursor keeps the last ids of the file and adds only the
// increase). Most bytes of a record are tool results: a line is parsed only when a cheap scan of
// its bytes finds the structure of an answer ("usage":{) or of a prompt (a user line with no
// "tool_use_id":"). In JSON text a quote inside a string is escaped, so these byte runs come only
// from the structure of the line, never from a text inside it.
import { performance } from "node:perf_hooks";
import { tierAbove } from "./prices.js";

// [new input, cache write, cache read, output, answers, prompts, long cache write]. The long cache
// write is the part of the cache write with the long lifetime (Claude: 1 hour; it has a higher
// price than the 5 minutes write).
export type Part = [number, number, number, number, number, number, number];
// day (YYYY-MM-DD, UTC) → "m|<model>" (main) | "s|<model>" (sub-agent) | "p" (prompts) → numbers.
// A model key ends in HIGH when the prompt of the answer was over its model's tier (prices.ts).
export type FileDays = Record<string, Record<string, Part>>;
export const HIGH = "|hi";
// [message id, input, cache write, cache read, output, long cache write]: the largest values
// seen of an answer.
export type OpenId = [string, number, number, number, number, number];
type Usage = [number, number, number, number, number];
export type Cursor = { pos: number; open: OpenId[]; model?: string };
export type ReadOpts = { sub: boolean; codex: boolean; piece?: number; longMax?: number };

export const OPEN_MAX = 32;
// One read; the same as the helper's most bytes of one call (sessionread.ts READ_THREAD_MAX).
export const PIECE = 4 << 20;
// A longer line is skipped whole: an answer line is far smaller (its output has a limit), so a
// line this long is a tool result.
export const LONG_LINE_MAX = 8 << 20;
// The main loop gets a turn after this much work.
const SLICE_MS = 8;
export const MODEL_RE = /^[a-z0-9][a-z0-9.:_-]{0,63}$/i;
const ID_MAX = 200;
const DAY_RE = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

const USAGE = Buffer.from('"usage":{');
const USER = Buffer.from('"type":"user"');
const TOOL = Buffer.from('"tool_use_id":"');

export const newCursor = (): Cursor => ({ pos: 0, open: [] });
const yieldNow = () => new Promise<void>((r) => setImmediate(r));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

export function utcDay(ts: unknown): string | null {
  if (typeof ts !== "string" || ts.length > 40) return null;
  const m = DAY_RE.exec(ts);
  if (m) return m[1];
  const n = Date.parse(ts);
  return Number.isFinite(n) ? new Date(n).toISOString().slice(0, 10) : null;
}

export const modelKey = (m: unknown): string => (typeof m === "string" && MODEL_RE.test(m) ? m.toLowerCase() : "other");

// The one place that maps the usage of a Codex turn (the runner's result, kept by codexthread.ts
// as a numbers line) to [new input, cache write, cache read, output, long cache write]. The
// cached and the written tokens are parts of input_tokens; the runner gives no lifetime of a
// write (so all of it is of the short one). A field that a later runner adds is mapped here.
export function codexTurnTokens(usage: unknown): Usage | null {
  if (!isObj(usage)) return null;
  const { input_tokens: i, cached_input_tokens: c, cache_write_input_tokens: w, output_tokens: o } = usage;
  if (typeof i !== "number" || [c, w, o].some((x) => x !== undefined && typeof x !== "number")) return null;
  const cached = num(c);
  const written = Math.min(num(w), Math.max(0, num(i) - cached));
  return [Math.max(0, num(i) - cached - written), written, cached, num(o), 0];
}

// The usage of one answer of a Claude record. cache_creation splits the write by its lifetime;
// with no split, all of it is of the 5 minutes write (the default).
function answerTokens(u: Record<string, unknown>): Usage {
  const cw = num(u.cache_creation_input_tokens);
  const cc = u.cache_creation;
  const long = isObj(cc) ? Math.min(cw, num(cc.ephemeral_1h_input_tokens)) : 0;
  return [num(u.input_tokens), cw, num(u.cache_read_input_tokens), num(u.output_tokens), long];
}

function add(days: FileDays, day: string, key: string, v: Usage, answers: number, prompts: number): void {
  const d = (days[day] ??= {});
  const p = (d[key] ??= [0, 0, 0, 0, 0, 0, 0]);
  p[0] += v[0]; p[1] += v[1]; p[2] += v[2]; p[3] += v[3]; p[4] += answers; p[5] += prompts; p[6] += v[4];
}

function isPrompt(o: Record<string, unknown>): boolean {
  if (o.isMeta === true || o.isCompactSummary === true || o.isSidechain === true) return false;
  const m = o.message;
  if (!isObj(m)) return false;
  const c = m.content;
  if (typeof c === "string") return c.length > 0;
  if (!Array.isArray(c)) return false;
  let text = false;
  for (const b of c) {
    if (!isObj(b)) continue;
    if (b.type === "tool_result") return false;
    if (b.type === "text") text = true;
  }
  return text;
}

// One parsed line → the numbers it adds.
function takeLine(o: Record<string, unknown>, cur: Cursor, days: FileDays, opts: ReadOpts): void {
  if (o.type === "assistant") {
    const m = o.message;
    if (!isObj(m)) return;
    if (opts.codex && "model" in m && m.model !== "<synthetic>") {
      if (typeof m.model === "string" && MODEL_RE.test(m.model)) cur.model = m.model.toLowerCase();
      else delete cur.model;
    }
    const u = m.usage;
    if (!isObj(u) || m.model === "<synthetic>") return;
    const v = answerTokens(u);
    if (v[0] + v[1] + v[2] + v[3] === 0) return;
    const day = utcDay(o.timestamp);
    if (!day) return;
    const model = modelKey(m.model);
    const above = tierAbove(model);
    const key = `${opts.sub || o.isSidechain === true ? "s" : "m"}|${model}${above !== null && v[0] + v[1] + v[2] > above ? HIGH : ""}`;
    const id = typeof m.id === "string" && m.id && m.id.length <= ID_MAX ? m.id : null;
    if (id === null) { add(days, day, key, v, 1, 0); return; }
    const seen = cur.open.find((e) => e[0] === id);
    if (!seen) {
      cur.open.push([id, ...v]);
      if (cur.open.length > OPEN_MAX) cur.open.shift();
      add(days, day, key, v, 1, 0);
      return;
    }
    const inc: Usage = [0, 0, 0, 0, 0];
    for (let k = 0; k < 5; k++) {
      const old = seen[k + 1] as number;
      if (v[k] > old) { inc[k] = v[k] - old; seen[k + 1] = v[k]; }
    }
    if (inc[0] + inc[1] + inc[2] + inc[3] > 0) add(days, day, key, inc, 0, 0);
    return;
  }
  if (o.type === "user") {
    if (opts.sub || !isPrompt(o)) return;
    const day = utcDay(o.timestamp);
    if (day) add(days, day, "p", [0, 0, 0, 0, 0], 0, 1);
    return;
  }
  if (opts.codex && o.type === "system" && o.subtype === "turn_usage") {
    const v = codexTurnTokens(o.usage);
    const day = utcDay(o.timestamp);
    if (v && day && v[0] + v[1] + v[2] + v[3] > 0) add(days, day, `m|${cur.model ?? "codex"}`, v, 1, 0);
  }
}

// The whole lines of `buf` from its start: the bytes used (up to the last newline taken), and
// whether it stopped early for the main loop (`more`).
export function feedLines(buf: Buffer, cur: Cursor, days: FileDays, opts: ReadOpts, deadline = Infinity): { used: number; more: boolean } {
  let s = 0;
  let nextUsage = -1, nextUser = -1, nextTool = -1;
  const after = (pat: Buffer, at: number, from: number) => (at >= from ? at : (() => { const i = buf.indexOf(pat, from); return i < 0 ? Infinity : i; })());
  let n = 0;
  while (s < buf.length) {
    const nl = buf.indexOf(10, s);
    if (nl < 0) break;
    let parse = opts.codex;
    if (!parse) {
      nextUsage = after(USAGE, nextUsage, s);
      if (nextUsage < nl) parse = true;
      else {
        nextUser = after(USER, nextUser, s);
        if (nextUser < nl) {
          nextTool = after(TOOL, nextTool, s);
          parse = !(nextTool < nl);
        }
      }
    }
    if (parse && nl > s) {
      let o: unknown;
      try { o = JSON.parse(buf.toString("utf8", s, nl)); } catch { o = null; }
      if (isObj(o)) takeLine(o, cur, days, opts);
    }
    s = nl + 1;
    if ((parse || (++n & 63) === 0) && performance.now() > deadline) return { used: s, more: s < buf.length };
  }
  return { used: s, more: false };
}

// A source of bytes: `readInto` fills `dst` from `off` with bytes [pos, pos + len) and gives the
// count (fewer at the end of the file); else `read` gives a new buffer.
export type Source = {
  read(pos: number, len: number): Promise<Buffer>;
  readInto?(dst: Buffer, off: number, pos: number, len: number): Promise<number>;
};

// One work buffer for the pass (a piece plus the longest line kept), so that a read of many
// gigabytes makes no garbage of buffers. A second reader at the same time gets its own.
let shared: Buffer | null = null;
let sharedBusy = false;
function takeWork(len: number): { buf: Buffer; free(): void } {
  if (!sharedBusy && len === PIECE + LONG_LINE_MAX) {
    shared ??= Buffer.allocUnsafe(len);
    sharedBusy = true;
    return { buf: shared, free: () => { sharedBusy = false; } };
  }
  return { buf: Buffer.allocUnsafe(len), free: () => {} };
}

// Reads [cur.pos, size) of a file in pieces and moves cur.pos past the whole lines read. A line
// that is not written to its end stays for the next read; a line longer than `longMax` is
// skipped whole.
export async function readFrom(t: Source, size: number, cur: Cursor, days: FileDays, opts: ReadOpts): Promise<void> {
  const piece = opts.piece ?? PIECE;
  const longMax = opts.longMax ?? LONG_LINE_MAX;
  const w = takeWork(piece + longMax);
  try {
    const work = w.buf;
    let at = cur.pos;
    let have = 0; // the start of a line not ended yet, at work[0, have)
    let skipping = false;
    while (at < size) {
      const len = Math.min(piece, size - at);
      let got: number;
      if (t.readInto) got = await t.readInto(work, have, at, len);
      else { const b = await t.read(at, len); got = b.copy(work, have, 0, Math.min(b.length, len)); }
      if (got <= 0) break;
      const base = at;
      at += got;
      let from = 0;
      if (skipping) {
        const nl = work.subarray(0, got).indexOf(10);
        if (nl < 0) { await yieldNow(); continue; }
        skipping = false;
        cur.pos = base + nl + 1;
        from = nl + 1;
      }
      let buf = work.subarray(from, have + got);
      for (;;) {
        const r = feedLines(buf, cur, days, opts, performance.now() + SLICE_MS);
        cur.pos += r.used;
        buf = buf.subarray(r.used);
        if (!r.more) break;
        await yieldNow();
      }
      if (buf.length > longMax) { skipping = true; have = 0; }
      else { have = buf.length; if (have) work.copyWithin(0, buf.byteOffset - work.byteOffset, buf.byteOffset - work.byteOffset + have); }
      await yieldNow();
    }
  } finally { w.free(); }
}
