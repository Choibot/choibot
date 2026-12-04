// @ts-check
// bin/lib/secret-mask.mjs — the mask of secret values: each value in a text becomes `[secret NAME]`.
// Plain node (no TypeScript, no import of a .ts file): the server, the CLI and the runner use it.
//
// The rule of both forms: the mask compares exact text, never a RegExp made from a value. A value
// of less than 8 bytes of UTF-8 (the floor of the store) is never a pattern. The scan goes one time
// from the left and finds each place where a value is, also a place inside or over another value.
// A token stands for a value and for each value that goes over its end (a region). At one position
// the longest value wins; at the same length, the name that sorts first. A region has the token of
// a name one time. A written token is never scanned again.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** @typedef {{ name: string, value: string }} SecretPair */

export const SECRETS_FILE = "secrets.json";
const MIN_BYTES = 8;

/** @param {string} name */
export function maskToken(name) {
  return `[secret ${name}]`;
}

/**
 * The pairs that can be a pattern: longest value first (in bytes), then the name that sorts first.
 * @param {readonly SecretPair[]} pairs
 */
function patternsOf(pairs) {
  return pairs
    .map((p) => ({ name: p.name, value: p.value, bytes: Buffer.from(p.value, "utf8") }))
    .filter((p) => p.bytes.length >= MIN_BYTES)
    .sort((a, b) => b.bytes.length - a.bytes.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * @typedef {{ end: number, open: Set<number> }} Region the first position after the region that is
 * open now (its text is not written), and the patterns that have a token in it
 */

/**
 * One scan from the left, for the two forms. It finds each place where a pattern is and that
 * starts at or before `last`, in the order of the positions; at one position the pattern that comes
 * first goes first (patternsOf sorts them). A match at or after the end of the region starts a new
 * region: the text before it is written, then its token. A match that starts in the region and
 * goes past its end makes the region longer, and writes its token when the region has none of it.
 * A match inside the region writes nothing.
 * @param {(j: number, from: number) => number} find the first position of pattern j at or after `from`, or -1
 * @param {readonly number[]} len the length of each pattern, in the units of `find`
 * @param {number} last
 * @param {Region} region changed in place
 * @param {(from: number, to: number) => void} raw writes the text from `from` to before `to`
 * @param {(j: number) => void} token writes the token of pattern j
 */
function walk(find, len, last, region, raw, token) {
  const next = len.map((_, j) => find(j, 0));
  for (;;) {
    let best = -1;
    for (let j = 0; j < len.length; j++) {
      if (next[j] !== -1 && next[j] <= last && (best === -1 || next[j] < next[best])) best = j;
    }
    if (best === -1) return;
    const pos = next[best];
    const to = pos + len[best];
    next[best] = find(best, pos + 1);
    if (pos >= region.end) {
      raw(region.end, pos);
      region.open.clear();
      region.open.add(best);
      token(best);
      region.end = to;
    } else if (to > region.end) {
      if (!region.open.has(best)) {
        region.open.add(best);
        token(best);
      }
      region.end = to;
    }
  }
}

/**
 * @param {string} text
 * @param {readonly SecretPair[]} pairs
 * @returns {string} the same text when no value is in it
 */
export function maskText(text, pairs) {
  const pats = patternsOf(pairs.filter((p) => text.includes(p.value)));
  if (pats.length === 0) return text;
  /** @type {Region} */
  const region = { end: 0, open: new Set() };
  let out = "";
  walk(
    (j, from) => text.indexOf(pats[j].value, from), pats.map((p) => p.value.length), text.length, region,
    (from, to) => { out += text.slice(from, to); },
    (j) => { out += maskToken(pats[j].name); },
  );
  return out + text.slice(region.end);
}

/**
 * The stream form, on bytes. A match is decided only at a position where the longest value fits
 * in the buffer, so push() keeps back at most (longest value in bytes - 1) bytes; end() scans and
 * gives the rest. A kept byte that a written token stands for is never given: it stays only to
 * find a value that goes over the end of the region.
 * @param {readonly SecretPair[]} pairs
 * @returns {{ push(chunk: Buffer): Buffer, end(): Buffer }}
 */
export function createStreamMask(pairs) {
  const pats = patternsOf(pairs).map((p) => ({ bytes: p.bytes, token: Buffer.from(maskToken(p.name), "utf8") }));
  // With no pattern: a copy of each chunk, so a caller that uses its chunk again changes no output.
  if (pats.length === 0) return { push: (chunk) => Buffer.from(chunk), end: () => Buffer.alloc(0) };
  const longest = pats[0].bytes.length;
  const lens = pats.map((p) => p.bytes.length);
  let kept = Buffer.alloc(0);
  // The region that is open at the start of `kept`: region.end is the count of the first bytes of
  // `kept` that a written token stands for.
  /** @type {Region} */
  const region = { end: 0, open: new Set() };

  /**
   * Decides the matches that start at or before `last`, and gives the output of the bytes before
   * `limit`. After it, region.end counts from `limit`.
   * @param {Buffer} buf
   * @param {number} last
   * @param {number} limit
   * @returns {Buffer}
   */
  function scan(buf, last, limit) {
    /** @type {Buffer[]} */
    const parts = [];
    walk(
      (j, from) => buf.indexOf(pats[j].bytes, from), lens, last, region,
      (from, to) => { parts.push(buf.subarray(from, to)); },
      (j) => { parts.push(pats[j].token); },
    );
    if (region.end < limit) parts.push(buf.subarray(region.end, limit));
    region.end = Math.max(0, region.end - limit);
    return Buffer.concat(parts);
  }

  return {
    push(chunk) {
      const buf = kept.length > 0 ? Buffer.concat([kept, chunk]) : chunk;
      // The longest value fits at each position before `limit`.
      const limit = Math.max(0, buf.length - longest + 1);
      const out = scan(buf, limit - 1, limit);
      kept = Buffer.from(buf.subarray(limit)); // a copy: the caller may use its chunk again
      return out;
    },
    end() {
      const buf = kept;
      kept = Buffer.alloc(0);
      // Each value that is in the rest fits in it: each position is decided.
      const out = scan(buf, buf.length, buf.length);
      region.end = 0;
      region.open.clear();
      return out;
    },
  };
}

/**
 * The read of `<secretsDir>/secrets.json` for the mask. No file (or no folder) is a good read with
 * no pair. A file that is there and cannot be read, does not parse or is not in the shape of the
 * store is NOT a good read: `why` says it with a code or a fixed word, never with text of the file,
 * and `pairs` has only the records that the read could get (often none).
 * @param {string} secretsDir
 * @returns {{ ok: true, pairs: SecretPair[] } | { ok: false, why: string, pairs: SecretPair[] }}
 */
export function readPairs(secretsDir) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(join(secretsDir, SECRETS_FILE), "utf8");
  } catch (e) {
    const code = /** @type {{ code?: unknown } | null} */ (e)?.code;
    if (code === "ENOENT") return { ok: true, pairs: [] };
    return { ok: false, why: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(code) ? code : "read error", pairs: [] };
  }
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, why: "not JSON", pairs: [] }; // the error text can quote the file: never pass it on
  }
  if (!isObject(doc) || doc.v !== 1 || !isObject(doc.secrets)) return { ok: false, why: "not the shape of the store", pairs: [] };
  /** @type {SecretPair[]} */
  const pairs = [];
  let whole = true;
  for (const [name, rec] of Object.entries(doc.secrets)) {
    if (isObject(rec) && typeof rec.value === "string") pairs.push({ name, value: rec.value });
    else whole = false;
  }
  return whole ? { ok: true, pairs } : { ok: false, why: "a record with no value", pairs };
}

/**
 * The pairs that readPairs could get, with no state. For a caller that cannot keep the pairs of an
 * earlier read (a short run): a file that is damaged gives few pairs or none.
 * @param {string} secretsDir
 * @returns {SecretPair[]}
 */
export function readPairsSync(secretsDir) {
  return readPairs(secretsDir).pairs;
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isObject(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
