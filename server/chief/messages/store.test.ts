// server/chief/messages/store.test.ts — the message log: month files of JSONL lines (a message
// line, then its state lines), folded on read; modes, owner, restart and the 30-day purge.
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_LINE, MESSAGE_ID_RE, MessageStore, OPEN_STATES } from "./store.js";

const DAY = 86_400_000;
const JAN31 = Date.UTC(2027, 0, 31, 23, 59);
const FEB1 = Date.UTC(2027, 1, 1, 0, 0, 5);
// The end of January 2027 (UTC).
const END_JAN = Date.UTC(2027, 1, 1);

let tmp: string;
let dir: string;
let now: number;
const mk = (o: { uid?: number } = {}) => new MessageStore(dir, { now: () => now, ...o });
const lines = (file: string) => readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "chief-messages-store-"));
  dir = join(tmp, "chief", "messages");
  now = JAN31;
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

describe("MessageStore", () => {
  it("add writes one message line with a new id and the UTF-8 length of the text", async () => {
    const s = mk();
    const m = await s.add({ from: "w1", to: "lead-console", text: "héllo", state: "stored" });
    expect(m).toEqual({ id: m.id, at: JAN31, from: "w1", to: "lead-console", bytes: 6, state: "stored", stateAt: JAN31, text: "héllo" });
    expect(m.id).toMatch(MESSAGE_ID_RE);
    expect(lines("2027-01.jsonl")).toEqual([{ id: m.id, at: JAN31, from: "w1", to: "lead-console", bytes: 6, state: "stored", text: "héllo" }]);
  });

  it("OPEN_STATES are stored, delivering and waiting", () => {
    expect([...OPEN_STATES].sort()).toEqual(["delivering", "stored", "waiting"]);
  });

  it("add/setState/open/list fold across two month files", async () => {
    const s = mk();
    const m1 = await s.add({ from: "w1", to: "lead-console", text: "one", state: "stored" });
    now = FEB1;
    // The state line of a January message stays in the January file.
    await s.setState(m1.id, "delivering");
    await s.setState(m1.id, "delivered");
    const m2 = await s.add({ from: "lead-console", to: "w1", text: "two", state: "waiting", reason: "not running" });
    now = FEB1 + 1000;
    const m3 = await s.add({ from: "user", to: "w1", text: "three", state: "stored" });

    expect(readdirSync(dir).sort()).toEqual(["2027-01.jsonl", "2027-02.jsonl"]);
    expect(lines("2027-01.jsonl")).toEqual([
      { id: m1.id, at: JAN31, from: "w1", to: "lead-console", bytes: 3, state: "stored", text: "one" },
      { id: m1.id, state: "delivering", at: FEB1 },
      { id: m1.id, state: "delivered", at: FEB1 },
    ]);
    expect(lines("2027-02.jsonl")).toEqual([
      { id: m2.id, at: FEB1, from: "lead-console", to: "w1", bytes: 3, state: "waiting", reason: "not running", text: "two" },
      { id: m3.id, at: FEB1 + 1000, from: "user", to: "w1", bytes: 5, state: "stored", text: "three" },
    ]);

    for (const store of [s, mk()]) {
      expect((await store.open()).map((m) => [m.id, m.state, m.text, m.reason])).toEqual([
        [m2.id, "waiting", "two", "not running"], [m3.id, "stored", "three", undefined],
      ]);
      const all = await store.list({ limit: 10 });
      expect(all.map((m) => [m.id, m.state, m.text])).toEqual([[m3.id, "stored", "three"], [m2.id, "waiting", "two"], [m1.id, "delivered", "one"]]);
      expect(all[2]).toEqual({ id: m1.id, at: JAN31, from: "w1", to: "lead-console", bytes: 3, state: "delivered", stateAt: FEB1, text: "one" });
      expect((await store.list({ limit: 1 })).map((m) => m.id)).toEqual([m3.id]);
      expect((await store.list({ party: "lead-console", limit: 10 })).map((m) => m.id)).toEqual([m2.id, m1.id]);
      expect((await store.list({ party: "w1", with: "user", limit: 10 })).map((m) => m.id)).toEqual([m3.id]);
      expect((await store.list({ party: "lead-console", with: "user", limit: 10 })).map((m) => m.id)).toEqual([]);
      expect((await store.list({ with: "lead-console", limit: 10 })).map((m) => m.id)).toEqual([m2.id, m1.id]);
    }
  });

  it("a state line drops the reason of the one before", async () => {
    const s = mk();
    const m = await s.add({ from: "w1", to: "lead-console", text: "x", state: "waiting", reason: "usage limit" });
    now += 1000;
    await s.setState(m.id, "stored");
    expect((await mk().open())[0]).toEqual({ ...m, state: "stored", stateAt: now, reason: undefined });
    expect(Object.hasOwn((await mk().open())[0], "reason")).toBe(false);
    await s.setState(m.id, "failed", "receiver deleted");
    expect(await mk().open()).toEqual([]);
    expect((await mk().list({ limit: 1 }))[0]).toMatchObject({ state: "failed", reason: "receiver deleted", text: "x" });
  });

  it("setState of an unknown id writes nothing", async () => {
    const s = mk();
    await s.add({ from: "w1", to: "lead-console", text: "x", state: "stored" });
    await s.setState("m_zzzzzzzz", "delivered");
    expect(lines("2027-01.jsonl")).toHaveLength(1);
  });

  it("countFrom after a restart gives the same n and bytes", async () => {
    const s = mk();
    await s.add({ from: "w1", to: "lead-console", text: "ab", state: "stored" });
    now += 10_000;
    await s.add({ from: "w1", to: "fleet-master", text: "ü€", state: "stored" });
    await s.add({ from: "w2", to: "lead-console", text: "zzzz", state: "stored" });
    now += 10_000;
    const before = await s.countFrom("w1", JAN31);
    expect(before).toEqual({ n: 2, bytes: 2 + 5 });
    expect(await mk().countFrom("w1", JAN31)).toEqual(before);
    expect(await mk().countFrom("w1", JAN31 + 1)).toEqual({ n: 1, bytes: 5 });
    expect(await mk().countFrom("nobody", 0)).toEqual({ n: 0, bytes: 0 });
  });

  it("lastAt gives the at of the newest message from → to", async () => {
    const s = mk();
    expect(await s.lastAt("w1", "lead-console")).toBeUndefined();
    await s.add({ from: "w1", to: "lead-console", text: "a", state: "stored" });
    now = FEB1;
    await s.add({ from: "w1", to: "lead-console", text: "b", state: "stored" });
    await s.add({ from: "lead-console", to: "w1", text: "c", state: "stored" });
    now = FEB1 + 5;
    await s.add({ from: "w1", to: "fleet-master", text: "d", state: "stored" });
    expect(await s.lastAt("w1", "lead-console")).toBe(FEB1);
    expect(await mk().lastAt("w1", "lead-console")).toBe(FEB1);
    expect(await mk().lastAt("lead-console", "w1")).toBe(FEB1);
  });

  it("purge removes a month file 30 days after its last line and keeps the current one", async () => {
    const s = mk();
    const m1 = await s.add({ from: "w1", to: "lead-console", text: "old", state: "stored" });
    now = FEB1;
    // The newest line of the January file is this state line (1 February).
    await s.setState(m1.id, "delivered");

    // 30 days after the end of January that line is not yet 30 days old.
    now = END_JAN + 30 * DAY + 1000;
    const m2 = await s.add({ from: "w1", to: "lead-console", text: "new", state: "stored" });
    expect(await s.purge()).toBe(0);
    expect(readdirSync(dir).sort()).toEqual(["2027-01.jsonl", "2027-03.jsonl"]);

    now = END_JAN + 31 * DAY;
    expect(await s.purge()).toBe(1);
    expect(readdirSync(dir)).toEqual(["2027-03.jsonl"]);
    expect((await s.list({ limit: 10 })).map((m) => m.id)).toEqual([m2.id]);
    expect(await s.countFrom("w1", 0)).toEqual({ n: 1, bytes: 3 });
    expect((await mk().list({ limit: 10 })).map((m) => m.id)).toEqual([m2.id]);
  });

  it("purge keeps the file of the current month, also when its lines are old", async () => {
    now = Date.UTC(2027, 2, 1, 0, 0, 1);
    const s = mk();
    const m = await s.add({ from: "w1", to: "lead-console", text: "x", state: "stored" });
    await s.setState(m.id, "delivered");
    now = Date.UTC(2027, 2, 31, 12);
    expect(await s.purge()).toBe(0);
    expect(readdirSync(dir)).toEqual(["2027-03.jsonl"]);
  });

  it("makes the folder 0700 and each file 0600, owned by the process's account", async () => {
    const s = mk();
    await s.add({ from: "w1", to: "lead-console", text: "x", state: "stored" });
    const d = statSync(dir);
    const f = statSync(join(dir, "2027-01.jsonl"));
    expect(d.mode & 0o777).toBe(0o700);
    expect(f.mode & 0o777).toBe(0o600);
    expect(d.uid).toBe(process.getuid!());
    expect(f.uid).toBe(process.getuid!());
  });

  it("sets the modes again on each open for append", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    writeFileSync(join(dir, "2027-01.jsonl"), "", { mode: 0o644 });
    chmodSync(join(dir, "2027-01.jsonl"), 0o644);
    await mk().add({ from: "w1", to: "lead-console", text: "x", state: "stored" });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "2027-01.jsonl")).mode & 0o777).toBe(0o600);
  });

  it("refuses a folder of another account", async () => {
    const s = mk({ uid: process.getuid!() + 1 });
    await expect(s.add({ from: "w1", to: "lead-console", text: "x", state: "stored" })).rejects.toThrow(/belongs to another user/);
    expect(existsSync(join(dir, "2027-01.jsonl"))).toBe(false);
  });

  it("skips a bad line", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const good = { id: "m_aaaaaaa1", at: JAN31 - 5, from: "w1", to: "lead-console", bytes: 1, state: "stored", text: "a" };
    writeFileSync(join(dir, "2027-01.jsonl"), [
      "not json",
      JSON.stringify({ ...good, id: "bad" }),
      JSON.stringify({ ...good, id: "m_aaaaaaa2", state: "lost" }),
      JSON.stringify({ ...good, id: "m_aaaaaaa3", text: 5 }),
      JSON.stringify(good),
      JSON.stringify({ id: "m_aaaaaaa9", state: "delivered", at: JAN31 }),
      JSON.stringify({ id: good.id, state: "nope", at: JAN31 }),
      '{"id":"m_aaaaaaa1","at":',
    ].join("\n") + "\n", { mode: 0o600 });
    // A torn line with no line break at the end of a file: the next line starts on a line of its own.
    appendFileSync(join(dir, "2027-01.jsonl"), '{"torn":');
    const s = mk();
    expect((await s.open()).map((m) => [m.id, m.state])).toEqual([[good.id, "stored"]]);
    await s.setState(good.id, "delivered");
    expect((await mk().list({ limit: 10 })).map((m) => [m.id, m.state, m.text])).toEqual([[good.id, "delivered", "a"]]);
  });

  // Lead order I-1: a month file of any size reads; it is never one string.
  it("reads a file by lines: a line over MAX_LINE is skipped and the others read, also across the read chunks", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const line = (id: string, text: string, at = JAN31) => JSON.stringify({ id, at, from: "w1", to: "lead-console", bytes: Buffer.byteLength(text), state: "stored", text });
    // A 3-byte character on the edge of the first 64 KiB chunk.
    const head = line("m_aaaaaaa1", "").length - 2;
    const a = `${"a".repeat((65_536 - head) % 3 === 0 ? 1 : 0)}${"€".repeat(30_000)}`;
    const b = `${"é".repeat(40_000)}x`;
    expect(MAX_LINE).toBeGreaterThan(1024 * 1024);
    writeFileSync(join(dir, "2027-01.jsonl"), [
      line("m_aaaaaaa1", a, JAN31 - 3),
      line("m_aaaaaaa2", "z".repeat(MAX_LINE), JAN31 - 2),
      line("m_aaaaaaa3", "fits", JAN31 - 1),
      // The last line with no line break.
      line("m_aaaaaaa4", b),
    ].join("\n"), { mode: 0o600 });
    const s = mk();
    expect((await s.open()).map((m) => [m.id, m.text])).toEqual([["m_aaaaaaa1", a], ["m_aaaaaaa3", "fits"], ["m_aaaaaaa4", b]]);
    await s.setState("m_aaaaaaa1", "delivered");
    expect((await mk().list({ limit: 10 })).map((m) => [m.id, m.state, m.text.length])).toEqual([
      ["m_aaaaaaa4", "stored", b.length], ["m_aaaaaaa3", "stored", 4], ["m_aaaaaaa1", "delivered", a.length],
    ]);
  });

  it("never writes a line that a read would skip", async () => {
    const s = mk();
    await expect(s.add({ from: "w1", to: "lead-console", text: "z".repeat(MAX_LINE), state: "stored" })).rejects.toThrow("too long for the log");
    expect(await s.open()).toEqual([]);
    expect(existsSync(join(dir, "2027-01.jsonl"))).toBe(false);
    await s.add({ from: "w1", to: "lead-console", text: "ok", state: "stored" });
    expect((await mk().open()).map((m) => m.text)).toEqual(["ok"]);
  });

  it("a month file that is a FIFO is refused at once: no wait for a writer, on read and on append", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    execFileSync("mkfifo", ["-m", "600", join(dir, "2027-01.jsonl")]);
    await expect(mk().open()).rejects.toThrow("is not a file");
    rmSync(join(dir, "2027-01.jsonl"));
    const s = mk();
    expect(await s.open()).toEqual([]);
    execFileSync("mkfifo", ["-m", "600", join(dir, "2027-01.jsonl")]);
    await expect(s.add({ from: "w1", to: "lead-console", text: "t", state: "stored" })).rejects.toThrow("is not a file");
  }, 5_000);

  it("gives each new message an id it has not given", async () => {
    const s = mk();
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) ids.add((await s.add({ from: "w1", to: "lead-console", text: String(i), state: "stored" })).id);
    expect(ids.size).toBe(50);
  });
});
