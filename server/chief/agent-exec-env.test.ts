// The env of a start with no value on an argv (w139): env_exec of deploy/choibot-agent-exec and the
// holder (server/agents/headless/holder.sh) give the program exactly their words, or refuse the
// start. bash keeps an entry of its own environment whose name is not a shell name (LC_a.b, which
// sudo's env_check lets through) and gives it to each program: no unset removes it. Next to
// server/chief/agent-exec.test.ts, which is near the public export's limit of the file size.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

const HELPER = fileURLToPath(new URL("../../deploy/choibot-agent-exec", import.meta.url));
const HOLDER = fileURLToPath(new URL("../agents/headless/holder.sh", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "aee-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BAD = { "LC_a.b": "x", "x-y": "z" };
const parse = (raw: string): Record<string, string> =>
  Object.fromEntries(raw.split("\0").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));

// The real env_exec text, under the helper's set -euo pipefail and with its die (exit 2). Its first
// word: fg (a start in the front), bg (in `( … ) &`), or nocompgen (a bash with no compgen).
const harness = join(dir, "env-exec");
const fn = /^env_exec\(\) \{\n[\s\S]*?^\}\n/m.exec(readFileSync(HELPER, "utf8"))![0];
writeFileSync(harness, `set -euo pipefail
ME=choibot-agent-exec
die() { printf '%s: %s\\n' "$ME" "$*" >&2; exit 2; }
${fn}m=$1
shift
case $m in
  fg) env_exec "$@" ;;
  bg) ( env_exec "$@" ) & wait "$!" ;;
  nocompgen) enable -n compgen; env_exec "$@" ;;
esac
`);
const envExec = (mode: string, words: string[], caller: Record<string, string> = {}) => {
  const r = spawnSync("/bin/bash", ["-p", harness, mode, ...words, "--", "/bin/cat", "/proc/self/environ"], {
    env: { PATH: "/usr/bin:/bin", Z: "1", ...caller } as Record<string, string> as NodeJS.ProcessEnv, encoding: "latin1",
  });
  return { code: r.status, env: parse(r.stdout), err: r.stderr };
};

describe("env_exec: the program gets exactly the words, or the start is refused (w139)", () => {
  const WORDS = ["A=1", "B=2", "A=3", "CHOIBOT_AGENT_PASS=p"];
  it.each(["fg", "bg"])("%s: the words, the last one of a name", (mode) => {
    expect(envExec(mode, WORDS)).toEqual({ code: 0, env: { A: "3", B: "2", CHOIBOT_AGENT_PASS: "p" }, err: "" });
  });
  it.each(["fg", "bg"])("%s: an entry of the caller with a name that is not a shell name refuses the start", (mode) => {
    const r = envExec(mode, WORDS, BAD);
    expect([r.code, r.env]).toEqual([2, {}]);
    expect(r.err).toMatch(/the environment of a start is not its list/);
  });
  it.each([["RANDOM=5"], ["FUNCNAME=x"], ["LINENO=3"], ["GROUPS=1"]])("a word that bash changes or drops (%s) refuses the start", (w) => {
    const r = envExec("fg", ["A=1", w]);
    expect([r.code, r.env]).toEqual([2, {}]);
    expect(r.err).toMatch(/is not its list/);
  });
  it("a read-only name and a name of env_exec itself are refused with a line", () => {
    expect(envExec("fg", ["A=1", "UID=1"])).toMatchObject({ code: 2, env: {}, err: expect.stringMatching(/cannot be set \(a read-only name\)/) });
    expect(envExec("fg", ["A=1", "ee_n=1"])).toMatchObject({ code: 2, env: {}, err: expect.stringMatching(/is refused: ee_n/) });
  });
  it("a bash with no compgen refuses the start", () => {
    const r = envExec("nocompgen", ["A=1"]);
    expect([r.code, r.env]).toEqual([2, {}]);
    expect(r.err).toMatch(/is not its list/);
  });
});

describe("holder.sh: the program gets exactly its env file, or the holder ends with 70 before the start (w139)", () => {
  // holder.sh run directly (in its own session: it ends with `kill 0`), with a made-up program that
  // keeps its environ. code: the holder's exit; exit: the exit file (the program's code).
  const read = (f: string, enc: BufferEncoding = "utf8") => (existsSync(f) ? readFileSync(f, enc) : null);
  const runHolder = async (caller: Record<string, string>) => {
    const d = mkdtempSync(join(dir, "h-"));
    spawnSync("mkfifo", [join(d, "in.fifo")]);
    writeFileSync(join(d, "env"), "A=1\0CHOIBOT_AGENT_PASS=p\0CHOIBOT_AGENT_PASS=q\0");
    const prog = join(d, "prog");
    writeFileSync(prog, `#!/bin/sh\ncat /proc/$$/environ > '${d}/got'\n`, { mode: 0o755 });
    const h = spawn("/bin/bash", ["-p", HOLDER, d, prog], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", ...caller } as Record<string, string> as NodeJS.ProcessEnv, detached: true, stdio: ["ignore", "ignore", "pipe"],
    });
    let err = "";
    h.stderr!.on("data", (b: Buffer) => { err += b.toString(); });
    const code = await new Promise<number | null>((res) => h.on("close", (c: number | null) => res(c)));
    const got = read(join(d, "got"), "latin1");
    return { code, exit: read(join(d, "exit"))?.trim() ?? null, pid: existsSync(join(d, "pid")), env: got === null ? null : parse(got), err: err + (read(join(d, "err.log")) ?? "") };
  };
  it("a clean start: the env file, the last one of a name", async () => {
    expect(await runHolder({})).toEqual({ code: 0, exit: "0", pid: true, env: { A: "1", CHOIBOT_AGENT_PASS: "q" }, err: "" });
  });
  it("an entry of the holder's own environment with a name that is not a shell name: exit 70, no pid file, no start", async () => {
    const r = await runHolder(BAD);
    expect([r.code, r.exit, r.pid, r.env]).toEqual([70, null, false, null]);
    expect(r.err).toMatch(/holder: the environment of the program is not its env file/);
  });
});
