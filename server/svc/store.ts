// server/svc/store.ts — the services folder: the proposals of the agents, the approved copies and
// the records of the console.
//
//   <root>/                      02750, the group of the services
//     <name>/                    an approved service: files/ + service.json + service.run
//     .proposals/<id>/           02700: files/ (the copy) + proposal.json (0600)
//     .records/<name>.json       0600 in a 0700 folder: the console's state of a service
//     .home/                     0555 and empty: the HOME of the programs
//
// Only the console writes here. A copy comes in through unpackStream (pack.ts), so every folder
// is 02750 and every file 0440 with the group of the root; install gives argv[0] 0550. Each JSON
// file and service.run is written to a temp file and renamed.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync, closeSync, constants as C, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Readable } from "node:stream";
import { CopyRefusal, DIR_MODE, FILE_MODE, own, unpackStream } from "./pack.js";
import {
  ABOUT_MAX_BYTES, checkArgv, checkMemory, checkName, checkSettings, cleanText, MAX_OPEN_PROPOSALS, MAX_SERVICES,
  MEMORY_DEFAULT_MB, progFile, runFile,
} from "./rules.mjs";

export type SvcRecord = {
  v: 1;
  name: string;
  argv: string[];
  settings: Record<string, string>;
  memoryMb: number;
  about: string;
  sha256: string;
  approvedAt: string;
  desired: "running" | "stopped" | "failed";
  pressAt: string;
  failed?: { at: string; reason: "start-limit" | "oom" | "exit" | "signal" | "down"; code?: number; ticketId?: string };
  leftover?: boolean;
  removing?: boolean;
  /** Installed, but no press made it run yet. So "stopped" is not a Stop of the person. */
  notStarted?: boolean;
  /**
   * An update changed the files, and not all steps of its press gave a good answer yet: the program
   * that runs can be the old one. It is on the disk before the first step of the unit.
   */
  unfinished?: boolean;
};

export type Proposal = {
  id: string;
  name: string;
  update: boolean;
  agentId: string;
  about: string;
  argv: string[];
  settings: Record<string, string>;
  memoryMb: number;
  files: { path: string; size: number }[];
  bytes: number;
  keyFiles: string[];
  sha256: string;
  ticketId?: string;
  at: string;
};

/** What an agent asks for. sliceMb is the console's value (the memory of the slice), never the agent's. */
export type ProposalInput = {
  name: string;
  update: boolean;
  agentId: string;
  about: string;
  argv: string[];
  settings: Record<string, string>;
  memoryMb?: number;
  sliceMb: number;
};

/**
 * A refusal with the HTTP status for the route: 400 bad input, 404 unknown, 409 a conflict or a
 * cap, 500 the console's own failure (the message has no path; the cause has the detail).
 */
export class SvcError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "SvcError";
  }
}

export const PROPOSAL_ID_RE = /^[0-9]{13}-[0-9a-f]{12}$/;
const OLD_RE = /^\.old-(.+)-[0-9a-f]{12}$/;
const KEY_SCAN_MAX = 64 * 1024;

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const hex = (): string => randomBytes(6).toString("hex");

/**
 * The sha256 of a proposal: what the owner approves. "svcsha 1\n", the JSON of the five fields
 * (settings with sorted keys), then "<path>\0<size>\0<sha256>\n" per file, sorted by path.
 */
export function contentSha(
  p: { name: string; argv: string[]; settings: Record<string, string>; memoryMb: number; about: string },
  files: { path: string; size: number; sha256: string }[],
): string {
  const settings = Object.fromEntries(Object.keys(p.settings).sort().map((k) => [k, p.settings[k]]));
  const h = createHash("sha256");
  h.update("svcsha 1\n");
  h.update(JSON.stringify({ name: p.name, argv: p.argv, settings, memoryMb: p.memoryMb, about: p.about }));
  for (const f of [...files].sort(byPath)) h.update(`${f.path}\0${f.size}\0${f.sha256}\n`);
  return h.digest("hex");
}

const KEY_NAMES = [
  /^\.env/i,
  /^(?:id_rsa|id_ed25519|id_ecdsa)$/i,
  /\.(?:pem|key|p12|pfx|keystore)$/i,
  /(?:wallet|keypair|secret|credential|token).*\.json$/i,
];
const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

/** A JSON array of exactly 64 whole numbers from 0 to 255: the shape of a saved key pair. */
function keyArray(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("[")) return false;
  try {
    const a: unknown = JSON.parse(t);
    return Array.isArray(a) && a.length === 64 && a.every((x) => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= 255);
  } catch {
    return false;
  }
}

/**
 * The files that look like keys, in the order given: by name, or by content for a file of at most
 * 64 KB (a PEM private key, or a key pair as a JSON array of 64 bytes). read gives the bytes of a path.
 */
export function keyLooking(files: { path: string; size: number }[], read: (path: string) => Buffer): string[] {
  const out: string[] = [];
  for (const f of files) {
    const name = basename(f.path);
    if (KEY_NAMES.some((re) => re.test(name))) {
      out.push(f.path);
      continue;
    }
    if (f.size > KEY_SCAN_MAX) continue;
    const text = read(f.path).toString("latin1");
    if (PEM_RE.test(text) || keyArray(text)) out.push(f.path);
  }
  return out;
}

/** Writes a file new under a temp name, then renames it over file. gid null = the console's group. */
function writeAtomic(file: string, data: string | Buffer, mode: number, gid: number | null): void {
  const tmp = `${file}.${hex()}.tmp`;
  const fd = openSync(tmp, C.O_WRONLY | C.O_CREAT | C.O_EXCL | C.O_NOFOLLOW, mode);
  try {
    if (gid !== null) own(fd, gid, mode);
    else fchmodSync(fd, mode);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  renameSync(tmp, file);
}

/** A folder that is there or made, with this mode. */
function ensureDir(path: string, mode: number): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`services: not a folder: ${path}`);
  chmodSync(path, mode);
}

/** The about of a proposal: one line of plain text for the owner's card. */
function checkAbout(about: unknown): string | null {
  if (typeof about !== "string") return "about: text";
  if (cleanText(about) !== about) return "about: one line, with no control or hidden character";
  if (Buffer.byteLength(about) > ABOUT_MAX_BYTES) return `about: at most ${ABOUT_MAX_BYTES} bytes`;
  return null;
}

// A file set that has every path: checkArgv with it checks the shape of argv before the copy is read.
const ANY_FILE = { has: () => true } as unknown as ReadonlySet<string>;

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || e instanceof SyntaxError) return null;
    throw e;
  }
}

export class SvcStore {
  constructor(readonly root: string, private readonly log: (s: string) => void = (s) => console.warn(s)) {}

  /** The adds that read a copy now (id -> name): checkOpen counts them with the open proposals. */
  private adding = new Map<string, string>();

  private at(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  /** The group of the services: the group of the root. */
  private gid(): number {
    return statSync(this.root).gid;
  }

  /** Makes the layout, and cleans what an install or an add left when the console stopped. Run it at start. */
  ensureLayout(): void {
    let st;
    try {
      st = lstatSync(this.root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      mkdirSync(this.root, { mode: 0o700 });
      chmodSync(this.root, DIR_MODE);
      st = lstatSync(this.root);
    }
    // The root holds the copies the owner approved: only the console's user may change it.
    if (st.isSymbolicLink()) throw new Error(`services: the root is a link: ${this.root}`);
    if (!st.isDirectory()) throw new Error(`services: the root is not a folder: ${this.root}`);
    if (st.uid !== process.getuid!()) throw new Error(`services: the root is not of the console's user: ${this.root}`);
    if (st.mode & 0o022) throw new Error(`services: the group or others can write the root: ${this.root}`);
    ensureDir(this.at(".proposals"), 0o2700);
    ensureDir(this.at(".records"), 0o700);
    ensureDir(this.at(".home"), 0o555);
    const top = readdirSync(this.root);
    for (const e of top) {
      if (!e.startsWith(".install-")) continue;
      // An install that could not move the copy back: put it back in its proposal.
      const id = e.slice(".install-".length);
      const files = this.at(e, "files");
      const home = this.at(".proposals", id);
      if (PROPOSAL_ID_RE.test(id) && existsSync(files) && existsSync(join(home, "proposal.json")) && !existsSync(join(home, "files"))) {
        renameSync(files, join(home, "files"));
      }
      rmSync(this.at(e), { recursive: true, force: true });
    }
    for (const e of top) {
      const m = OLD_RE.exec(e);
      if (!m) continue;
      // The old copy was moved aside and the next one is not in: put it back.
      if (checkName(m[1]) === null && !existsSync(this.at(m[1]))) renameSync(this.at(e), this.at(m[1]));
      else rmSync(this.at(e), { recursive: true, force: true });
    }
    for (const id of readdirSync(this.at(".proposals"))) {
      const dir = this.at(".proposals", id);
      if (!PROPOSAL_ID_RE.test(id) || !existsSync(join(dir, "proposal.json")) || !existsSync(join(dir, "files"))) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    for (const f of readdirSync(this.at(".records"))) if (f.endsWith(".tmp")) rmSync(this.at(".records", f), { force: true });
  }

  records(): SvcRecord[] {
    const out: SvcRecord[] = [];
    for (const f of readdirSync(this.at(".records"))) {
      if (!f.endsWith(".json")) continue;
      const name = f.slice(0, -5);
      // One record that cannot be read does not hide the others: a line, and the next one.
      try {
        const r = this.record(name);
        if (r) out.push(r);
      } catch (e) {
        this.log(`[services] ${name}: the record could not be read (${(e as NodeJS.ErrnoException)?.code ?? "error"})`);
      }
    }
    return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  record(name: string): SvcRecord | null {
    if (checkName(name) !== null) return null;
    const r = readJson(this.at(".records", `${name}.json`)) as SvcRecord | null;
    return r && r.v === 1 && r.name === name ? r : null;
  }

  writeRecord(r: SvcRecord): void {
    const bad = checkName(r.name);
    if (bad) throw new SvcError(400, bad);
    writeAtomic(this.at(".records", `${r.name}.json`), `${JSON.stringify(r, null, 2)}\n`, 0o600, null);
  }

  removeRecord(name: string): void {
    if (checkName(name) !== null) return;
    rmSync(this.at(".records", `${name}.json`), { force: true });
  }

  proposals(): Proposal[] {
    const out: Proposal[] = [];
    for (const id of readdirSync(this.at(".proposals")).sort()) {
      const p = this.proposal(id);
      if (p) out.push(p);
    }
    return out;
  }

  proposal(id: string): Proposal | null {
    if (!PROPOSAL_ID_RE.test(id)) return null;
    const p = readJson(this.at(".proposals", id, "proposal.json")) as Proposal | null;
    return p && p.id === id ? p : null;
  }

  /** Keeps the id of the owner's ticket of a proposal; T5 withdraws it when a same-name one replaces it. */
  setTicket(id: string, ticketId: string): Proposal {
    const p = this.proposal(id);
    if (!p) throw new SvcError(404, "no such proposal");
    const next = { ...p, ticketId };
    writeAtomic(this.at(".proposals", id, "proposal.json"), `${JSON.stringify(next, null, 2)}\n`, 0o600, null);
    return next;
  }

  /** R2: an add is for a new name, an update for an approved one. R7: at most MAX_SERVICES. */
  private checkRoom(name: string, update: boolean): SvcRecord | null {
    const rec = this.record(name);
    if (!update && rec) throw new SvcError(409, "name: a service of this name is approved; use update");
    if (update && !rec) throw new SvcError(409, "name: there is no service of this name to update");
    if (!update && this.records().length >= MAX_SERVICES) throw new SvcError(409, `at most ${MAX_SERVICES} services; remove one first`);
    return rec;
  }

  /**
   * R7: at most MAX_OPEN_PROPOSALS open or being added, past the one of this name (a new one
   * replaces it).
   */
  private checkOpen(name: string): void {
    const open = this.proposals().map((p) => p.name);
    const reading = [...new Set(this.adding.values())].filter((n) => !open.includes(n));
    if ([...open, ...reading].filter((n) => n !== name).length >= MAX_OPEN_PROPOSALS) {
      throw new SvcError(409, `at most ${MAX_OPEN_PROPOSALS} open proposals; approve or drop one first`);
    }
  }

  /**
   * Checks the input, reads the copy from src into a new proposal and writes proposal.json. An
   * open proposal of the same name is removed and returned as replaced. Every refusal is a
   * SvcError (a refused copy 400, a failed write 500), src is destroyed and no folder stays.
   */
  async addProposal(input: ProposalInput, src: Readable): Promise<{ proposal: Proposal; replaced?: Proposal }> {
    const { name, update, agentId, about, argv, settings, sliceMb } = input;
    const memoryMb = input.memoryMb ?? MEMORY_DEFAULT_MB;
    const id = `${Date.now()}-${hex()}`;
    const dir = this.at(".proposals", id);
    let made = false;
    try {
      const bad = checkName(name)
        ?? (typeof update !== "boolean" ? "update: true or false" : null)
        ?? (typeof agentId !== "string" || agentId === "" ? "agent: the id of the agent" : null)
        ?? checkAbout(about)
        ?? checkSettings(settings)
        ?? checkMemory(memoryMb, sliceMb)
        // The shape of argv before the copy is read; the file of argv[0] is checked after it.
        ?? checkArgv(argv, this.at(name, "files"), ANY_FILE);
      if (bad) throw new SvcError(400, bad);
      this.checkRoom(name, update);
      this.checkOpen(name);
      this.adding.set(id, name);
      mkdirSync(dir, { mode: 0o700 });
      made = true;
      chmodSync(dir, 0o2700);
      let got: Awaited<ReturnType<typeof unpackStream>>;
      try {
        got = await unpackStream(src, join(dir, "files"), this.gid());
      } catch (e) {
        if (e instanceof CopyRefusal) throw new SvcError(400, e.message);
        throw new SvcError(500, "copy: the console could not write the copy", e);
      }
      const files = [...got.files].sort(byPath);
      const argvBad = checkArgv(argv, this.at(name, "files"), new Set(files.map((f) => f.path)));
      if (argvBad) throw new SvcError(400, argvBad);
      const proposal: Proposal = {
        id, name, update, agentId, about, argv: [...argv], settings: { ...settings }, memoryMb,
        files: files.map(({ path, size }) => ({ path, size })), bytes: got.bytes,
        keyFiles: keyLooking(files, (p) => readFileSync(join(dir, "files", p))),
        sha256: contentSha({ name, argv, settings, memoryMb, about }, files), at: new Date().toISOString(),
      };
      // From here on nothing waits: the checks and the writes are one step for this process.
      this.checkRoom(name, update);
      this.checkOpen(name);
      const replaced = this.proposals().find((p) => p.name === name);
      writeAtomic(join(dir, "proposal.json"), `${JSON.stringify(proposal, null, 2)}\n`, 0o600, null);
      if (!replaced) return { proposal };
      this.dropProposal(replaced.id);
      return { proposal, replaced };
    } catch (e) {
      src.destroy();
      if (made) rmSync(dir, { recursive: true, force: true });
      throw e;
    } finally {
      this.adding.delete(id);
    }
  }

  dropProposal(id: string): void {
    if (!PROPOSAL_ID_RE.test(id)) return;
    rmSync(this.at(".proposals", id), { recursive: true, force: true });
  }

  /**
   * The owner's Start of a proposal: the copy becomes <name>/files with service.json and
   * service.run next to it, argv[0] (a file of the copy) gets 0550, and the record is written. A
   * new service is "stopped" until the manager starts it; an update keeps the state of the record.
   */
  install(id: string): SvcRecord {
    const p = this.proposal(id);
    if (!p) throw new SvcError(404, "no such proposal");
    const prev = this.checkRoom(p.name, p.update);
    if (prev?.removing) throw new SvcError(409, "this service is being removed");
    const argvBad = checkArgv(p.argv, this.at(p.name, "files"), new Set(p.files.map((f) => f.path)));
    if (argvBad) throw new SvcError(400, argvBad);
    const run = runFile({ argv: p.argv, settings: p.settings });
    const gid = this.gid();
    const approvedAt = new Date().toISOString();
    const copy = this.at(".proposals", id, "files");
    const stage = this.at(`.install-${id}`);
    mkdirSync(stage, { mode: 0o700 });
    let moved = false;
    try {
      const sfd = openSync(stage, C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW);
      try {
        own(sfd, gid, DIR_MODE);
      } finally {
        closeSync(sfd);
      }
      renameSync(copy, join(stage, "files"));
      moved = true;
      const rel = progFile(p.argv[0]);
      if (rel !== null) {
        const fd = openSync(join(stage, "files", rel), C.O_RDONLY | C.O_NOFOLLOW);
        try {
          if (!fstatSync(fd).isFile()) throw new SvcError(400, "argument 0: not a file of the folder");
          fchmodSync(fd, 0o550);
        } finally {
          closeSync(fd);
        }
      }
      writeAtomic(join(stage, "service.run"), run, FILE_MODE, gid);
      const json = { v: 1, argv: p.argv, settings: p.settings, memoryMb: p.memoryMb, about: p.about, sha256: p.sha256, approvedAt };
      writeAtomic(join(stage, "service.json"), `${JSON.stringify(json, null, 2)}\n`, FILE_MODE, gid);
    } catch (e) {
      if (moved) {
        try {
          renameSync(join(stage, "files"), copy);
        } catch (back) {
          // The stage keeps the only copy: ensureLayout puts it back in the proposal at the next start.
          throw new SvcError(500, "install: the copy could not be moved back to the proposal", back);
        }
      }
      rmSync(stage, { recursive: true, force: true });
      throw e;
    }
    const dest = this.at(p.name);
    const old = existsSync(dest) ? this.at(`.old-${p.name}-${hex()}`) : null;
    if (old) renameSync(dest, old);
    try {
      renameSync(stage, dest);
    } catch (e) {
      if (old) renameSync(old, dest);
      throw e;
    }
    const content = { argv: p.argv, settings: p.settings, memoryMb: p.memoryMb, about: p.about, sha256: p.sha256, approvedAt };
    const rec: SvcRecord = prev
      ? { ...prev, ...content, unfinished: true }
      : { v: 1, name: p.name, ...content, desired: "stopped", pressAt: approvedAt, notStarted: true };
    this.writeRecord(rec);
    if (old) rmSync(old, { recursive: true, force: true });
    this.dropProposal(id);
    return rec;
  }

  /** Removes the folder of a service (its copy, service.json and service.run). */
  removeCopy(name: string): void {
    const bad = checkName(name);
    if (bad) throw new SvcError(400, bad);
    rmSync(this.at(name), { recursive: true, force: true });
  }
}
