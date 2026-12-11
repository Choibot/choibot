// server/chief/work/kinds.ts — the own kinds of the console: kinds that the user or a lead adds next
// to the built-in ones (types.ts WORK_KINDS). One list for the console, not one per lead. The user
// adds and removes one (api.ts); a lead adds one and puts its id on its own items; a worker does
// not. One JSON file (<chief root>/work-kinds.json, { v: 1, nextId, kinds: OwnKind[] }); each change
// is one read-modify-write on the file's chain (files.ts onChain + atomicWrite), as goals.ts. Ids
// are k1, k2, ... and nextId only goes up: the id of a removed kind is never used again. A missing
// file reads as no own kinds; a torn or wrong one reads as no own kinds (logged) and is kept as
// work-kinds.json.bad (one copy) before a write replaces it.
// A name is the text of a person or of an agent: the page shows it as plain text, and it never goes
// into a lead's start text or work text (those carry the id only).
import { readFile, rename } from "node:fs/promises";
import { oneLine } from "../../text.js";
import { atomicWrite, onChain } from "../files.js";
import { KIND_ERR, KIND_ID_RE, isKind } from "./ops.js";
import { WORK_KINDS, type KindRef, type OwnKind } from "./types.js";

export const KINDS_FILE = "work-kinds.json";
export const KIND_NAME_MAX = 20;
export const KINDS_MAX = 24;
// The slots of the own palette: --k-c1 to --k-c4 (globals.css). After the last, the colours repeat.
export const KIND_COLORS = 4;
export const KIND_ERRS = {
  name: `a kind name is 1 to ${KIND_NAME_MAX} characters`,
  line: "a kind name is one line",
  id: "a kind name cannot be a kind id (k1, k2, ...)",
  taken: "there is a kind with this name",
  full: `there are ${KINDS_MAX} added kinds: remove one first`,
  none: "no kind with this id",
} as const;

type KindsFile = { v: 1; nextId: number; kinds: OwnKind[] };
type Opts = { file: string; onChange?: () => void; now?: () => number; log?: (s: string) => void };
type Step<T> = { out: T; next?: KindsFile };

const ID_TOP = 1_000_000_000;
const idNum = (id: string): number => Number(id.slice(1));
const num = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// A mark that does not show (a soft hyphen, a zero-width space, a direction mark) is dropped, so a
// name cannot hide or turn its letters. The joiner (U+200D) stays: an emoji needs it.
const HIDDEN = /[\u00ad\u061c\u180e\u200b\u200c\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const plain = (raw: string): string => oneLine(raw.replace(HIDDEN, ""));

// One line, 1 to KIND_NAME_MAX characters with one that shows, not an id; else the refusal.
export function kindName(raw: string): string | { error: string } {
  if (/[\r\n\u0085\u2028\u2029]/.test(raw)) return { error: KIND_ERRS.line };
  const t = plain(raw);
  if (t.length < 1 || t.length > KIND_NAME_MAX || !/[^\s\u200d]/.test(t)) return { error: KIND_ERRS.name };
  if (KIND_ID_RE.test(t.toLowerCase())) return { error: KIND_ERRS.id };
  return t;
}

function goodKind(v: unknown): v is OwnKind {
  const k = v as Partial<OwnKind> | null;
  return !!k && typeof k === "object" && typeof k.id === "string" && KIND_ID_RE.test(k.id)
    && typeof k.name === "string" && kindName(k.name) === k.name && num(k.madeAt)
    && typeof k.color === "number" && Number.isInteger(k.color) && k.color >= 1 && k.color <= KIND_COLORS;
}

function nextIdOf(v: unknown, kinds: OwnKind[]): number {
  const stored = typeof v === "number" && Number.isInteger(v) && v >= 1 && v < ID_TOP ? v : 1;
  return kinds.reduce((m, k) => Math.max(m, idNum(k.id) + 1), stored);
}

// A torn file: work items can still carry its ids, so the next id starts above each id in its text.
function floorOf(text: string): number {
  let n = 1;
  for (const m of text.matchAll(/"k([1-9][0-9]{0,8})"/g)) n = Math.max(n, Number(m[1]) + 1);
  const next = /"nextId"\s*:\s*([1-9][0-9]{0,8})\b/.exec(text);
  return next ? Math.max(n, Number(next[1])) : n;
}

// The slot that the fewest own kinds use; the lowest of those.
function colorOf(kinds: OwnKind[]): number {
  let best = 1;
  const use = (c: number): number => kinds.filter((k) => k.color === c).length;
  for (let c = 2; c <= KIND_COLORS; c++) if (use(c) < use(best)) best = c;
  return best;
}

// The kind that a lead or the page names: a built-in kind, an own kind id, or an own kind name (the
// case does not count). null: no such kind.
export function resolveKind(raw: string, own: OwnKind[]): KindRef | null {
  const t = plain(raw);
  const low = t.toLowerCase();
  if (isKind(low)) return low;
  const hit = own.find((k) => k.id === low) ?? own.find((k) => same(k.name, t));
  return hit ? (hit.id as KindRef) : null;
}

// The refusal of a kind that is not there. It names no added kind: `work kinds` lists them.
export const kindRefusal = (cli: string): string => `${KIND_ERR}, or an added kind (\`${cli} work kinds\` lists them)`;

export class KindStore {
  private readonly now: () => number;
  private warned = false;
  constructor(private readonly o: Opts) {
    this.now = o.now ?? Date.now;
  }

  private log(s: string): void {
    (this.o.log ?? console.error)(s);
  }

  // `bad.is` is set when the file is there but does not read. Any other read error throws: a write
  // must not replace good kinds.
  private async read(bad?: { is: boolean }): Promise<KindsFile> {
    let text: string;
    try {
      text = await readFile(this.o.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { v: 1, nextId: 1, kinds: [] };
      throw err;
    }
    try {
      const f = JSON.parse(text) as { nextId?: unknown; kinds?: unknown } | null;
      if (f && typeof f === "object" && Array.isArray(f.kinds)) {
        const kinds: OwnKind[] = [];
        for (const k of f.kinds) if (goodKind(k) && !kinds.some((x) => x.id === k.id || same(x.name, k.name))) kinds.push(k);
        this.warned = false;
        return { v: 1, nextId: nextIdOf(f.nextId, kinds), kinds };
      }
    } catch { /* torn: falls through */ }
    if (!this.warned) this.log(`[work] the kinds file ${KINDS_FILE} did not read: it reads as no added kinds`);
    this.warned = true;
    if (bad) bad.is = true;
    return { v: 1, nextId: floorOf(text), kinds: [] };
  }

  // In the order they were made.
  async list(): Promise<OwnKind[]> {
    return (await this.read()).kinds;
  }

  private async write<T>(fn: (cur: KindsFile) => Step<T>): Promise<T> {
    const step = await onChain(this.o.file, async () => {
      const bad = { is: false };
      const s = fn(await this.read(bad));
      if (!s.next) return s;
      if (bad.is) {
        try {
          await rename(this.o.file, `${this.o.file}.bad`);
          this.log(`[work] the old kinds file did not read: it is kept as ${KINDS_FILE}.bad`);
        } catch { /* the write goes on */ }
      }
      await atomicWrite(this.o.file, JSON.stringify(s.next, null, 2));
      return s;
    });
    if (step.next) this.o.onChange?.();
    return step.out;
  }

  add(raw: string): Promise<OwnKind | { error: string }> {
    const name = kindName(raw);
    if (typeof name !== "string") return Promise.resolve(name);
    if ((WORK_KINDS as readonly string[]).includes(name.toLowerCase())) return Promise.resolve({ error: KIND_ERRS.taken });
    return this.write<OwnKind | { error: string }>((cur) => {
      if (cur.kinds.some((k) => same(k.name, name))) return { out: { error: KIND_ERRS.taken } };
      if (cur.kinds.length >= KINDS_MAX) return { out: { error: KIND_ERRS.full } };
      const kind: OwnKind = { id: `k${cur.nextId}`, name, color: colorOf(cur.kinds), madeAt: this.now() };
      return { out: kind, next: { v: 1, nextId: cur.nextId + 1, kinds: [...cur.kinds, kind] } };
    });
  }

  // The caller clears the kind on the work items first (api.ts).
  remove(id: string): Promise<boolean> {
    return this.write((cur) => {
      if (!cur.kinds.some((k) => k.id === id)) return { out: false };
      return { out: true, next: { ...cur, kinds: cur.kinds.filter((k) => k.id !== id) } };
    });
  }
}
