// server/secrets/mask.ts — the mask of the server. It reads the secrets file at each call, so an
// add, a replace or a delete acts at once. Off until the server configures it.
//
// A file that is there and cannot be read or is damaged (a hand edit) does not turn the mask off:
// the mask then uses the pairs of the last good read of this process (and the records that the
// bad read could still get), and the log gets one line (the reason; never a value) until a read is
// good again. With no good read since the start, the mask has only those records.
import { maskText, readPairs, type SecretPair } from "../../bin/lib/secret-mask.mjs";

let secretsDir: string | null = null;
let lastGood: SecretPair[] = [];
let failing = false;

/** The server sets the folder at start; null = off. */
export function configureMask(dir: string | null): void {
  secretsDir = dir;
  lastGood = [];
  failing = false;
}

function currentPairs(): SecretPair[] {
  if (secretsDir === null) return [];
  const r = readPairs(secretsDir);
  if (r.ok) {
    if (failing) console.warn("[secrets] the file of the secrets is read again");
    failing = false;
    lastGood = r.pairs;
    return r.pairs;
  }
  if (!failing) console.warn(`[secrets] the file of the secrets cannot be used (${r.why}): the mask keeps the values of the last good read`);
  failing = true;
  return r.pairs.length === 0 ? lastGood : [...lastGood, ...r.pairs];
}

/** Off, or no secret: the same text. */
export function maskSecrets(text: string): string {
  const pairs = currentPairs();
  return pairs.length === 0 ? text : maskText(text, pairs);
}

/** Masks each string of a JSON-like value, with one read of the file. A part with no match keeps its reference. */
export function maskDeep<T>(value: T): T {
  const pairs = currentPairs();
  return pairs.length === 0 ? value : (walk(value, pairs) as T);
}

function walk(v: unknown, pairs: SecretPair[]): unknown {
  if (typeof v === "string") return maskText(v, pairs);
  if (Array.isArray(v)) {
    const out = v.map((x) => walk(x, pairs));
    return out.some((x, i) => x !== v[i]) ? out : v;
  }
  if (isPlainObject(v)) {
    const entries = Object.entries(v);
    const out = entries.map(([k, x]) => [k, walk(x, pairs)] as const);
    return out.some(([, x], i) => x !== entries[i][1]) ? Object.fromEntries(out) : v;
  }
  return v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}
