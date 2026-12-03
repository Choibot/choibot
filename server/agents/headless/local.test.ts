// server/agents/headless/local.test.ts — the local transport's file side, with no program: the
// folder names, a read of out.jsonl across a new generation, and the tail of err.log. The host
// tests (host.test.ts) run the whole transport with the fake stream claude.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { DEFAULT_UNIT_PREFIX, LocalTransport, localUnitPrefix, oneRetry, probeUserScope, type ScopeProbe } from "./local.js";

let tmp: string;
let t: LocalTransport;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "headless-local-"));
  t = new LocalTransport({ runDir: join(tmp, "run") });
});
afterEach(() => {
  t.close();
  rmSync(tmp, { recursive: true, force: true });
});

const run = (...f: string[]) => join(tmp, "run", ...f);

describe("LocalTransport", () => {
  it("lockFile is <runDir>/<id>/writer.lock; known is false for a missing folder; a bad id throws", () => {
    expect(t.kind).toBe("local");
    expect(t.lockFile("w1")).toBe(run("w1", "writer.lock"));
    expect(t.known("x")).toBe(false);
    expect(t.ids()).toEqual([]);
    mkdirSync(run("x"), { recursive: true });
    expect(t.known("x")).toBe(true);
    expect(t.ids()).toEqual(["x"]);
    expect(() => t.lockFile("../x")).toThrow(/bad agent id/);
  });

  it("peek after a rotate: the new generation's file, from 0; the old lines stay in out.1.jsonl", () => {
    mkdirSync(run("w1"), { recursive: true });
    t.rotate("w1");
    writeFileSync(run("w1", "out.jsonl"), "old one\nold two\n");
    const a = t.peek("w1", null, 0, 1024)!;
    expect([a.gen, a.from, a.size, a.buf.toString()]).toEqual([t.genNow("w1"), 0, 16, "old one\nold two\n"]);
    const before = a.gen;

    t.rotate("w1");
    writeFileSync(run("w1", "out.jsonl"), "new\n");
    const b = t.peek("w1", before, 16, 1024, a.ino)!;
    expect(b.gen).not.toBe(before);
    expect([b.gen, b.from, b.size, b.buf.toString()]).toEqual([t.genNow("w1"), 0, 4, "new\n"]);
    expect(readFileSync(run("w1", "gen"), "utf8").trim()).toBe(b.gen);
    expect(readFileSync(run("w1", "out.1.jsonl"), "utf8")).toBe("old one\nold two\n");

    const c = t.peek("w1", b.gen, 1, 2, b.ino)!;              // the same file: at the offset, at most max
    expect([c.from, c.buf.toString()]).toEqual([1, "ew"]);
    expect(t.peek("w2", null, 0, 1024)).toBeNull();          // no out.jsonl
  });

  it("the one sign-in's launch (claude): refused with no start, no folder; only the helper runs it", async () => {
    expect(await t.launch({ id: "w1", cwd: tmp, command: "", args: [], env: {}, claude: { clone: null } }))
      .toEqual({ ok: false, why: "the one Claude sign-in starts Claude only through the helper", code: null });
    expect(existsSync(join(tmp, "run", "w1"))).toBe(false);
  });

  it("errTail: the last 64 KiB of err.log; empty with no file", async () => {
    expect(await t.errTail("w1")).toBe("");
    mkdirSync(run("w1"), { recursive: true });
    writeFileSync(run("w1", "err.log"), `${"a".repeat(70_000)}${"b".repeat(65_536)}`);
    expect(await t.errTail("w1")).toBe("b".repeat(65_536));
  });

  // Root reads a file of mode 000: no failure to see.
  it.skipIf(process.getuid?.() === 0)("errTail: empty for no folder or no file (or a bad id); a file that cannot be read rejects", async () => {
    expect(await t.errTail("w1")).toBe("");
    mkdirSync(run("w1"), { recursive: true });
    expect(await t.errTail("w1")).toBe("");
    expect(await t.errTail("../x")).toBe("");
    writeFileSync(run("w1", "err.log"), "x\n");
    chmodSync(run("w1", "err.log"), 0o000);
    await expect(t.errTail("w1")).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("localUnitPrefix: the unit tag of a test instance", () => {
  it("with CHIEF_TEST=1 and a good tag: agent-headless-<tag>-; the unit of an id has the tag", () => {
    const prefix = localUnitPrefix({ CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "w3" });
    expect(prefix).toBe("agent-headless-w3-");
    expect(new LocalTransport({ runDir: join(tmp, "run"), unitPrefix: prefix }).unit("lead-hello")).toBe("agent-headless-w3-lead-hello.scope");
  });
  it("with no CHIEF_TEST=1, no tag or a bad tag: today's names", () => {
    expect(DEFAULT_UNIT_PREFIX).toBe("agent-headless-");
    for (const env of [{}, { CHIEF_TEST_UNIT_TAG: "w3" }, { CHIEF_TEST: "0", CHIEF_TEST_UNIT_TAG: "w3" }, { CHIEF_TEST: "1" }, { CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "W3" }, { CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "w3-x" }, { CHIEF_TEST: "1", CHIEF_TEST_UNIT_TAG: "a".repeat(17) }]) {
      expect(localUnitPrefix(env), JSON.stringify(env)).toBe(DEFAULT_UNIT_PREFIX);
    }
    expect(t.unit("lead-hello")).toBe("agent-headless-lead-hello.scope");
  });
});

// The probe of basic protection (wiring.ts setupHeadless, settings/noterminal.ts): one real no-op
// scope of this user. Here only where this user has a systemd user manager.
function userSystemd(): boolean {
  try { execFileSync("/usr/bin/systemctl", ["--user", "list-units", "--type=scope", "--no-legend"], { stdio: "ignore" }); return true; } catch { return false; }
}

describe("the probe's one retry", () => {
  it("a no is tried once more: the second answer counts; a yes is not tried again", async () => {
    const tries = (answers: ScopeProbe[]) => { let n = 0; return { f: async () => answers[n++]!, n: () => n }; };
    const no = (p: ScopeProbe) => !p.ok;
    const a = tries([{ ok: false, why: "slow" }, { ok: true }]);
    expect(await oneRetry(a.f, no)).toEqual({ ok: true });
    expect(a.n()).toBe(2);
    const b = tries([{ ok: true }]);
    expect(await oneRetry(b.f, no)).toEqual({ ok: true });
    expect(b.n()).toBe(1);
    const c = tries([{ ok: false, why: "first" }, { ok: false, why: "second" }, { ok: true }]);
    expect(await oneRetry(c.f, no)).toEqual({ ok: false, why: "second" });
    expect(c.n()).toBe(2);
  });
});

describe.skipIf(!userSystemd())("probeUserScope", () => {
  it("says yes with the user manager of this user", async () => {
    expect(await probeUserScope()).toEqual({ ok: true });
  });

  it("says no, with one short line, when systemd-run cannot reach a user manager", async () => {
    const r = await probeUserScope({ env: { PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: join(tmp, "no-runtime-dir") } });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.why.length).toBeGreaterThan(0);
    expect(r.why.length).toBeLessThanOrEqual(200);
    expect(r.why).not.toMatch(/\n/);
  });

  it("says no in its time limit", async () => {
    const t0 = Date.now();
    const r = await probeUserScope({ timeoutMs: 1 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(r).toEqual({ ok: false, why: "no answer in 1 ms" });
  });
});
