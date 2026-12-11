// server/jev/jev.test.ts — the one outgoing path of the TypeSafe checks: the switch, where jev is
// found, the batch call (with a fake runner: no real jev, no outside call), the mask, the temp file,
// and the page words.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureMask } from "../secrets/mask.js";
import { SecretStore, secretsDirOf } from "../secrets/store.js";
import { checksOn, jevBatch, jevEnv, jevMissing, jevPath, jevReady, JEV_PARALLEL_MAX, JEV_STATE_MAX, JEV_TIMEOUT_MS, pageText, runJev, type JevRunner } from "./jev.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "jev-test-")); });
afterEach(() => { configureMask(null); rmSync(root, { recursive: true, force: true }); });

const Q = { fit: { type: "noul" as const, instructions: "Is it so?" } };

// A fake jev: keeps the arguments and the request file's text and mode, answers `answer`.
function fake(answer: unknown | ((body: string) => unknown)) {
  const calls: { args: string[]; timeoutMs: number; body: string; mode: number; file: string }[] = [];
  const run: JevRunner = async (args, timeoutMs) => {
    const file = args[1]!;
    const body = readFileSync(file, "utf8");
    calls.push({ args, timeoutMs, body, mode: statSync(file).mode & 0o777, file });
    const a = typeof answer === "function" ? (answer as (b: string) => unknown)(body) : answer;
    return typeof a === "string" ? a : JSON.stringify(a);
  };
  return { run, calls };
}

describe("the switch", () => {
  it("is off unless TYPESAFE_CHECKS is 1", () => {
    expect(checksOn({})).toBe(false);
    expect(checksOn({ TYPESAFE_CHECKS: "0" })).toBe(false);
    expect(checksOn({ TYPESAFE_CHECKS: "true" })).toBe(false);
    expect(checksOn({ TYPESAFE_CHECKS: "1" })).toBe(true);
  });
});

describe("where jev is found (as server/issues/guess.ts found it)", () => {
  const bin = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    const p = join(dir, "jev");
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
    return p;
  };
  it("takes ~/.local/bin/jev first, then the first jev on PATH that may run", () => {
    const home = join(root, "home");
    const other = join(root, "other");
    expect(jevPath({ PATH: other }, home)).toBeNull();
    const onPath = bin(other);
    expect(jevPath({ PATH: `${join(root, "none")}:${other}` }, home)).toBe(onPath);
    const local = bin(join(home, ".local", "bin"));
    expect(jevPath({ PATH: other }, home)).toBe(local);
  });
  it("a jev on PATH that may not run does not count", () => {
    const dir = join(root, "nox");
    mkdirSync(dir);
    writeFileSync(join(dir, "jev"), "x", { mode: 0o644 });
    expect(jevPath({ PATH: dir }, join(root, "home"))).toBeNull();
  });
  it("says what is missing: the program, then the key (env or file)", () => {
    const home = join(root, "home");
    expect(jevMissing({ PATH: "" }, home)).toBe("program");
    bin(join(home, ".local", "bin"));
    expect(jevMissing({ PATH: "" }, home)).toBe("key");
    expect(jevMissing({ PATH: "", TYPESAFE_API_KEY: "  " }, home)).toBe("key");
    expect(jevMissing({ PATH: "", TYPESAFE_API_KEY: "k" }, home)).toBeNull();
    mkdirSync(join(home, ".config", "typesafe"), { recursive: true });
    writeFileSync(join(home, ".config", "typesafe", "api_key"), "k");
    expect(jevMissing({ PATH: "" }, home)).toBeNull();
    expect(jevReady({ PATH: "" }, home)).toBe(false);
    expect(jevReady({ PATH: "", TYPESAFE_CHECKS: "1" }, home)).toBe(true);
  });
});

describe("jevBatch", () => {
  it("runs `jev batch <file> --raw` with the time limit, and reads the typed answers", async () => {
    const f = fake({ answers: { fit: { noul: 0.91, confidence: 0.9 }, pick: { choice: "q1", confidence: 0.75 } }, usage: {} });
    const a = await jevBatch({ x: 1 }, { ...Q, pick: { type: "choice", instructions: "Which?", criteria: { q1: "one", none: "none" } } }, { run: f.run });
    expect(a).toEqual({ fit: { noul: 0.91, confidence: 0.9 }, pick: { choice: "q1", confidence: 0.75 } });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.args).toEqual(["batch", f.calls[0]!.file, "--raw"]);
    expect(f.calls[0]!.timeoutMs).toBe(JEV_TIMEOUT_MS);
    expect(JSON.parse(f.calls[0]!.body)).toEqual({ state: { x: 1 }, questions: { ...Q, pick: { type: "choice", instructions: "Which?", criteria: { q1: "one", none: "none" } } } });
  });
  it("writes the request in a new 0600 file and removes its folder after the call, also after a failure", async () => {
    const ok = fake({ answers: { fit: { noul: 0.5 } } });
    await jevBatch({}, Q, { run: ok.run, timeoutMs: 1234 });
    expect(ok.calls[0]!.mode).toBe(0o600);
    expect(ok.calls[0]!.timeoutMs).toBe(1234);
    expect(existsSync(ok.calls[0]!.file)).toBe(false);
    const files: string[] = [];
    const bad: JevRunner = async (args) => { files.push(args[1]!); throw new Error("exit 1"); };
    expect(await jevBatch({}, Q, { run: bad })).toBeNull();
    expect(existsSync(join(files[0]!, ".."))).toBe(false);
  });
  it("any failure gives null: an exit code, the time limit, bad JSON, no answers", async () => {
    const timeout: JevRunner = async () => { throw Object.assign(new Error("killed"), { killed: true, signal: "SIGKILL" }); };
    expect(await jevBatch({}, Q, { run: timeout })).toBeNull();
    expect(await jevBatch({}, Q, { run: fake("not json").run })).toBeNull();
    expect(await jevBatch({}, Q, { run: fake({ error: "x" }).run })).toBeNull();
    expect(await jevBatch({}, Q, { run: fake("null").run })).toBeNull();
  });
  it("keeps only typed fields of the asked ids", async () => {
    const a = await jevBatch({}, Q, { run: fake({ answers: { fit: { noul: "0.9", confidence: Infinity }, other: { noul: 1 } } }).run });
    expect(a).toEqual({ fit: {} });
  });
  it("sends nothing for no question, or for a state over the limit", async () => {
    const f = fake({ answers: {} });
    expect(await jevBatch({}, {}, { run: f.run })).toBeNull();
    expect(await jevBatch({ big: "x".repeat(JEV_STATE_MAX) }, Q, { run: f.run })).toBeNull();
    expect(f.calls).toHaveLength(0);
  });
  it("masks each secret of the Secrets store before the state leaves", async () => {
    const secrets = new SecretStore(secretsDirOf(root));
    await secrets.add({ name: "DEMO_TOKEN", value: "made-up-value-0123456789", by: "device:Test phone" });
    configureMask(secrets.dir);
    const f = fake({ answers: { fit: { noul: 0.5 } } });
    await jevBatch({ ticket: { body: "the token is made-up-value-0123456789 now" }, list: ["made-up-value-0123456789"] }, Q, { run: f.run });
    expect(f.calls[0]!.body).not.toContain("made-up-value-0123456789");
    expect(f.calls[0]!.body).toContain("[secret DEMO_TOKEN]");
    // The options of a question (the titles of open tickets) are masked too.
    const opts = { same: { type: "choice" as const, instructions: "Which?", criteria: { q1: "Question: use made-up-value-0123456789", none: "None" } } };
    await jevBatch({ ticket: { body: "x" } }, opts, { run: f.run });
    expect(f.calls[1]!.body).not.toContain("made-up-value-0123456789");
    expect(JSON.parse(f.calls[1]!.body).questions.same.criteria.q1).toBe("Question: use [secret DEMO_TOKEN]");
  });

  it(`runs at most ${JEV_PARALLEL_MAX} jev programs at once: a call above that gets no answer and runs nothing`, async () => {
    const release: (() => void)[] = [];
    let calls = 0;
    const run: JevRunner = () => { calls++; return new Promise((res) => release.push(() => res(JSON.stringify({ answers: { fit: { noul: 0.9 } } })))); };
    const held = Array.from({ length: JEV_PARALLEL_MAX }, () => jevBatch({}, Q, { run }));
    await vi.waitFor(() => expect(calls).toBe(JEV_PARALLEL_MAX));
    expect(await jevBatch({}, Q, { run })).toBeNull();
    expect(calls).toBe(JEV_PARALLEL_MAX);
    release.forEach((f) => f());
    for (const h of held) expect(await h).toEqual({ fit: { noul: 0.9 } });
    // A failed call frees its place too.
    await jevBatch({}, Q, { run: async () => { throw new Error("x"); } });
    const after = jevBatch({}, Q, { run });
    await vi.waitFor(() => expect(calls).toBe(JEV_PARALLEL_MAX + 1));
    release.at(-1)!();
    expect(await after).toEqual({ fit: { noul: 0.9 } });
  });
});

// A fake jev program: like the real one, it reads stdin when stdin is not a terminal, then answers
// from the batch file. Under execFile its stdin was an open empty pipe and this read failed.
describe("runJev (the program itself)", () => {
  const program = (body: string) => {
    const p = join(root, "jev");
    writeFileSync(p, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
    return p;
  };
  const READS_STDIN = `const fs = require("node:fs");
if (!process.stdin.isTTY) fs.readFileSync(0, "utf8");
const req = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
process.stdout.write(JSON.stringify({ answers: { fit: { type: "noul", noul: req.state.p } } }));`;

  it("gives jev an empty stdin, so a jev that reads stdin answers", async () => {
    const bin = program(READS_STDIN);
    const r = await jevBatch({ p: 0.9 }, Q, { run: (args, t) => runJev(bin, args, t) });
    expect(r).toEqual({ fit: { noul: 0.9 } });
  });

  it("rejects on an exit code, a missing program and the time limit", async () => {
    await expect(runJev(program("process.exit(3)"), [], 5000)).rejects.toThrow(/3/);
    await expect(runJev(join(root, "none"), [], 5000)).rejects.toThrow();
    const t0 = Date.now();
    await expect(runJev(program("setTimeout(() => {}, 60000)"), [], 300)).rejects.toThrow(/time limit/);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it("settles at the time limit also when a child of jev keeps stdout open after the kill", async () => {
    const pidFile = join(root, "child.pid");
    const bin = program(`const { spawn } = require("node:child_process");
const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: ["ignore", "inherit", "ignore"] });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
setTimeout(() => {}, 60000);`);
    try {
      const t0 = Date.now();
      await expect(runJev(bin, [], 500)).rejects.toThrow(/time limit/);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(existsSync(pidFile)).toBe(true);
    } finally {
      if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("gives jev only PATH, HOME and the TypeSafe values of the env", async () => {
    const bin = program(`process.stdout.write(JSON.stringify(Object.keys(process.env).sort()));`);
    const env = { PATH: process.env.PATH, HOME: root, TYPESAFE_API_KEY: "made-up", TYPESAFE_BASE_URL: "http://127.0.0.1:9", CONSOLE_TOKEN: "made-up", OTHER: "x" };
    expect(JSON.parse(await runJev(bin, [], 5000, env))).toEqual(["HOME", "PATH", "TYPESAFE_API_KEY", "TYPESAFE_BASE_URL"]);
    expect(jevEnv({ PATH: "/bin", OTHER: "x" })).toEqual({ PATH: "/bin" });
  });
});

describe("pageText", () => {
  it("keeps the words of a page: no style, no script, no tags, no comments, one space", () => {
    const html = `<style>.x{color:red}</style><!-- note --><h2 class="x">Plan &amp; cost</h2>\n<table><tr><td>A&nbsp;1</td><td>&lt;2&gt;</td></tr></table><script>x()</script>`;
    expect(pageText(html)).toBe("Plan & cost A 1 <2>");
    expect(pageText("<p>abcdef</p>", 3)).toBe("abc");
  });

  it("drops the rest after an open comment, <style> or <script>; keeps a \"<\" with no \">\" as text", () => {
    expect(pageText("<p>Blue</p><!-- no end <p>Red</p>")).toBe("Blue");
    expect(pageText("<p>Blue</p><STYLE>p{} <p>Red</p>")).toBe("Blue");
    expect(pageText("<p>Blue</p><script>x() <p>Red</p>")).toBe("Blue");
    expect(pageText("<p>1 < 2")).toBe("1 < 2");
    expect(pageText("<stylesheet>Blue</stylesheet>")).toBe("Blue");
  });

  // A tag pattern on the raw page took the square of the page size on these pages (about 40 s at
  // 300 KB): one pass by hand keeps each one far below a second.
  it("reads a 300 KB page of open tags in linear time", () => {
    const size = 300 * 1024;
    for (const unit of ["< ", "<!--", "<style", "<script", "<a", "<p>"]) {
      const page = unit.repeat(Math.ceil(size / unit.length));
      const t0 = performance.now();
      pageText(page);
      expect(performance.now() - t0).toBeLessThan(250);
    }
  });
});
