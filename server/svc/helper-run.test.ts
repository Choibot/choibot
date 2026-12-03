// server/svc/helper-run.test.ts — the console's calls of the helper for the services (helper.ts):
// the version of the svc-run verb and the stream of svc-pack. No real sudo and no real helper:
// small scripts in a temp folder stand for both. (helper.test.ts tests the helper's own verbs.)
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSvcHelper, svcHelperArgv, type SvcHelper } from "./helper.js";
import { CopyRefusal, unpackStream } from "./pack.js";

// The folder that holds the temp folder of each test, by its real path.
const TMP_ROOT = realpathSync("/tmp");
let tmp = "";

beforeEach(() => {
  tmp = mkdtempSync(join(TMP_ROOT, "svc-helper-run-"));
});
afterEach(() => {
  // Only the folder that this test made, where it made it.
  expect(dirname(tmp)).toBe(TMP_ROOT);
  expect(basename(tmp).startsWith("svc-helper-run-")).toBe(true);
  rmSync(tmp, { recursive: true, force: true });
});

describe("the helper of strong protection", () => {
  // A stand-in for sudo: it writes its first three arguments down and runs the rest.
  const SUDO = '#!/bin/sh\nprintf \'%s %s %s\\n\' "$1" "$2" "$3" > "$0.args"\nshift 3\nexec "$@"\n';
  let sudo = "";
  const script = (name: string, body: string): string => {
    const p = join(tmp, name);
    writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return p;
  };
  const helperOf = (body: string, o: { versionMs?: number; packMs?: number } = {}): SvcHelper =>
    makeSvcHelper({ sudo, helper: script("helper", body), uid: 1001 }, o);
  const read = (s: Readable): Promise<{ data: string; ended: boolean; error: Error | null }> => new Promise((res) => {
    let data = "";
    let ended = false;
    let error: Error | null = null;
    s.on("data", (b: Buffer) => { data += b.toString("utf8"); });
    s.on("end", () => { ended = true; });
    s.on("error", (e) => { error = e; });
    s.on("close", () => res({ data, ended, error }));
  });
  const alive = (pid: number): boolean => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2)[0] !== "Z";
    } catch { return false; }
  };
  const until = async (pred: () => boolean): Promise<void> => {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
    expect(pred()).toBe(true);
  };

  beforeEach(() => {
    sudo = join(tmp, "sudo");
    writeFileSync(sudo, SUDO, { mode: 0o755 });
  });

  it("builds the call as the agents' account", () => {
    expect(svcHelperArgv({ sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 }, "svc-pack", ["/home/agent/app"]))
      .toEqual(["/usr/bin/sudo", "-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "svc-pack", "/home/agent/app"]);
  });

  it("reads the version of a helper that has the verb", async () => {
    const h = helperOf('[ "$1" = svc-run ] && [ "$2" = --version ] && [ $# = 2 ] && echo "svc-run 1"');
    expect(await h.version()).toBe(1);
    expect(readFileSync(`${sudo}.args`, "utf8")).toBe("-n -u #1001\n");
  });

  it("an old helper, with its unknown-verb line, has no version", async () => {
    // The line and the exit code of the helper before the services: die "unknown verb: $verb".
    const h = helperOf('echo "choibot-agent-exec: unknown verb: $1" >&2\nexit 2');
    expect(await h.version()).toBeNull();
  });

  it("any other answer is no version", async () => {
    expect(await helperOf('echo "svc-run 2"').version()).toBeNull();
    expect(await helperOf('echo "svc-run 1"\necho more').version()).toBeNull();
    expect(await helperOf('echo "svc-run 1"\nexit 3').version()).toBeNull();
    expect(await helperOf("exit 0").version()).toBeNull();
    expect(await helperOf('exec /bin/sleep 30', { versionMs: 200 }).version()).toBeNull();
    expect(await makeSvcHelper({ sudo: join(tmp, "no-such-sudo"), helper: "/x", uid: 1001 }).version()).toBeNull();
  });

  it("gives the stream of the folder, and ends it only after the helper ended well", async () => {
    const h = helperOf('[ "$1" = svc-pack ] || exit 9\nprintf \'svcpack 1\\n\'\nprintf \'dir=%s\\n\' "$2"');
    const got = await read(h.pack("/home/agent/app"));
    expect(got).toEqual({ data: "svcpack 1\ndir=/home/agent/app\n", ended: true, error: null });
  });

  it("a refusal of the helper is an error with its line, and the stream does not end", async () => {
    const h = helperOf('printf \'svcpack 1\\n\'\necho "choibot-agent-exec: svc-pack: a \x1b[31mlink\x1b[0m in the folder" >&2\necho "second line" >&2\nexit 2');
    const got = await read(h.pack("/home/agent/app"));
    expect(got.ended).toBe(false);
    expect(got.error?.message).toBe("choibot-agent-exec: svc-pack: a link in the folder");
    // With no line, the error still says what failed.
    const quiet = await read(helperOf("exit 2").pack("/home/agent/app"));
    expect(quiet.ended).toBe(false);
    expect(quiet.error?.message).toBe("copy: the folder could not be read");
  });

  it("gives the error also to a reader that comes late, and for a path that is no path", async () => {
    const s = helperOf('echo "choibot-agent-exec: svc-pack: refused" >&2\nexit 2').pack("/home/agent/app");
    await new Promise<void>((res) => s.once("close", () => res()));
    const late = async (): Promise<void> => { for await (const _ of s) { /* no data */ } };
    await expect(late()).rejects.toThrow("choibot-agent-exec: svc-pack: refused");
    const bad = helperOf("exit 0").pack("/home/agent/a\0b");
    await expect((async () => { for await (const _ of bad) { /* no data */ } })()).rejects.toThrow("copy: the folder could not be read");
  });

  it("ends a helper that takes too long", async () => {
    const h = helperOf('echo $$ > "$0.pid"\nprintf \'svcpack 1\\n\'\nexec /bin/sleep 60', { packMs: 300 });
    const got = await read(h.pack("/home/agent/app"));
    expect(got.ended).toBe(false);
    expect(got.error?.message).toBe("copy: reading the folder took too long");
    const pid = Number(readFileSync(join(tmp, "helper.pid"), "utf8"));
    await until(() => !alive(pid));
  });

  it("ends the helper when the reader stops", async () => {
    const h = helperOf('echo $$ > "$0.pid"\nprintf \'svcpack 1\\n\'\nexec /bin/sleep 60');
    const s = h.pack("/home/agent/app");
    await new Promise((res) => s.once("data", res));
    const pid = Number(readFileSync(join(tmp, "helper.pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    s.destroy();
    await until(() => !alive(pid));
  });

  it("the unpack of a stream that the helper refused gives the helper's line and writes nothing", async () => {
    const refusing = helperOf('printf \'svcpack 1\\n\'\necho "choibot-agent-exec: svc-pack: not a folder of the workers" >&2\nexit 2');
    const dest = join(tmp, "copy");
    const err = await unpackStream(refusing.pack("/home/agent/app"), dest, process.getgid!()).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CopyRefusal);
    expect((err as Error).message).toBe("choibot-agent-exec: svc-pack: not a folder of the workers");
    expect(existsSync(dest)).toBe(false);
  });
});
