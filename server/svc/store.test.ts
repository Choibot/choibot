// server/svc/store.test.ts — the store of services: proposals (R7 caps, R2 rules), the installed
// copy with the console's modes, the records, the content sha256 and the files that look like keys.
import { createHash } from "node:crypto";
import {
  chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COPY_CHANGED, packDir } from "./pack.js";
import { ABOUT_MAX_BYTES, COPY_MAX_ENTRIES, MAX_OPEN_PROPOSALS, MAX_SERVICES, runFile } from "./rules.mjs";
import { contentSha, keyLooking, PROPOSAL_ID_RE, SvcError, SvcStore, type ProposalInput, type SvcRecord } from "./store.js";

// Faults of the file system for one test: fail(op, args) may throw before the real call, and
// stat(path, s) may change what lstatSync gives. afterEach clears both.
const faults = vi.hoisted(() => ({
  fail: null as null | ((op: string, args: unknown[]) => void),
  stat: null as null | ((path: string, s: import("node:fs").Stats) => import("node:fs").Stats),
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const wrap = <F extends (...a: never[]) => unknown>(op: string, f: F): F => ((...a: Parameters<F>) => {
    faults.fail?.(op, a);
    return f(...a);
  }) as F;
  const lstatSync = ((...a: Parameters<typeof fs.lstatSync>) => {
    const s = fs.lstatSync(...a);
    return faults.stat && s ? faults.stat(String(a[0]), s as import("node:fs").Stats) : s;
  }) as typeof fs.lstatSync;
  return {
    ...fs, lstatSync,
    chmodSync: wrap("chmodSync", fs.chmodSync), mkdirSync: wrap("mkdirSync", fs.mkdirSync),
    renameSync: wrap("renameSync", fs.renameSync), writeSync: wrap("writeSync", fs.writeSync),
  };
});
const failure = (code: string): Error => Object.assign(new Error(`${code}: a test fault`), { code });

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const modeOf = (p: string): number => lstatSync(p).mode & 0o7777;
// A group of this user that is not its own, when it has one: then a right gid proves the chown.
const OTHER = process.getgroups!().find((g) => g !== process.getgid!()) ?? process.getgid!();

let tmp = "";
let root = "";
let store: SvcStore;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync("/tmp/svc-store-"));
  root = join(tmp, "services");
  // The root of the services with the OTHER group and no setgid bit: no entry gets it from a parent.
  mkdirSync(root, { mode: 0o750 });
  chownSync(root, -1, OTHER);
  chmodSync(root, 0o750);
  store = new SvcStore(root);
  store.ensureLayout();
});
afterEach(() => {
  faults.fail = null;
  faults.stat = null;
  if (tmp.startsWith("/tmp/svc-store-")) rmSync(tmp, { recursive: true, force: true });
});

// A program folder of an agent: a file per text, a folder per null.
let n = 0;
function folder(files: Record<string, string | Buffer | null>): string {
  const dir = join(tmp, `app-${n++}`);
  mkdirSync(dir);
  for (const [p, b] of Object.entries(files)) {
    if (b === null) mkdirSync(join(dir, p), { recursive: true });
    else {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), b);
    }
  }
  return dir;
}
const input = (o: Partial<ProposalInput> = {}): ProposalInput => ({
  name: "price-bot", update: false, agentId: "agent-1", about: "prints prices", argv: ["python3", "bot.py"], settings: {}, memoryMb: 256, sliceMb: 512, ...o,
});
const BOT = { "bot.py": "print(1)\n" };
const propose = (o: Partial<ProposalInput> = {}, files: Record<string, string | Buffer | null> = BOT) => store.addProposal(input(o), packDir(folder(files)));

async function refusedWith(p: Promise<unknown>, status: number, why: RegExp): Promise<void> {
  const err = await p.then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(SvcError);
  expect((err as SvcError).message).toMatch(why);
  expect((err as SvcError).status).toBe(status);
}
// One approved service, as a Start makes it.
async function approved(name: string, files: Record<string, string | Buffer | null> = BOT): Promise<SvcRecord> {
  const { proposal } = await propose({ name }, files);
  return store.install(proposal.id);
}
const leftInProposals = (): string[] => readdirSync(join(root, ".proposals"));

describe("SvcStore: the layout", () => {
  it("makes the folders with their modes, and again when they changed", () => {
    expect(modeOf(join(root, ".proposals"))).toBe(0o2700);
    expect(modeOf(join(root, ".records"))).toBe(0o700);
    expect(modeOf(join(root, ".home"))).toBe(0o555);
    expect(readdirSync(join(root, ".home"))).toEqual([]);
    chmodSync(join(root, ".records"), 0o750);
    store.ensureLayout();
    expect(modeOf(join(root, ".records"))).toBe(0o700);
    // A root that is not there is made with 02750.
    const fresh = join(tmp, "fresh");
    new SvcStore(fresh).ensureLayout();
    expect(modeOf(fresh)).toBe(0o2750);
    expect(readdirSync(fresh).sort()).toEqual([".home", ".proposals", ".records"]);
  });

  it("refuses a root that is a link, not a folder, of another user, or writable by the group or others, and writes nothing in it", () => {
    const link = join(tmp, "link");
    symlinkSync(root, link);
    expect(() => new SvcStore(link).ensureLayout()).toThrow(/^services: the root is a link: /);
    const file = join(tmp, "file");
    writeFileSync(file, "x");
    expect(() => new SvcStore(file).ensureLayout()).toThrow(/^services: the root is not a folder: /);
    for (const mode of [0o770, 0o707, 0o2752]) {
      const open = join(tmp, `open-${mode.toString(8)}`);
      mkdirSync(open);
      chmodSync(open, mode);
      expect(() => new SvcStore(open).ensureLayout()).toThrow(/^services: the group or others can write the root: /);
      expect(readdirSync(open)).toEqual([]);
    }
    const other = join(tmp, "other");
    mkdirSync(other, { mode: 0o750 });
    faults.stat = (p, s) => (p === other ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { uid: s.uid + 1 }) : s);
    expect(() => new SvcStore(other).ensureLayout()).toThrow(/^services: the root is not of the console's user: /);
    expect(readdirSync(other)).toEqual([]);
    faults.stat = null;
    new SvcStore(other).ensureLayout();
    expect(readdirSync(other).sort()).toEqual([".home", ".proposals", ".records"]);
  });
});

describe("SvcStore: a proposal", () => {
  it("keeps the copy, the checked input, the file list, the key files and the content sha256", async () => {
    const { proposal: p, replaced } = await propose({ settings: { PAIR: "SOL/USDC" }, about: "line one" }, { "bot.py": "print(1)\n", "lib": null, "lib/x.py": "x", "wallet.json": "[]" });
    expect(replaced).toBeUndefined();
    expect(p.id).toMatch(PROPOSAL_ID_RE);
    expect(PROPOSAL_ID_RE.source).toBe("^[0-9]{13}-[0-9a-f]{12}$");
    expect(p).toMatchObject({
      name: "price-bot", update: false, agentId: "agent-1", about: "line one", argv: ["python3", "bot.py"], settings: { PAIR: "SOL/USDC" }, memoryMb: 256,
      files: [{ path: "bot.py", size: 9 }, { path: "lib/x.py", size: 1 }, { path: "wallet.json", size: 2 }], bytes: 12, keyFiles: ["wallet.json"],
    });
    expect(p.sha256).toBe(contentSha(p, [
      { path: "bot.py", size: 9, sha256: sha("print(1)\n") }, { path: "lib/x.py", size: 1, sha256: sha("x") }, { path: "wallet.json", size: 2, sha256: sha("[]") },
    ]));
    expect(Date.parse(p.at)).toBeGreaterThan(0);
    expect(store.proposal(p.id)).toEqual(p);
    expect(store.proposals()).toEqual([p]);
    const dir = join(root, ".proposals", p.id);
    expect(modeOf(dir)).toBe(0o2700);
    expect(modeOf(join(dir, "proposal.json"))).toBe(0o600);
    expect(modeOf(join(dir, "files"))).toBe(0o2750);
    expect(modeOf(join(dir, "files", "bot.py"))).toBe(0o440);
    // Each entry of the copy has the group of the root; the proposal folder does not.
    expect(statSync(dir).gid).toBe(process.getgid!());
    for (const rel of ["", "bot.py", "lib", "lib/x.py", "wallet.json"]) expect([rel, lstatSync(join(dir, "files", rel)).gid]).toEqual([rel, OTHER]);
    expect(store.proposal("1234")).toBeNull();
    expect(store.proposal("../x")).toBeNull();
  });

  it("takes the default memory when none is given, and keeps a ticket id", async () => {
    const { proposal } = await store.addProposal({ ...input(), memoryMb: undefined }, packDir(folder(BOT)));
    expect(proposal.memoryMb).toBe(256);
    expect(store.setTicket(proposal.id, "t-1").ticketId).toBe("t-1");
    expect(store.proposal(proposal.id)?.ticketId).toBe("t-1");
  });

  it(`R7: refuses a proposal past ${MAX_OPEN_PROPOSALS} open ones; a same-name one replaces the old (Review Focus 5)`, async () => {
    const first = (await propose({ name: "bot-a", agentId: "agent-1" })).proposal;
    store.setTicket(first.id, "ticket-a");
    for (let i = 1; i < MAX_OPEN_PROPOSALS; i++) await propose({ name: `bot-${i}` });
    await refusedWith(propose({ name: "bot-x" }), 409, new RegExp(`^at most ${MAX_OPEN_PROPOSALS} open proposals`));
    expect(store.proposals()).toHaveLength(MAX_OPEN_PROPOSALS);
    // Another agent proposes the same name: one proposal of that name stays, and the old one comes back with its ticket.
    const { proposal, replaced } = await propose({ name: "bot-a", agentId: "agent-2" });
    expect(replaced).toEqual({ ...first, ticketId: "ticket-a" });
    expect(store.proposal(first.id)).toBeNull();
    expect(existsSync(join(root, ".proposals", first.id))).toBe(false);
    expect(store.proposals().filter((p) => p.name === "bot-a")).toEqual([proposal]);
    expect(store.proposals()).toHaveLength(MAX_OPEN_PROPOSALS);
    expect(proposal.agentId).toBe("agent-2");
  });

  it("a same-name proposal that is refused leaves the old one", async () => {
    const first = (await propose({ name: "bot-a" })).proposal;
    await refusedWith(propose({ name: "bot-a", argv: ["python3", "/etc/hosts"] }), 400, /^argument 1: an absolute path outside the program's folder$/);
    expect(store.proposals()).toEqual([first]);
  });

  it(`R7: refuses a new service past ${MAX_SERVICES}, at the proposal and at the install`, async () => {
    for (let i = 0; i < MAX_SERVICES - 1; i++) await approved(`svc-${i}`);
    const late = (await propose({ name: "svc-late" })).proposal;
    await approved(`svc-${MAX_SERVICES - 1}`);
    expect(store.records()).toHaveLength(MAX_SERVICES);
    await refusedWith(propose({ name: "svc-new" }), 409, new RegExp(`^at most ${MAX_SERVICES} services`));
    expect(() => store.install(late.id)).toThrow(new RegExp(`^at most ${MAX_SERVICES} services`));
    expect(store.record("svc-late")).toBeNull();
    // An update of an approved one is not a new service.
    const up = (await propose({ name: "svc-0", update: true })).proposal;
    expect(store.install(up.id).name).toBe("svc-0");
  });

  it("R2: add for an approved name and update for an unknown name are refused", async () => {
    await approved("price-bot");
    await refusedWith(propose({ name: "price-bot" }), 409, /^name: a service of this name is approved; use update$/);
    await refusedWith(propose({ name: "other", update: true }), 409, /^name: there is no service of this name to update$/);
    const up = (await propose({ name: "price-bot", update: true })).proposal;
    expect(up.update).toBe(true);
    store.removeRecord("price-bot");
    expect(() => store.install(up.id)).toThrow(/^name: there is no service of this name to update$/);
  });

  it("R2: an argv with an absolute path outside the copy is refused, and no proposal stays", async () => {
    for (const argv of [["python3", "/etc/passwd"], ["./bot.py", "--key=/home/x/key"], ["/usr/bin/python3", "bot.py"], ["./none.py"], ["python3", "../bot.py"]]) {
      await refusedWith(propose({ argv }), 400, /^argument \d: /);
    }
    expect(store.proposals()).toEqual([]);
    expect(leftInProposals()).toEqual([]);
    // A path inside the copy is fine.
    const { proposal } = await propose({ argv: ["python3", join(root, "price-bot", "files", "bot.py")] });
    expect(proposal.argv[1]).toBe(join(root, "price-bot", "files", "bot.py"));
  });

  it("refuses a bad name, settings, memory, argv and input, and leaves no folder", async () => {
    await refusedWith(propose({ name: "Bad" }), 400, /^name: /);
    await refusedWith(propose({ name: "console" }), 400, /^name: this name is reserved$/);
    await refusedWith(propose({ settings: { LD_PRELOAD: "x" } }), 400, /^setting LD_PRELOAD: /);
    await refusedWith(propose({ memoryMb: 16 }), 400, /^memory: /);
    await refusedWith(propose({ memoryMb: 1024 }), 400, /^memory: /);
    await refusedWith(propose({ argv: ["python3", "a\u202eb"] }), 400, /^argument 1: holds a control or hidden character$/);
    await refusedWith(propose({ about: 3 as unknown as string }), 400, /^about: text$/);
    for (const about of ["line one\nline two", "a\rb", "a\tb", "a\u202eb", "a\u200bb"]) {
      await refusedWith(propose({ about }), 400, /^about: one line, with no control or hidden character$/);
    }
    await refusedWith(propose({ about: "a".repeat(ABOUT_MAX_BYTES + 1) }), 400, /^about: at most 300 bytes$/);
    await refusedWith(propose({ about: "\u00e9".repeat(151) }), 400, /^about: at most 300 bytes$/);
    await refusedWith(propose({ update: "yes" as unknown as boolean }), 400, /^update: /);
    expect(leftInProposals()).toEqual([]);
  });

  it(`takes an about of ${ABOUT_MAX_BYTES} bytes`, async () => {
    expect(ABOUT_MAX_BYTES).toBe(300);
    expect((await propose({ name: "bot-a", about: "a".repeat(300) })).proposal.about).toBe("a".repeat(300));
    expect((await propose({ name: "bot-b", about: "\u00e9".repeat(150) })).proposal.about).toHaveLength(150);
  });

  it("refuses a copy that the unpack refuses (400), and leaves no folder", async () => {
    const many = Object.fromEntries(Array.from({ length: COPY_MAX_ENTRIES + 1 }, (_, i) => [`d${i}`, null]));
    await refusedWith(propose({}, many), 400, new RegExp(`^copy: more than ${COPY_MAX_ENTRIES} entries$`));
    // A stream that ends inside a file: the folder changed while the agent's side read it.
    await refusedWith(store.addProposal(input(), Readable.from([Buffer.from("svcpack 1\nf 10 a\nabc")])), 400, new RegExp(`^${COPY_CHANGED.replace(/\./g, "\\.")}$`));
    expect(leftInProposals()).toEqual([]);
  });

  it("a copy the console cannot write is a 500 with no path, and leaves no folder", async () => {
    faults.fail = (op) => {
      if (op === "writeSync") throw failure("ENOSPC");
    };
    const err = await propose().then(() => null, (e: unknown) => e) as SvcError;
    expect(err).toBeInstanceOf(SvcError);
    expect([err.status, err.message]).toEqual([500, "copy: the console could not write the copy"]);
    expect(String((err.cause as Error).message)).toMatch(/ENOSPC/);
    expect(leftInProposals()).toEqual([]);
  });

  it("destroys the source when the proposal folder cannot be made", async () => {
    for (const fault of ["mkdirSync", "chmodSync"]) {
      faults.fail = (op, args) => {
        if (op === fault && String(args[0]).startsWith(join(root, ".proposals") + "/")) throw failure("EACCES");
      };
      const src = packDir(folder(BOT));
      await expect(store.addProposal(input(), src)).rejects.toThrow(/^EACCES: /);
      expect([fault, src.destroyed]).toEqual([fault, true]);
      expect(leftInProposals()).toEqual([]);
    }
  });

  it("checks argv before the copy is read: a bad one does not read the source", async () => {
    let reads = 0;
    const src = new Readable({ read() { reads++; this.push(null); } });
    await refusedWith(store.addProposal(input({ argv: ["python3", "/etc/passwd"] }), src), 400, /^argument 1: /);
    expect(reads).toBe(0);
    expect(src.destroyed).toBe(true);
    expect(leftInProposals()).toEqual([]);
  });

  it(`R7: an add that reads its copy counts as open for the cap of ${MAX_OPEN_PROPOSALS}`, async () => {
    for (let i = 1; i < MAX_OPEN_PROPOSALS; i++) await propose({ name: `bot-${i}` });
    const slow = new Readable({ read() {} });
    slow.push("svcpack 1\n");
    const pending = store.addProposal(input({ name: "bot-slow" }), slow);
    await refusedWith(propose({ name: "bot-x" }), 409, new RegExp(`^at most ${MAX_OPEN_PROPOSALS} open proposals`));
    // A same-name one still replaces.
    await propose({ name: "bot-1" });
    slow.push("f 9 bot.py\nprint(1)\nend 1 9\n");
    slow.push(null);
    expect((await pending).proposal.name).toBe("bot-slow");
    expect(store.proposals()).toHaveLength(MAX_OPEN_PROPOSALS);
    await refusedWith(propose({ name: "bot-x" }), 409, new RegExp(`^at most ${MAX_OPEN_PROPOSALS} open proposals`));
  });

  it("dropProposal removes the folder", async () => {
    const { proposal } = await propose();
    store.dropProposal(proposal.id);
    expect(store.proposals()).toEqual([]);
    expect(leftInProposals()).toEqual([]);
    store.dropProposal(proposal.id);
  });
});

describe("SvcStore: install", () => {
  const FILES = { "run.sh": "#!/bin/sh\necho hi\n", "conf": null, "conf/a.json": "{}", "lib": null, "lib/deep": null, "lib/deep/x.py": "x" };
  const ARGV = ["./run.sh", "--config", "conf/a.json"];

  it("moves the copy and writes service.json, service.run and the record, with the console's modes", async () => {
    const { proposal: p } = await propose({ argv: ARGV, settings: { PAIR: "SOL/USDC" } }, FILES);
    const rec = store.install(p.id);
    const dir = join(root, "price-bot");
    expect(rec).toEqual({
      v: 1, name: "price-bot", argv: ARGV, settings: { PAIR: "SOL/USDC" }, memoryMb: 256, about: "prints prices", sha256: p.sha256,
      approvedAt: rec.approvedAt, desired: "stopped", notStarted: true, pressAt: rec.approvedAt,
    });
    expect(store.record("price-bot")).toEqual(rec);
    expect(store.proposals()).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(["files", "service.json", "service.run"]);
    expect(readFileSync(join(dir, "service.run"))).toEqual(runFile({ argv: ARGV, settings: { PAIR: "SOL/USDC" } }));
    expect(JSON.parse(readFileSync(join(dir, "service.json"), "utf8"))).toEqual({
      v: 1, argv: ARGV, settings: { PAIR: "SOL/USDC" }, memoryMb: 256, about: "prints prices", sha256: p.sha256, approvedAt: rec.approvedAt,
    });
    expect(readFileSync(join(dir, "files", "run.sh"), "utf8")).toBe(FILES["run.sh"]);
    // Modes: folders 02750, files 0440, argv[0] 0550; no group or other write anywhere; the group of the root.
    const gid = OTHER;
    expect(statSync(root).gid).toBe(OTHER);
    const want: Record<string, number> = {
      "": 0o2750, "service.json": 0o440, "service.run": 0o440, "files": 0o2750, "files/run.sh": 0o550, "files/conf": 0o2750,
      "files/conf/a.json": 0o440, "files/lib": 0o2750, "files/lib/deep": 0o2750, "files/lib/deep/x.py": 0o440,
    };
    for (const [rel, mode] of Object.entries(want)) {
      const s = lstatSync(join(dir, rel));
      expect([rel, s.mode & 0o7777, s.gid]).toEqual([rel, mode, gid]);
      expect(s.mode & 0o022).toBe(0);
    }
    expect(modeOf(join(root, ".records", "price-bot.json"))).toBe(0o600);
    expect(store.proposal(p.id)).toBeNull();
    expect(() => store.install(p.id)).toThrow(/^no such proposal$/);
  });

  it("an update replaces the copy and keeps the record's state", async () => {
    await approved("price-bot", FILES);
    store.writeRecord({ ...store.record("price-bot")!, desired: "running", pressAt: "2026-12-01T00:00:00.000Z" });
    const { proposal: up } = await propose({ update: true, argv: ["python3", "new.py"] }, { "new.py": "print(2)\n" });
    const rec = store.install(up.id);
    expect(rec).toMatchObject({ desired: "running", pressAt: "2026-12-01T00:00:00.000Z", argv: ["python3", "new.py"], sha256: up.sha256 });
    // The unit has the new files only after its steps: until then the record says so, also on the disk.
    expect(rec.unfinished).toBe(true);
    expect(store.record("price-bot")).toEqual(rec);
    expect(readdirSync(join(root, "price-bot", "files"))).toEqual(["new.py"]);
    expect(readdirSync(root).filter((e) => !e.startsWith(".") || ![".proposals", ".records", ".home"].includes(e)).sort()).toEqual(["price-bot"]);
  });

  it("refuses an install while the service is being removed", async () => {
    await approved("price-bot");
    store.writeRecord({ ...store.record("price-bot")!, removing: true });
    const { proposal: up } = await propose({ update: true });
    expect(() => store.install(up.id)).toThrow(/^this service is being removed$/);
    expect(store.proposal(up.id)).not.toBeNull();
  });

  it("a failed install moves the copy back; when that fails too, the stage keeps it for ensureLayout", async () => {
    const { proposal: p } = await propose({ argv: ARGV }, FILES);
    const stage = join(root, `.install-${p.id}`);
    const copy = join(root, ".proposals", p.id, "files");
    faults.fail = (op, args) => {
      if (op === "renameSync" && String(args[1]) === join(stage, "service.run")) throw failure("EIO");
    };
    expect(() => store.install(p.id)).toThrow(/^EIO: /);
    expect(existsSync(stage)).toBe(false);
    expect(readdirSync(copy).sort()).toEqual(["conf", "lib", "run.sh"]);
    faults.fail = (op, args) => {
      if (op === "renameSync" && (String(args[1]) === join(stage, "service.run") || String(args[1]) === copy)) throw failure("EIO");
    };
    let err: unknown = null;
    try {
      store.install(p.id);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SvcError);
    expect([(err as SvcError).status, (err as SvcError).message]).toEqual([500, "install: the copy could not be moved back to the proposal"]);
    expect(readFileSync(join(stage, "files", "run.sh"), "utf8")).toBe(FILES["run.sh"]);
    expect(existsSync(copy)).toBe(false);
    faults.fail = null;
    store.ensureLayout();
    expect(existsSync(stage)).toBe(false);
    expect(readdirSync(copy).sort()).toEqual(["conf", "lib", "run.sh"]);
    expect(store.install(p.id).name).toBe("price-bot");
    expect(readFileSync(join(root, "price-bot", "files", "run.sh"), "utf8")).toBe(FILES["run.sh"]);
  });

  it("removeCopy removes the folder of the service", async () => {
    await approved("price-bot", FILES);
    store.removeCopy("price-bot");
    expect(existsSync(join(root, "price-bot"))).toBe(false);
    store.removeCopy("price-bot");
  });
});

describe("SvcStore: records", () => {
  const rec = (name: string): SvcRecord => ({
    v: 1, name, argv: ["python3", "bot.py"], settings: {}, memoryMb: 256, about: "a", sha256: "0".repeat(64), approvedAt: "2026-12-01T00:00:00.000Z",
    desired: "failed", pressAt: "2026-12-01T00:00:00.000Z", failed: { at: "2026-12-01T01:00:00.000Z", reason: "oom", ticketId: "t" },
  });

  it("writes, reads, lists and removes records (0600)", () => {
    store.writeRecord(rec("b-bot"));
    store.writeRecord(rec("a-bot"));
    expect(store.records().map((r) => r.name)).toEqual(["a-bot", "b-bot"]);
    expect(store.record("a-bot")).toEqual(rec("a-bot"));
    expect(modeOf(join(root, ".records", "a-bot.json"))).toBe(0o600);
    expect(readdirSync(join(root, ".records")).sort()).toEqual(["a-bot.json", "b-bot.json"]);
    store.removeRecord("a-bot");
    store.removeRecord("a-bot");
    expect(store.record("a-bot")).toBeNull();
    expect(store.record("../x")).toBeNull();
    expect(() => store.writeRecord(rec("Bad"))).toThrow(/^name: /);
  });

  it("skips a record file that cannot be read, with one line, and lists the others", () => {
    const lines: string[] = [];
    const s = new SvcStore(root, (l) => lines.push(l));
    s.writeRecord(rec("a-bot"));
    s.writeRecord(rec("c-bot"));
    // A folder with the name of a record file: the read of it is an error (EISDIR).
    mkdirSync(join(root, ".records", "b-bot.json"));
    expect(s.records().map((r) => r.name)).toEqual(["a-bot", "c-bot"]);
    expect(lines).toEqual(["[services] b-bot: the record could not be read (EISDIR)"]);
  });
});

describe("SvcStore: what an install or an add left when the console stopped", () => {
  it("ensureLayout puts a moved copy back, and removes a half install and a proposal with no proposal.json", async () => {
    await approved("price-bot");
    const { proposal } = await propose({ name: "other" });
    // The steps of an install that stopped: the old copy moved aside, the next one not yet in.
    const { renameSync } = await import("node:fs");
    renameSync(join(root, "price-bot"), join(root, ".old-price-bot-0123456789ab"));
    mkdirSync(join(root, `.install-${proposal.id}`));
    mkdirSync(join(root, ".proposals", "1764633600000-0123456789ab"));
    store.ensureLayout();
    expect(readdirSync(join(root, "price-bot")).sort()).toEqual(["files", "service.json", "service.run"]);
    expect(readdirSync(root).sort()).toEqual([".home", ".proposals", ".records", "price-bot"]);
    expect(leftInProposals()).toEqual([proposal.id]);
  });
});

describe("contentSha", () => {
  const p = { name: "price-bot", argv: ["python3", "bot.py"], settings: { B: "2", A: "1" }, memoryMb: 256, about: "a" };
  const files = [{ path: "b.py", size: 1, sha256: sha("b") }, { path: "a.py", size: 1, sha256: sha("a") }];

  it("is the sha256 of the text of the plan", () => {
    const text = `svcsha 1\n${JSON.stringify({ name: "price-bot", argv: ["python3", "bot.py"], settings: { A: "1", B: "2" }, memoryMb: 256, about: "a" })}`
      + `a.py\x001\x00${sha("a")}\nb.py\x001\x00${sha("b")}\n`;
    expect(contentSha(p, files)).toBe(sha(text));
    expect(contentSha({ ...p, settings: { A: "1", B: "2" } }, [...files].reverse())).toBe(contentSha(p, files));
  });

  it("changes when one byte of one file changes, and when a field changes", async () => {
    const one = (await propose({ name: "bot-a" }, { "bot.py": "print(1)\n" })).proposal;
    const two = (await propose({ name: "bot-a" }, { "bot.py": "print(2)\n" })).proposal;
    expect(one.sha256).not.toBe(two.sha256);
    expect(contentSha({ ...p, about: "b" }, files)).not.toBe(contentSha(p, files));
    expect(contentSha({ ...p, memoryMb: 257 }, files)).not.toBe(contentSha(p, files));
    expect(contentSha(p, [files[0], { ...files[1], sha256: sha("c") }])).not.toBe(contentSha(p, files));
  });
});

describe("keyLooking", () => {
  const PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n";
  const KEYPAIR = JSON.stringify(Array.from({ length: 64 }, (_, i) => (i * 7) % 256));

  it("finds files that look like keys by name or by content", () => {
    const content: Record<string, string> = {
      "wallet.json": "{}", "notes.txt": `a\n${PEM}`, "data/k.json": KEYPAIR, ".env.local": "A=1", "deep/id_ed25519": "x", "cert.pem": "x",
      "My-Token-store.json": "{}", "x.p12": "", "readme.md": "hello", "list.json": JSON.stringify(Array.from({ length: 63 }, () => 1)),
      "big.json": JSON.stringify(Array.from({ length: 64 }, () => 300)), "id_rsa.pub": "ssh-rsa AAAA", "large.txt": `${PEM}${"x".repeat(70_000)}`,
    };
    const files = Object.entries(content).map(([path, t]) => ({ path, size: Buffer.byteLength(t) }));
    const read: string[] = [];
    const got = keyLooking(files, (p) => { read.push(p); return Buffer.from(content[p]); });
    expect(got).toEqual(["wallet.json", "notes.txt", "data/k.json", ".env.local", "deep/id_ed25519", "cert.pem", "My-Token-store.json", "x.p12"]);
    // A file past 64 KB is not read.
    expect(read).not.toContain("large.txt");
  });

  it("names a key file in the proposal", async () => {
    const { proposal } = await propose({}, { "bot.py": "x", "keys": null, "keys/main.pem": "x", "conf.txt": PEM });
    expect(proposal.keyFiles).toEqual(["conf.txt", "keys/main.pem"]);
  });
});
