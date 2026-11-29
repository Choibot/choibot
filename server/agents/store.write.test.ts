// server/agents/store.write.test.ts
// The write of a record: whole or not at all, one after the other per id, and a record file
// that is not valid JSON gives one warn line with its id only.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, writeFile, readFile, readdir, rm, stat, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore, type AgentRecord } from "./store.js";

// Faults of the file system, off by default: `halfWrite` = the disk is full after half the
// bytes (the file holds a part, then the call fails); `renameGate` = a rename waits until it opens.
const fault = vi.hoisted(() => ({
  halfWrite: false,
  renameGate: null as null | { reached: () => void; wait: Promise<void> },
}));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    writeFile: async (...a: Parameters<typeof real.writeFile>) => {
      const [path, data, opts] = a;
      if (fault.halfWrite && typeof data === "string") {
        await real.writeFile(path, data.slice(0, Math.floor(data.length / 2)), opts);
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return real.writeFile(...a);
    },
    rename: async (...a: Parameters<typeof real.rename>) => {
      const gate = fault.renameGate;
      if (gate) { gate.reached(); await gate.wait; }
      return real.rename(...a);
    },
  };
});

const TOKEN = "tok-5f0c2a9e-secret";

function rec(id: string, extra: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id, label: "General", repo: "/r", worktree: "/w",
    branch: "agent/abc12345", baseBranch: "main",
    sessionId: "sess-1", hookToken: TOKEN, status: "running", createdAt: 1,
    runtime: "claude", ...extra,
  };
}
// A long record (a stop line, as on the live file of 760 bytes) and a short one.
const long = (id: string, n: number) =>
  rec(id, { status: "idle", label: `long ${n}`, stop: { why: "limit", text: "x".repeat(400 + n), at: n } });
const short = (id: string, n: number) => rec(id, { label: `short ${n}` });

describe("SessionStore writes", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "store-write-")); });
  afterEach(async () => {
    fault.halfWrite = false;
    fault.renameGate = null;
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("many saves of one id at one time leave valid JSON equal to the last save", async () => {
    const s = new SessionStore(dir);
    for (let round = 0; round < 20; round++) {
      const recs = Array.from({ length: 10 }, (_, i) => (i % 2 ? long("a", round * 10 + i) : short("a", round * 10 + i)));
      await Promise.all(recs.map((r) => s.save(r)));
      const raw = await readFile(join(dir, "a.json"), "utf8");
      expect(() => JSON.parse(raw), `round ${round}`).not.toThrow();
      expect(JSON.parse(raw)).toEqual(recs[recs.length - 1]);
    }
  });

  it("two patches of different fields at one time keep both fields", async () => {
    const s = new SessionStore(dir);
    for (let round = 0; round < 10; round++) {
      await s.save(rec("a"));
      await Promise.all([
        s.patch("a", { label: `label ${round}` }),
        s.patch("a", { prUrl: `https://github.com/o/r/pull/${round}`, prNumber: round }),
      ]);
      const got = await s.load("a");
      expect(got?.label, `round ${round}`).toBe(`label ${round}`);
      expect(got?.prNumber, `round ${round}`).toBe(round);
    }
  });

  it("a write that fails leaves the earlier record whole and no temp file", async () => {
    const s = new SessionStore(dir);
    const before = long("a", 1);
    await s.save(before);
    fault.halfWrite = true;
    await expect(s.save(short("a", 2))).rejects.toThrow(/ENOSPC/);
    await expect(s.patch("a", { label: "other" })).rejects.toThrow(/ENOSPC/);
    fault.halfWrite = false;
    expect(await s.load("a")).toEqual(before);
    expect(await readdir(dir)).toEqual(["a.json"]);
  });

  it("list() during a save reads the earlier record, never the temp file", async () => {
    const s = new SessionStore(dir);
    await s.save(short("a", 1));
    let reached!: () => void;
    const atRename = new Promise<void>((r) => { reached = r; });
    let open!: () => void;
    fault.renameGate = { reached, wait: new Promise<void>((r) => { open = r; }) };
    const saving = s.save(long("a", 2));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      atRename,
      new Promise((_, no) => { timer = setTimeout(() => no(new Error("the save made no temp file to rename")), 2000); }),
    ]).finally(() => clearTimeout(timer));
    expect((await readdir(dir)).length).toBe(2);
    expect(await s.list()).toEqual([short("a", 1)]);
    fault.renameGate = null;
    open();
    await saving;
    expect(await readdir(dir)).toEqual(["a.json"]);
    expect(await s.list()).toEqual([long("a", 2)]);
  });

  it("keeps the mode of an existing record file", async () => {
    const s = new SessionStore(dir);
    await s.save(rec("a"));
    await chmod(join(dir, "a.json"), 0o600);
    await s.save(short("a", 2));
    await s.patch("a", { label: "patched" });
    expect((await stat(join(dir, "a.json"))).mode & 0o777).toBe(0o600);
  });

  it("gives a new record file the mode of a plain file write", async () => {
    await writeFile(join(dir, "probe"), "x");
    const plain = (await stat(join(dir, "probe"))).mode & 0o777;
    await new SessionStore(dir).save(rec("a"));
    expect((await stat(join(dir, "a.json"))).mode & 0o777).toBe(plain);
  });
});

describe("SessionStore record file that is not valid JSON", () => {
  let dir: string;
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "store-bad-"));
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const warned = () => warn.mock.calls.map((c) => c.map(String).join(" "));

  it("reads as no record and gives one warn line with the id and no token", async () => {
    // The short record, then the tail of a long one (the live fault).
    const body = JSON.stringify(short("rec-torn", 1), null, 2);
    const tail = JSON.stringify(long("rec-torn", 2), null, 2).slice(body.length - 40);
    await writeFile(join(dir, "rec-torn.json"), body + tail);
    // A token next to the parse error, where an error message quotes the text.
    await writeFile(join(dir, "rec-quoted.json"), `{"id":"rec-quoted","hookToken":${TOKEN}}`);
    const s = new SessionStore(dir);
    expect(await s.load("rec-torn")).toBeNull();
    expect(await s.load("rec-quoted")).toBeNull();
    expect(await s.list()).toEqual([]);
    expect(await s.load("rec-torn")).toBeNull();
    await s.patch("rec-torn", { label: "x" });
    const lines = warned();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("rec-torn");
    expect(lines[1]).toContain("rec-quoted");
    for (const l of lines) expect(l).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain("hookToken");
  });

  it("warns for an empty record file too, and not for a missing one", async () => {
    await writeFile(join(dir, "rec-empty.json"), "");
    const s = new SessionStore(dir);
    expect(await s.load("rec-empty")).toBeNull();
    expect(await s.load("rec-gone")).toBeNull();
    expect(warned()).toHaveLength(1);
    expect(warned()[0]).toContain("rec-empty");
  });

  it("does not repair the file", async () => {
    const bad = `{"id":"rec-cut","hookToken":"${TOKEN}"`;
    await writeFile(join(dir, "rec-cut.json"), bad);
    const s = new SessionStore(dir);
    await s.patch("rec-cut", { label: "x" });
    await s.list();
    expect(await readFile(join(dir, "rec-cut.json"), "utf8")).toBe(bad);
  });
});
