// server/svc/pack.test.ts — the copy of a program folder (R8). unpackStream reads a "svcpack 1"
// stream that the agents' account made, so each refusal test gives it one bad field and expects
// one error line and nothing left at dest. packDir is the console's own packer. One round trip
// runs the real helper verb svc-pack as the current user (a temp conf, no sudo).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CopyRefusal, packDir, unpackStream } from "./pack.js";
import { COPY_MAX_BYTES, COPY_MAX_ENTRIES } from "./rules.mjs";

const HELPER = fileURLToPath(new URL("../../deploy/choibot-agent-exec", import.meta.url));
// A group of this account other than its own group, when there is one: then the group of each
// entry shows that unpackStream set it, and did not take it from the folder.
const GID = process.getgroups!().find((g) => g !== process.getgid!()) ?? process.getgid!();
const CHANGED = "The folder changed while it was read. Try again.";
const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const modeOf = (p: string): number => lstatSync(p).mode & 0o7777;

let tmp = "";
let dest = "";
let child: ChildProcess | null = null;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync("/tmp/svc-pack-"));
  dest = join(tmp, "dest");
});
afterEach(() => {
  // The helper of the round trip, when a test failed before it ended.
  if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  child = null;
  if (tmp.startsWith("/tmp/svc-pack-")) rmSync(tmp, { recursive: true, force: true });
});

// A stream of the given parts, one chunk each.
const stream = (...parts: (string | Buffer)[]): Readable => Readable.from(parts.map((p) => Buffer.from(p)));

// Each entry of a folder: "d" for a folder, else the bytes of the file.
function tree(dir: string, rel = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of readdirSync(join(dir, rel)).sort()) {
    const p = rel ? `${rel}/${n}` : n;
    if (lstatSync(join(dir, p)).isDirectory()) {
      out[p] = "d";
      Object.assign(out, tree(dir, p));
    } else out[p] = readFileSync(join(dir, p)).toString("base64");
  }
  return out;
}

// Every entry under dest has the console's modes and the group gid.
function consoleModes(root: string, prog: string | null = null): void {
  expect(modeOf(root)).toBe(0o2750);
  for (const p of Object.keys(tree(root))) {
    const s = lstatSync(join(root, p));
    expect([p, s.gid]).toEqual([p, GID]);
    expect([p, s.mode & 0o7777]).toEqual([p, s.isDirectory() ? 0o2750 : p === prog ? 0o550 : 0o440]);
  }
}

async function refused(parts: (string | Buffer)[] | Readable, why: RegExp | string): Promise<void> {
  const src = parts instanceof Readable ? parts : stream(...parts);
  const err = await unpackStream(src, dest, GID).then(() => null, (e: unknown) => e as Error);
  expect(err).toBeInstanceOf(CopyRefusal);
  expect(err!.message.split("\n"), err!.message).toHaveLength(1);
  if (typeof why === "string") expect(err!.message).toBe(why);
  else expect(err!.message).toMatch(why);
  expect(existsSync(dest), `dest left after: ${err!.message}`).toBe(false);
}

// A folder with names and bytes that a parser can get wrong.
function oddFolder(dir: string): Record<string, Buffer | null> {
  const want: Record<string, Buffer | null> = {
    "run.sh": Buffer.from("#!/bin/sh\necho hi\n"), "empty": Buffer.alloc(0), "all.bin": Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
    "big.txt": Buffer.alloc(300_000, "end 1 2\nf 1 x\nsvcpack 1\n"), "sub": null, "sub/deep": null, "sub/deep/a b é.txt": Buffer.from("no line end"),
    "sub/-n": Buffer.from("x\n"), "empty-dir": null, "end 1 2": Buffer.from("a name like a line\n"), ".hidden": Buffer.from("h"),
  };
  mkdirSync(dir);
  for (const [p, b] of Object.entries(want)) {
    if (b === null) mkdirSync(join(dir, p));
    else writeFileSync(join(dir, p), b);
  }
  return want;
}

function expectSame(got: Awaited<ReturnType<typeof unpackStream>>, want: Record<string, Buffer | null>): void {
  expect(tree(dest)).toEqual(Object.fromEntries(Object.entries(want).map(([p, b]) => [p, b === null ? "d" : b.toString("base64")])));
  const files = Object.entries(want).filter((e): e is [string, Buffer] => e[1] !== null);
  expect([...got.files].sort((a, b) => (a.path < b.path ? -1 : 1)))
    .toEqual(files.map(([path, b]) => ({ path, size: b.length, sha256: sha(b) })).sort((a, b) => (a.path < b.path ? -1 : 1)));
  expect(got.bytes).toBe(files.reduce((n, [, b]) => n + b.length, 0));
}

describe("unpackStream: a good stream", () => {
  const good = ["svcpack 1\n", "d sub\n", "f 3 sub/a.txt\n", "abc", "f 0 empty\n", "f 5 b\n", "12\n45", "end 4 8\n"];

  it("writes each file and folder with the console's modes, the group and the sha256 of each file", async () => {
    const got = await unpackStream(stream(...good), dest, GID);
    expect(got).toEqual({
      files: [{ path: "sub/a.txt", size: 3, sha256: sha("abc") }, { path: "empty", size: 0, sha256: sha("") }, { path: "b", size: 5, sha256: sha("12\n45") }],
      bytes: 8,
    });
    expect(tree(dest)).toEqual({ "b": Buffer.from("12\n45").toString("base64"), "empty": "", "sub": "d", "sub/a.txt": Buffer.from("abc").toString("base64") });
    consoleModes(dest);
  });

  it("reads the same stream cut into one-byte chunks", async () => {
    const all = Buffer.from(good.join(""));
    const got = await unpackStream(Readable.from(Array.from(all, (b) => Buffer.from([b]))), dest, GID);
    expect(got.bytes).toBe(8);
    expect(tree(dest)["b"]).toBe(Buffer.from("12\n45").toString("base64"));
  });

  it("reads an empty folder", async () => {
    expect(await unpackStream(stream("svcpack 1\nend 0 0\n"), dest, GID)).toEqual({ files: [], bytes: 0 });
    expect(readdirSync(dest)).toEqual([]);
  });
});

describe("unpackStream: refusals (R8), each with dest gone", () => {
  it("refuses a path with a \"..\" part, an absolute path, an empty part and a \".\" part", async () => {
    for (const p of ["../x", "a/../../x", "..", "/x", "/etc/x"]) await refused(["svcpack 1\n", `f 1 ${p}\n`, "x", "end 1 1\n"], /^copy: a path that is absolute, empty or has an empty, "\." or "\.\." part: /);
    for (const p of ["a//b", "a/", "a/./b", "a/b/.."]) await refused(["svcpack 1\nd a\n", `f 1 ${p}\n`, "x", "end 2 1\n"], /^copy: a path that is absolute, empty or has an empty, "\." or "\.\." part: /);
    await refused(["svcpack 1\nd \nend 1 0\n"], /^copy: a path that is absolute, empty/);
  });

  it("refuses a path with a control or hidden character", async () => {
    for (const p of ["a\x1bb", "a\tb", "a\rb", "a\x7fb", "a\u0085b", "a\u202eb", "a\u200bb", "\ufeffa", "a\u2028b"]) {
      await refused(["svcpack 1\n", `f 1 ${p}\n`, "x", "end 1 1\n"], /^copy: a path with a control or hidden character: /);
    }
    // A mark before a line's first word is not taken away by the reader of the line.
    await refused(["svcpack 1\n\ufeffend 0 0\n"], /^copy: a line that is not an entry$/);
    await refused([Buffer.concat([Buffer.from("svcpack 1\nf 1 a"), Buffer.from([0xff]), Buffer.from("\nx")])], /^copy: a line that is not UTF-8 text$/);
  });

  it("refuses a path that is twice in the stream", async () => {
    await refused(["svcpack 1\nf 1 a\nx", "f 1 a\ny", "end 2 2\n"], /^copy: a path that is twice in the stream: "a"$/);
    await refused(["svcpack 1\nd a\nd a\nend 2 0\n"], /^copy: a path that is twice in the stream: "a"$/);
    await refused(["svcpack 1\nd a\nf 1 a\nx", "end 2 1\n"], /^copy: a path that is twice in the stream: "a"$/);
  });

  it("refuses a path whose folder is not in the stream before it", async () => {
    await refused(["svcpack 1\nf 1 a/b\nx", "end 1 1\n"], /^copy: a path whose folder is not in the stream before it: "a\/b"$/);
    await refused(["svcpack 1\nf 1 a\nx", "f 1 a/b\ny", "end 2 2\n"], /^copy: a path whose folder is not in the stream before it: "a\/b"$/);
  });

  it("refuses a short file body with the words of Review Focus 1", async () => {
    await refused(["svcpack 1\n", "f 10 a\n", "abc"], CHANGED);
    // A stream that ends before its end line: the helper stopped it.
    await refused(["svcpack 1\n", "f 1 a\n", "x"], CHANGED);
    await refused(["svcpack 1\n", "d a\n", "f 1 a/b"], CHANGED);
  });

  it(`refuses more than ${COPY_MAX_ENTRIES} entries`, async () => {
    const lines = Array.from({ length: COPY_MAX_ENTRIES + 1 }, (_, i) => `d d${i}\n`);
    await refused(["svcpack 1\n", ...lines, `end ${COPY_MAX_ENTRIES + 1} 0\n`], `copy: more than ${COPY_MAX_ENTRIES} entries`);
  });

  it(`refuses more than ${COPY_MAX_BYTES} bytes`, async () => {
    await refused(["svcpack 1\n", `f ${COPY_MAX_BYTES + 1} big\n`, "x"], `copy: more than ${COPY_MAX_BYTES} bytes`);
    const half = COPY_MAX_BYTES / 2;
    await refused(["svcpack 1\n", `f ${half} a\n`, Buffer.alloc(half), `f ${half + 1} b\n`, "x"], `copy: more than ${COPY_MAX_BYTES} bytes`);
  });

  it("refuses a stream that is not svcpack 1", async () => {
    for (const parts of [[""], ["svcpack 2\nend 0 0\n"], ["svcpack 1 \nend 0 0\n"], ["svcpack 1"], ["d a\nend 1 0\n"]]) {
      await refused(parts, /^copy: the stream does not start with svcpack 1$/);
    }
  });

  it("refuses a line that is not an entry, and a size that is not plain digits", async () => {
    for (const l of ["x a", "f a", "f 1", "f -1 a", "f +1 a", "f 01 a", "f 1e1 a", "f  1 a", "f 1x a", "D a", "end", "end 0", "end 00 0", "end 0 0 0"]) {
      await refused(["svcpack 1\n", `${l}\n`, "x", "end 1 1\n"], /^copy: a line that is not an entry$/);
    }
    await refused(["svcpack 1\n", "f ", "9".repeat(9000)], /^copy: a line longer than \d+ bytes$/);
  });

  it("refuses an end line that does not match what was read, and bytes after it", async () => {
    await refused(["svcpack 1\nf 1 a\nx", "end 2 1\n"], /^copy: the end line does not match the entries and bytes that were read$/);
    await refused(["svcpack 1\nf 1 a\nx", "end 1 0\n"], /^copy: the end line does not match/);
    await refused(["svcpack 1\nend 0 0\n", "d a\n"], /^copy: the stream has bytes after its end line$/);
    await refused(["svcpack 1\nend 0 0\nx"], /^copy: the stream has bytes after its end line$/);
  });

  it("stops when the source fails, with one line", async () => {
    let sent = false;
    const src = new Readable({
      read() {
        if (sent) return void this.destroy(new Error("the source failed\nsecond line"));
        sent = true;
        this.push("svcpack 1\nd a\nf 3 a/b\nx");
      },
    });
    await refused(src, /^the source failed$/);
  });

  it("never writes through a dest that is there, and leaves it", async () => {
    mkdirSync(dest);
    writeFileSync(join(dest, "keep"), "k");
    const err = await unpackStream(stream("svcpack 1\nend 0 0\n"), dest, GID).then(() => null, (e: unknown) => e as Error);
    expect(err?.message).toMatch(/^copy: /);
    // The console's own error, not a refusal of the stream.
    expect(err).not.toBeInstanceOf(CopyRefusal);
    expect(readFileSync(join(dest, "keep"), "utf8")).toBe("k");
  });
});

describe("packDir: the console's own stream", () => {
  it("round trips byte for byte, and the modes of the folder do not come out", async () => {
    const src = join(tmp, "app");
    const want = oddFolder(src);
    // A setuid file and an open setgid folder: the copy gets the console's modes.
    chmodSync(join(src, "run.sh"), 0o4755);
    chmodSync(join(src, "sub"), 0o2777);
    expect(modeOf(join(src, "run.sh"))).toBe(0o4755);
    const got = await unpackStream(packDir(src), dest, GID);
    expectSame(got, want);
    consoleModes(dest);
    expect(modeOf(join(dest, "run.sh"))).toBe(0o440);
  });

  it("refuses a link and a fifo", async () => {
    const src = join(tmp, "app");
    const fresh = (): void => {
      rmSync(src, { recursive: true, force: true });
      mkdirSync(join(src, "sub"), { recursive: true });
      writeFileSync(join(src, "a.txt"), "a");
    };
    fresh();
    symlinkSync(join(src, "a.txt"), join(src, "sub", "link"));
    await refused(packDir(src), /^copy: a link or special file: "sub\/link"$/);
    fresh();
    symlinkSync("/etc", join(src, "etc"));
    await refused(packDir(src), /^copy: a link or special file: "etc"$/);
    fresh();
    execFileSync("mkfifo", [join(src, "sub", "pipe")]);
    await refused(packDir(src), /^copy: a link or special file: "sub\/pipe"$/);
  });

  it("refuses a name with a control character", async () => {
    const src = join(tmp, "app");
    mkdirSync(src);
    writeFileSync(join(src, "a\nb"), "x");
    await refused(packDir(src), /^copy: a path with a control or hidden character: /);
  });
});

describe("round trip through the helper's svc-pack", () => {
  it("unpacks what the real helper streams, byte for byte, with the console's modes", async () => {
    // The places of the helper's config, all in the test folder; the hook folder (0700) is the
    // test's own, as in helper.test.ts.
    const ws = join(tmp, "workspace");
    const hook = join(tmp, "hook");
    for (const d of [ws, join(tmp, "homes"), join(tmp, "worktrees"), join(tmp, "dtach"), join(tmp, "services"), hook]) mkdirSync(d);
    chmodSync(hook, 0o700);
    const conf = join(tmp, "agent-exec.conf");
    writeFileSync(conf, [
      `DTACH_DIR=${join(tmp, "dtach")}`, "DTACH_BIN=/usr/bin/dtach", `WORKTREE_ROOT=${join(tmp, "worktrees")}`, `WORKSPACE_DIR=${ws}`,
      `AGENT_HOME_ROOT=${join(tmp, "homes")}`, `SERVICES_DIR=${join(tmp, "services")}`, "",
    ].join("\n"));
    const src = join(ws, "app");
    const want = oddFolder(src);
    chmodSync(join(src, "run.sh"), 0o4755);
    chmodSync(join(src, "sub"), 0o2777);

    const helper = spawn(HELPER, ["svc-pack", src], {
      env: { PATH: "/usr/bin:/bin", CHOIBOT_AGENT_EXEC_CONF: conf, CHOIBOT_AGENT_EXEC_TEST: hook } as unknown as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child = helper;
    helper.stderr.on("data", (d) => { stderr += d; });
    const exit = new Promise<number | null>((res) => helper.on("close", (code) => res(code)));
    const got = await unpackStream(helper.stdout, dest, GID);
    expect([await exit, stderr]).toEqual([0, ""]);
    expectSame(got, want);
    consoleModes(dest);
  });
});
