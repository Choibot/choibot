// server/secrets/store.ts — the store of the secrets: `<dir>/secrets.json` (the values) and
// `<dir>/audit.jsonl` (who did what, never a value). The folder is 0700, the files 0600. Each
// write goes through server/chief/files.ts on one chain for the two files.
//
// A secrets.json that is there and cannot be read or is not in the shape below (a hand edit) is
// never written over: the list and each write are refused with `damaged`.
import { chmod, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { SECRETS_FILE, maskText, type SecretPair } from "../../bin/lib/secret-mask.mjs";
import { atomicWrite, onChain, readJsonl, readText } from "../chief/files.js";
import { cleanText } from "../svc/rules.mjs";
import { SECRET_ERR, SECRET_LIMITS, SECRET_NAME_RE, nameProblem, noteHasValue, noteProblem, valueProblem, type SecretErrCode } from "./rules.js";

export const secretsDirOf = (chiefDataDir: string): string => join(chiefDataDir, "secrets");

export type SecretInfo = { name: string; note: string; createdAt: number; changedAt: number; changedBy: string; usedAt: number | null; usedBy: string | null };
export type AuditAct = "add" | "replace" | "note" | "delete" | "use" | "refused";
export type AuditLine = { at: number; act: AuditAct; name: string; by: string };

type SecretRecord = Omit<SecretInfo, "name"> & { value: string };
type SecretsDoc = { v: 1; secrets: Record<string, SecretRecord> };

const AUDIT_FILE = "audit.jsonl";
const TEXT_MAX = 200; // `by`
const NOT_A_NAME = "(not a name)";
// The acts that come from a run, not from a change: one line per (act, name, by) in useAuditGapMs.
const GAP_ACTS: ReadonlySet<AuditAct> = new Set(["use", "refused"]);

const STATUS: Record<SecretErrCode, 400 | 404 | 409 | 500> = {
  nameInUse: 409, namePattern: 400, nameReserved: 400, value: 400, valueSpace: 400, note: 400, noteHasValue: 400, full: 400, unknown: 404, damaged: 500,
};

/** The message is the fixed text of the code: never a value, never file text. */
export class SecretStoreError extends Error {
  readonly code: SecretErrCode;
  readonly status: 400 | 404 | 409 | 500;
  constructor(code: SecretErrCode) {
    super(SECRET_ERR[code]);
    this.name = "SecretStoreError";
    this.code = code;
    this.status = STATUS[code];
  }
}

const pairsOf = (doc: SecretsDoc): SecretPair[] => Object.entries(doc.secrets).map(([name, r]) => ({ name, value: r.value }));

/**
 * A caller's text (`by`) for a record and an audit line: one line of at most TEXT_MAX characters,
 * each stored value masked. The mask goes before the clean-up and after it (for a value that a
 * control character cut in two).
 */
const callerText = (input: unknown, pairs: readonly SecretPair[]): string => {
  const s = String(input ?? ""); // a caller may send a value of any type
  return [...maskText(cleanText(maskText(s, pairs)), pairs)].slice(0, TEXT_MAX).join("");
};

/**
 * The audit name of a caller's text that is not a stored name: a text out of the name pattern is
 * never written (it can be a value), and a stored value in a text of the pattern is masked.
 */
const callerName = (s: unknown, pairs: readonly SecretPair[]): string =>
  typeof s === "string" && SECRET_NAME_RE.test(s) ? maskText(s, pairs) : NOT_A_NAME;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isRecord(v: unknown): v is SecretRecord {
  return isObject(v) && typeof v.value === "string" && typeof v.note === "string"
    && typeof v.createdAt === "number" && typeof v.changedAt === "number" && typeof v.changedBy === "string"
    && (v.usedAt === null || typeof v.usedAt === "number") && (v.usedBy === null || typeof v.usedBy === "string");
}

/** The doc, or null when the text is not in the shape of the store. */
function parseDoc(text: string): SecretsDoc | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null; // the error text can quote the file: never pass it on
  }
  if (!isObject(doc) || doc.v !== 1 || !isObject(doc.secrets)) return null;
  return Object.values(doc.secrets).every(isRecord) ? (doc as SecretsDoc) : null;
}

const infoOf = (name: string, r: SecretRecord): SecretInfo => ({
  name, note: r.note, createdAt: r.createdAt, changedAt: r.changedAt, changedBy: r.changedBy, usedAt: r.usedAt, usedBy: r.usedBy,
});

function parseAuditLine(line: string): AuditLine | null {
  try {
    const l: unknown = JSON.parse(line);
    return isObject(l) && typeof l.at === "number" ? (l as AuditLine) : null;
  } catch {
    return null;
  }
}

/** True when the same act, name and by has a line less than useAuditGapMs before `l`. */
function inGap(old: readonly string[], l: AuditLine): boolean {
  for (let i = old.length - 1; i >= 0; i--) {
    const o = parseAuditLine(old[i]);
    if (!o) continue;
    if (l.at - o.at >= SECRET_LIMITS.useAuditGapMs) return false;
    if (o.act === l.act && o.name === l.name && o.by === l.by) return true;
  }
  return false;
}

export class SecretStore {
  readonly dir: string;
  private readonly file: string;
  private readonly auditFile: string;
  private readonly now: () => number;

  constructor(dir: string, d: { now?: () => number } = {}) {
    this.dir = dir;
    this.file = join(dir, SECRETS_FILE);
    this.auditFile = join(dir, AUDIT_FILE);
    this.now = d.now ?? Date.now;
  }

  /** Sorted by name; no value. A damaged file is refused (`damaged`), never shown as no secrets. */
  async list(): Promise<SecretInfo[]> {
    const doc = await this.loadForWrite();
    return Object.keys(doc.secrets).sort().map((name) => infoOf(name, doc.secrets[name]));
  }

  async add(i: { name: string; value: string; note?: string; by: string }): Promise<SecretInfo> {
    const problem = nameProblem(i.name) ?? valueProblem(i.value) ?? (i.note === undefined ? null : noteProblem(i.note));
    if (problem) throw new SecretStoreError(problem);
    if (i.note !== undefined && noteHasValue(i.note, i.value)) throw new SecretStoreError("noteHasValue");
    return this.chain(async () => {
      const doc = await this.loadForWrite();
      const by = callerText(i.by, [...pairsOf(doc), { name: i.name, value: i.value }]);
      if (Object.hasOwn(doc.secrets, i.name)) throw new SecretStoreError("nameInUse");
      if (Object.keys(doc.secrets).length >= SECRET_LIMITS.max) throw new SecretStoreError("full");
      const at = this.now();
      const rec: SecretRecord = { value: i.value, note: i.note ?? "", createdAt: at, changedAt: at, changedBy: by, usedAt: null, usedBy: null };
      doc.secrets[i.name] = rec;
      await this.persist(doc, [{ at, act: "add", name: i.name, by }]);
      return infoOf(i.name, rec);
    });
  }

  /** A new value (audit "replace"), a new note (audit "note"), or both ("replace"). */
  async replace(name: string, i: { value?: string; note?: string; by: string }): Promise<SecretInfo> {
    if (i.value === undefined && i.note === undefined) throw new SecretStoreError("value");
    const problem = (i.value === undefined ? null : valueProblem(i.value)) ?? (i.note === undefined ? null : noteProblem(i.note));
    if (problem) throw new SecretStoreError(problem);
    return this.chain(async () => {
      const doc = await this.loadForWrite();
      if (!Object.hasOwn(doc.secrets, name)) throw new SecretStoreError("unknown");
      const by = callerText(i.by, i.value === undefined ? pairsOf(doc) : [...pairsOf(doc), { name, value: i.value }]);
      const rec = doc.secrets[name];
      // The note that stays or comes, against the value that stays or comes.
      if (noteHasValue(i.note ?? rec.note, i.value ?? rec.value)) throw new SecretStoreError("noteHasValue");
      const at = this.now();
      if (i.value !== undefined) rec.value = i.value;
      if (i.note !== undefined) rec.note = i.note;
      rec.changedAt = at;
      rec.changedBy = by;
      await this.persist(doc, [{ at, act: i.value === undefined ? "note" : "replace", name, by }]);
      return infoOf(name, rec);
    });
  }

  async remove(name: string, by: string): Promise<void> {
    await this.chain(async () => {
      const doc = await this.loadForWrite();
      if (!Object.hasOwn(doc.secrets, name)) throw new SecretStoreError("unknown");
      const who = callerText(by, pairsOf(doc));
      delete doc.secrets[name];
      await this.persist(doc, [{ at: this.now(), act: "delete", name, by: who }]);
    });
  }

  /**
   * All or nothing: each name must be a secret (and a name the rules take today). Else no value,
   * the missing names, and one "refused" line per missing name. A missing name is given as its
   * audit name (see callerName), one time each. No name: no read, no write, no audit line.
   */
  async use(names: readonly string[], by: string): Promise<{ ok: true; values: Record<string, string> } | { ok: false; missing: string[] }> {
    const want = [...new Set(names)];
    if (want.length === 0) return { ok: true, values: {} };
    return this.chain(async () => {
      const doc = await this.loadForWrite();
      const pairs = pairsOf(doc);
      const who = callerText(by, pairs);
      const at = this.now();
      const refused = want.filter((n) => nameProblem(n) !== null || !Object.hasOwn(doc.secrets, n));
      if (refused.length > 0) {
        const missing = [...new Set(refused.map((n) => callerName(n, pairs)))];
        await this.persist(null, missing.map((name) => ({ at, act: "refused" as const, name, by: who })));
        return { ok: false as const, missing };
      }
      for (const n of want) {
        doc.secrets[n].usedAt = at;
        doc.secrets[n].usedBy = who;
      }
      await this.persist(doc, want.map((n) => ({ at, act: "use" as const, name: n, by: who })));
      return { ok: true as const, values: Object.fromEntries(want.map((n) => [n, doc.secrets[n].value])) };
    });
  }

  async auditLines(): Promise<AuditLine[]> {
    return readJsonl<AuditLine>(this.auditFile);
  }

  private chain<T>(fn: () => Promise<T>): Promise<T> {
    return onChain(this.file, fn);
  }

  /**
   * The doc; an empty doc when there is no file; null when the file is damaged or cannot be read
   * (the mask's log line says why: bin/lib/secret-mask.mjs readPairs).
   */
  private async load(): Promise<SecretsDoc | null> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? { v: 1, secrets: {} } : null;
    }
    return parseDoc(text);
  }

  /** The doc for a read or a write; `damaged` for a file that load() does not take. */
  private async loadForWrite(): Promise<SecretsDoc> {
    const doc = await this.load();
    if (!doc) throw new SecretStoreError("damaged");
    return doc;
  }

  /** Writes secrets.json (when doc is given), then the audit lines. Call it on the chain. */
  private async persist(doc: SecretsDoc | null, lines: readonly AuditLine[]): Promise<void> {
    await this.ensureDir();
    await this.dropTemps(); // a temp file of a stopped write holds values
    try {
      if (doc) await atomicWrite(this.file, `${JSON.stringify(doc, null, 2)}\n`);
      const audit = await this.auditText(lines);
      if (audit !== null) await atomicWrite(this.auditFile, audit);
    } catch (err) {
      await this.dropTemps().catch(() => undefined); // keep the first error
      throw err;
    }
  }

  /** The new text of audit.jsonl (the last auditKeep lines), or null when no line is new. */
  private async auditText(lines: readonly AuditLine[]): Promise<string | null> {
    const old = (await readText(this.auditFile)).split("\n").filter((l) => l.length > 0);
    const fresh = lines.filter((l) => !GAP_ACTS.has(l.act) || !inGap(old, l));
    if (fresh.length === 0) return null;
    const all = [...old, ...fresh.map((l) => JSON.stringify({ at: l.at, act: l.act, name: l.name, by: l.by }))];
    return `${all.slice(-SECRET_LIMITS.auditKeep).join("\n")}\n`;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (((await stat(this.dir)).mode & 0o777) !== 0o700) await chmod(this.dir, 0o700);
  }

  /** Removes the temp files of the atomic writes of the two files. */
  private async dropTemps(): Promise<void> {
    const temps = (await readdir(this.dir)).filter((f) => f.startsWith(`${SECRETS_FILE}.tmp-`) || f.startsWith(`${AUDIT_FILE}.tmp-`));
    await Promise.all(temps.map((f) => unlink(join(this.dir, f)).catch(() => undefined)));
  }
}
