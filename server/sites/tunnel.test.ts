// server/sites/tunnel.test.ts — the tunnel program: the download and its check, the check before
// each start, the config file to the listener's socket, the arguments, HOME and environment, the
// address, each error kind.
// No real tunnel program and no network: a made-up fetch gives a made-up program (a shell script
// that writes down its arguments and environment and prints an address, or stops, or prints
// nothing). The scope tests start real systemd user scopes with a test unit prefix and stop them.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { probeUserScope, systemEnv } from "../agents/headless/local.js";
import {
  CLOUDFLARED_RELEASES, LOG_MAX, QUICK_TUNNEL_URL, capLog, Tunnel, TunnelError, TUNNEL_ERROR_LINES, releaseFor, tunnelConfig, tunnelUnit,
  type FetchLike, type ProgramRelease, type SystemctlRun, type TunnelOpts,
} from "./tunnel.js";

const scopes = (await probeUserScope({ timeoutMs: 5_000 })).ok;
const PREFIX = "test-sites-tunnel-";
const URL0 = "https://github.com/cloudflare/cloudflared/releases/download/test/cloudflared-linux-amd64";
const URL1 = "https://release-assets.githubusercontent.com/github-production-release-asset/1/cloudflared?sig=x";
const ADDRESS = "https://quick-test-words.trycloudflare.com";

let dir: string, rec: string, sock: string, made: Tunnel[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sites-tunnel-"));
  rec = join(dir, "rec");
  sock = join(dir, "tunnel", "listener.sock");
  made = [];
});
afterEach(async () => {
  for (const t of made) await t.stop();
  rmSync(dir, { recursive: true, force: true });
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

// The made-up program: it writes down its arguments, its environment (as it got it), its folder and
// its pid, then acts as `kind` says.
function program(kind: "ok" | "exit" | "silent" | "chatty" | "own" | "own-refused" | "own-invalid"): Buffer {
  const lines = [
    "#!/bin/sh",
    `mkdir -p '${rec}'`,
    `printf '%s\\n' "$@" > '${rec}/args.txt'`,
    `tr '\\000' '\\n' < /proc/$$/environ > '${rec}/env.txt'`,
    `pwd > '${rec}/cwd.txt'`,
    `echo $$ >> '${rec}/pids.txt'`,
  ];
  if (kind === "ok") lines.push(
    "echo 'ERR failed to request quick Tunnel: Post https://api.trycloudflare.com/tunnel'",
    `echo 'INF |  ${ADDRESS}  |' >&2`,
    "exec sleep 600",
  );
  if (kind === "chatty") lines.push(
    `echo 'INF |  ${ADDRESS}  |' >&2`,
    // 64 KiB a step, each step noted: the log grows far past the test cap.
    "while :; do head -c 65536 /dev/zero | tr '\\000' x; echo; echo x >> '" + rec + "/steps.txt'; sleep 0.02; done",
  );
  if (kind === "exit") lines.push("echo 'ERR no'", "exit 1");
  // The own tunnel: the program reads the token file it was given (it is the console's account).
  const tokenCopy = `for a in "$@"; do [ "$prev" = "--token-file" ] && cat "$a" > '${rec}/token-read.txt'; prev="$a"; done`;
  if (kind === "own") lines.push(
    tokenCopy,
    "echo 'INF Starting tunnel tunnelID=00000000-0000-0000-0000-000000000000' >&2",
    "echo 'INF Registered tunnel connection connIndex=0 connection=x event=0 ip=192.0.2.1 location=test protocol=quic' >&2",
    "exec sleep 600",
  );
  if (kind === "own-refused") lines.push(
    "echo 'ERR Register tunnel error from server side error=\"Unauthorized: Failed to get tunnel\" connIndex=0' >&2",
    "exec sleep 600",
  );
  if (kind === "own-invalid") lines.push("echo 'Provided Tunnel token is not valid.' >&2", "exit 1");
  if (kind === "silent") lines.push("exec sleep 600");
  return Buffer.from(`${lines.join("\n")}\n`);
}

const releaseOf = (bytes: Buffer): ProgramRelease => ({ version: "test", arch: "amd64", url: URL0, sha256: sha(bytes), size: bytes.length });

// A made-up fetch: each address gives an answer; every call is noted.
function fakeFetch(routes: Record<string, () => Response | Promise<Response>>): { fetch: FetchLike; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fetch: async (url) => {
      calls.push(url);
      const r = routes[url];
      if (!r) throw new Error(`no route ${url}`);
      return r();
    },
  };
}
const redirectThenBody = (body: Buffer) => ({
  [URL0]: () => new Response(null, { status: 302, headers: { location: URL1 } }),
  [URL1]: () => new Response(new Uint8Array(body), { status: 200, headers: { "content-length": String(body.length) } }),
});

const mk = (o: Partial<TunnelOpts> & { bytes?: Buffer }): Tunnel => {
  const bytes = o.bytes ?? program("ok");
  const t = new Tunnel({
    sitesDir: dir, release: releaseOf(bytes), unitPrefix: PREFIX, fetch: fakeFetch(redirectThenBody(bytes)).fetch,
    portStart: async () => "1024\n", ...o,
  });
  made.push(t);
  return t;
};

async function kindOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (err) {
    expect(err).toBeInstanceOf(TunnelError);
    const e = err as TunnelError;
    expect(e.line).toBe(TUNNEL_ERROR_LINES[e.kind]);
    return e.kind;
  }
}
const binNames = () => (existsSync(join(dir, "bin")) ? readdirSync(join(dir, "bin")) : []);
const mode = (p: string) => statSync(p).mode & 0o777;

describe("the program file", () => {
  it("the fixed release of each server type", () => {
    expect(releaseFor("x64")).toBe(CLOUDFLARED_RELEASES.amd64);
    expect(releaseFor("arm64")).toBe(CLOUDFLARED_RELEASES.arm64);
    expect(CLOUDFLARED_RELEASES.amd64).toEqual({
      version: "2026.11.2", arch: "amd64", size: 40334417,
      url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-amd64",
      sha256: "56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf",
    });
    expect(CLOUDFLARED_RELEASES.arm64).toEqual({
      version: "2026.11.2", arch: "arm64", size: 37820665,
      url: "https://github.com/cloudflare/cloudflared/releases/download/2026.11.2/cloudflared-linux-arm64",
      sha256: "04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281",
    });
  });

  it("another server type: the arch error, before any download", async () => {
    const { fetch, calls } = fakeFetch({});
    for (const arch of ["ia32", "arm", "ppc64", "s390x"]) {
      const t = new Tunnel({ sitesDir: dir, arch, fetch, unitPrefix: PREFIX });
      expect(await kindOf(t.ensureProgram())).toBe("arch");
      expect(await kindOf(t.start({ socket: sock }))).toBe("arch");
    }
    expect(calls).toEqual([]);
    expect(TUNNEL_ERROR_LINES.arch).toBe("This server type is not supported.");
  });

  it("the download: through the maker's redirect, checked, 0700 in a 0700 folder; a good file is used as it is", async () => {
    const bytes = program("ok");
    const f = fakeFetch(redirectThenBody(bytes));
    const t = mk({ bytes, fetch: f.fetch });
    const file = await t.ensureProgram();
    expect(file).toBe(join(dir, "bin", "cloudflared-test-amd64"));
    expect(readFileSync(file)).toEqual(bytes);
    expect(mode(file)).toBe(0o700);
    expect(mode(join(dir, "bin"))).toBe(0o700);
    expect(f.calls).toEqual([URL0, URL1]);
    expect(await t.ensureProgram()).toBe(file);
    expect(f.calls).toHaveLength(2);
    expect(binNames()).toEqual(["cloudflared-test-amd64"]);
  });

  it("a download with a wrong SHA-256 is refused and deleted", async () => {
    const good = program("ok");
    const bad = Buffer.from(good);
    bad[bad.length - 2] ^= 1;
    const t = mk({ bytes: good, fetch: fakeFetch(redirectThenBody(bad)).fetch });
    expect(await kindOf(t.ensureProgram())).toBe("check");
    expect(binNames()).toEqual([]);
  });

  it("a file there with a wrong SHA-256 is deleted and downloaded again", async () => {
    const bytes = program("ok");
    const t = mk({ bytes });
    await t.ensureProgram();
    appendFileSync(t.programPath(), "x");
    const f = fakeFetch(redirectThenBody(bytes));
    const again = mk({ bytes, fetch: f.fetch });
    await again.ensureProgram();
    expect(readFileSync(t.programPath())).toEqual(bytes);
    expect(f.calls).toHaveLength(2);
  });

  it("download errors: a status, a fetch error, another host, too large, too many redirects, the time limit", async () => {
    const bytes = program("ok");
    const big = Buffer.concat([bytes, Buffer.from("more")]);
    const cases: Record<string, () => Response | Promise<Response>>[] = [
      { [URL0]: () => new Response("no", { status: 404 }) },
      { [URL0]: () => { throw new Error("network down"); } },
      { [URL0]: () => new Response(null, { status: 302, headers: { location: "https://downloads.example.com/cloudflared" } }) },
      { [URL0]: () => new Response(null, { status: 302, headers: { location: "http://release-assets.githubusercontent.com/x" } }) },
      { [URL0]: () => new Response(new Uint8Array(big), { status: 200, headers: { "content-length": String(big.length) } }) },
      // No length given: the body is counted.
      { [URL0]: () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(big)); c.close(); } }), { status: 200 }) },
      { [URL0]: () => new Response(null, { status: 302, headers: { location: URL0 } }) },
    ];
    for (const routes of cases) {
      const f = fakeFetch(routes);
      expect(await kindOf(mk({ bytes, fetch: f.fetch }).ensureProgram())).toBe("download");
      expect(f.calls.every((u) => u.startsWith("https://github.com/"))).toBe(true);
      expect(binNames()).toEqual([]);
    }
    // The time limit: a fetch that waits until the signal ends it.
    const slow: FetchLike = (_url, init) => new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason)));
    expect(await kindOf(mk({ bytes, fetch: slow, downloadTimeoutMs: 50 }).ensureProgram())).toBe("download");
    expect(binNames()).toEqual([]);
    expect(TUNNEL_ERROR_LINES.download).toBe("The download failed.");
  });

  it("the unit name comes from the sites data folder", () => {
    expect(tunnelUnit(dir)).toMatch(/^sites-tunnel-[0-9a-f]{12}\.scope$/);
    expect(tunnelUnit(`${dir}/`)).toBe(tunnelUnit(dir));
    expect(tunnelUnit(join(dir, "other"))).not.toBe(tunnelUnit(dir));
    expect(tunnelUnit(dir, PREFIX).startsWith(PREFIX)).toBe(true);
    expect(() => tunnelUnit(dir, "a b")).toThrow();
  });

  it("a start with no program file: the check error", async () => {
    expect(await kindOf(mk({}).start({ socket: sock }))).toBe("check");
  });

  it("the config file: one ingress rule to the socket, the path JSON-quoted; a path with a line break or not absolute is refused", async () => {
    expect(tunnelConfig("/data/sites/tunnel/listener.sock")).toBe('ingress:\n  - service: "unix:/data/sites/tunnel/listener.sock"\n');
    expect(tunnelConfig('/data/a "b"\\c/listener.sock')).toBe('ingress:\n  - service: "unix:/data/a \\"b\\"\\\\c/listener.sock"\n');
    // Printable ASCII only: no line break of any kind, no other control or non-ASCII character.
    for (const bad of ["/data/a\nb/listener.sock", "/data/a\rb/listener.sock", "tunnel/listener.sock", "", "/data/\0/x.sock",
      "/data/a\u2028b/listener.sock", "/data/a\u0085b/listener.sock", "/data/a\tb/listener.sock", "/data/a\u007fb/listener.sock", "/data/é/listener.sock"]) {
      expect(() => tunnelConfig(bad), JSON.stringify(bad)).toThrow();
    }
    // A start with such a path: refused before the program's check or any file.
    const t = mk({});
    await t.ensureProgram();
    await expect(t.start({ socket: "/data/a\nb.sock" })).rejects.toThrow();
    await expect(t.start({ socket: "listener.sock" })).rejects.toThrow();
    await expect(t.start({ socket: "/data/a\u2028b.sock" })).rejects.toThrow();
    expect(existsSync(t.paths.config)).toBe(false);
    // The --url of a quick tunnel: a port below 1024 on loopback.
    expect(QUICK_TUNNEL_URL).toBe("http://127.0.0.1:9");
  });
});

describe("the log cap", () => {
  it("a log over the cap is cut to empty; at or under the cap, a link or no file: no change", async () => {
    expect(LOG_MAX).toBe(1 << 20);
    const f = join(dir, "tunnel.log");
    expect(await capLog(f, 10)).toBe(false);
    writeFileSync(f, "x".repeat(10));
    expect(await capLog(f, 10)).toBe(false);
    expect(statSync(f).size).toBe(10);
    writeFileSync(f, "x".repeat(11));
    expect(await capLog(f, 10)).toBe(true);
    expect(statSync(f).size).toBe(0);
    const other = join(dir, "other");
    writeFileSync(other, "y".repeat(100));
    symlinkSync(other, join(dir, "link.log"));
    expect(await capLog(join(dir, "link.log"), 10)).toBe(false);
    expect(statSync(other).size).toBe(100);
  });
});

describe("the port of --url (ip_unprivileged_port_start)", () => {
  it("9 or lower: the start is refused, before the program's check and any file; 10, 1024 or no file: the start goes on", async () => {
    expect(new URL(QUICK_TUNNEL_URL).port).toBe("9");
    expect(TUNNEL_ERROR_LINES.port).toBe("This server lets any account use port 9.");
    const calls: string[][] = [];
    const systemctl: SystemctlRun = async (args) => { calls.push(args); return { code: 3, stdout: "inactive\n" }; };
    for (const value of ["0\n", "9\n", "9"]) {
      const t = mk({ portStart: async () => value, systemctl });
      await t.ensureProgram();
      expect(await kindOf(t.start({ socket: sock })), value).toBe("port");
      expect(existsSync(t.paths.config)).toBe(false);
    }
    expect(calls).toEqual([]);
    // Accepted: the start goes on to the program's check (no program file here: the check error).
    const accepted: (() => Promise<string>)[] = [
      async () => "10\n", async () => "1024\n", async () => { throw Object.assign(new Error("no file"), { code: "ENOENT" }); },
    ];
    for (const portStart of accepted) {
      rmSync(join(dir, "bin"), { recursive: true, force: true });
      expect(await kindOf(mk({ portStart, systemctl }).start({ socket: sock }))).toBe("check");
    }
  });
});

describe("the old unit: gone only when systemctl says so", () => {
  const fake = (answer: Awaited<ReturnType<SystemctlRun>> | "throw") => {
    const calls: string[][] = [];
    const systemctl: SystemctlRun = async (args) => {
      calls.push(args);
      if (args[0] === "stop") return { code: 0, stdout: "" };
      if (answer === "throw") throw new Error("spawn systemctl ENOENT");
      return answer;
    };
    return { calls, systemctl };
  };

  it("inactive or unknown: gone; stop() is true", async () => {
    for (const answer of [{ code: 3, stdout: "inactive\n" }, { code: 4, stdout: "inactive\n" }, { code: 3, stdout: "unknown\n" }]) {
      const f = fake(answer);
      const t = mk({ systemctl: f.systemctl });
      expect(await t.active(), JSON.stringify(answer)).toBe(false);
      expect(await t.stop(), JSON.stringify(answer)).toBe(true);
      expect(f.calls.slice(-2)).toEqual([["stop", t.unit], ["is-active", t.unit]]);
    }
  });

  it("an error, no answer, or another state: not known to be gone; stop() is false", async () => {
    const answers: (Awaited<ReturnType<SystemctlRun>> | "throw")[] = [
      null, "throw", { code: 0, stdout: "active\n" }, { code: 0, stdout: "deactivating\n" }, { code: 3, stdout: "failed\n" },
      { code: 1, stdout: "" }, { code: 3, stdout: "" },
    ];
    for (const answer of answers) {
      const f = fake(answer);
      const t = mk({ systemctl: f.systemctl, stopWaitMs: 200 });
      expect(await t.active(), JSON.stringify(answer)).toBe(true);
      const t0 = Date.now();
      expect(await t.stop(), JSON.stringify(answer)).toBe(false);
      // No answer: no wait; a unit that is there: the wait, then false.
      expect(Date.now() - t0).toBeLessThan(2_000);
    }
  });
});

describe.skipIf(!scopes)("a start in a systemd user scope (a made-up program)", () => {
  it("the address; the fixed config file, HOME and environment; the log; stop", async () => {
    const t = mk({ bytes: program("ok") });
    await t.ensureProgram();
    expect(await t.start({ socket: sock })).toBe(ADDRESS);
    expect(t.address()).toBe(ADDRESS);
    expect(await t.active()).toBe(true);
    const p = t.paths;
    const args = readFileSync(join(rec, "args.txt"), "utf8").trim().split("\n");
    expect(args).toEqual([
      "tunnel", "--no-autoupdate", "--config", p.config, "--metrics", "127.0.0.1:0", "--grace-period", "2s", "--url", "http://127.0.0.1:9",
    ]);
    // The program refuses --unix-socket next to --url: the socket is in the config file.
    expect(args.some((a) => a.includes("unix"))).toBe(false);
    expect(p.config).toBe(join(dir, "tunnel", "config.yml"));
    expect(readFileSync(p.config, "utf8")).toBe(`ingress:\n  - service: "unix:${sock}"\n`);
    expect(mode(p.config)).toBe(0o600);
    expect(mode(p.dir)).toBe(0o700);
    expect(mode(p.home)).toBe(0o700);
    expect(readdirSync(p.home)).toEqual([]);
    expect(readFileSync(join(rec, "cwd.txt"), "utf8").trim()).toBe(p.home);
    expect(mode(p.log)).toBe(0o600);
    expect(readFileSync(p.log, "utf8")).toContain(ADDRESS);
    // The environment: systemEnv() and HOME; nothing else (INVOCATION_ID is systemd's own).
    const env = Object.fromEntries(readFileSync(join(rec, "env.txt"), "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    delete env.INVOCATION_ID;
    expect(env).toEqual({ ...systemEnv(), HOME: p.home });
    expect(await t.stop()).toBe(true);
    expect(await t.active()).toBe(false);
    expect(t.address()).toBeNull();
  });

  it("the check runs again before each start: a file changed between two starts is refused and deleted", async () => {
    const t = mk({ bytes: program("ok") });
    await t.ensureProgram();
    await t.start({ socket: sock });
    await t.stop();
    appendFileSync(t.programPath(), "\n# changed\n");
    expect(await kindOf(t.start({ socket: sock }))).toBe("check");
    expect(existsSync(t.programPath())).toBe(false);
    expect(await t.active()).toBe(false);
  });

  it("a start stops the scope that an earlier console started (a restart)", async () => {
    const bytes = program("ok");
    const first = mk({ bytes });
    await first.ensureProgram();
    await first.start({ socket: sock });
    const firstPid = Number(readFileSync(join(rec, "pids.txt"), "utf8").trim());
    const second = mk({ bytes });
    expect(second.unit).toBe(first.unit);
    await second.start({ socket: sock });
    expect(() => process.kill(firstPid, 0)).toThrow();
    expect(readFileSync(join(rec, "pids.txt"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("the log while the program runs: open for append, cut when it passes the cap; no check after stop", async () => {
    const t = mk({ bytes: program("chatty"), logMax: 256 * 1024, logCheckMs: 50 });
    await t.ensureProgram();
    await t.start({ socket: sock });
    const steps = () => (existsSync(join(rec, "steps.txt")) ? readFileSync(join(rec, "steps.txt"), "utf8").split("\n").length - 1 : 0);
    let max = 0;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 50));
      max = Math.max(max, statSync(t.paths.log).size);
    }
    // Far more was written than the cap; the file never held much more than the cap.
    expect(steps() * 65537).toBeGreaterThan(1024 * 1024);
    expect(max).toBeLessThan(768 * 1024);
    // O_APPEND: after a cut the program writes from the start of the file, not after a hole.
    const head = readFileSync(t.paths.log).subarray(0, 16);
    expect(head.includes(0)).toBe(false);
    await t.stop();
    const size = statSync(t.paths.log).size;
    writeFileSync(t.paths.log, "y".repeat(300 * 1024));
    await new Promise((r) => setTimeout(r, 200));
    expect(statSync(t.paths.log).size).toBe(300 * 1024);
    expect(size).toBeGreaterThanOrEqual(0);
  });

  it("the own tunnel: run --token-file, no --url; the token only in its file; connected; stop", async () => {
    const token = Buffer.from(JSON.stringify({ a: "account", t: "tunnel", s: "secret" })).toString("base64");
    const tokenFile = join(dir, "tunnel", "token");
    mkdirSync(join(dir, "tunnel"), { recursive: true, mode: 0o700 });
    writeFileSync(tokenFile, token, { mode: 0o600 });
    // No port check in this mode: a port start of 9 does not stop it.
    const u = mk({ bytes: program("own"), portStart: async () => "9\n" });
    await u.ensureProgram();
    expect(await u.startOwn({ socket: sock, tokenFile })).toBeUndefined();
    expect(u.connected()).toBe(true);
    expect(u.address()).toBeNull();
    const p = u.paths;
    const args = readFileSync(join(rec, "args.txt"), "utf8").trim().split("\n");
    expect(args).toEqual([
      "tunnel", "--no-autoupdate", "--config", p.config, "--metrics", "127.0.0.1:0", "--grace-period", "2s", "run", "--token-file", tokenFile,
    ]);
    expect(readFileSync(join(rec, "token-read.txt"), "utf8")).toBe(token);
    expect(readFileSync(p.config, "utf8")).toBe(`ingress:\n  - service: "unix:${sock}"\n`);
    const envText = readFileSync(join(rec, "env.txt"), "utf8");
    expect(envText).not.toContain(token);
    expect(envText).not.toMatch(/TUNNEL_TOKEN/);
    const env = Object.fromEntries(envText.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    delete env.INVOCATION_ID;
    expect(env).toEqual({ ...systemEnv(), HOME: p.home });
    expect(readFileSync(p.log, "utf8")).not.toContain(token);
    expect(await u.stop()).toBe(true);
    expect(u.connected()).toBe(false);
    // A start of the quick mode after it: one mode at a time (the same unit).
    const t = mk({ bytes: program("ok") });
    await t.ensureProgram();
    expect(t.unit).toBe(u.unit);
    expect(await t.start({ socket: sock })).toBe(ADDRESS);
    expect(t.connected()).toBe(false);
    await expect(t.startOwn({ socket: sock, tokenFile: "token" })).rejects.toThrow();
    await expect(t.startOwn({ socket: sock, tokenFile: "/data/a\nb" })).rejects.toThrow();
  });

  it("the own tunnel refused: Unauthorized (a retry loop) or a token that does not parse (an exit): the token error; no answer: no-answer", async () => {
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "x", { mode: 0o600 });
    expect(TUNNEL_ERROR_LINES.token).toBe("Cloudflare did not accept this token.");
    expect(TUNNEL_ERROR_LINES["no-answer"]).toBe("No answer from Cloudflare in 30 seconds.");
    for (const kind of ["own-refused", "own-invalid", "exit"] as const) {
      const t = mk({ bytes: program(kind) });
      await t.ensureProgram();
      expect(await kindOf(t.startOwn({ socket: sock, tokenFile })), kind).toBe("token");
      expect(await t.active()).toBe(false);
      expect(t.connected()).toBe(false);
      rmSync(join(dir, "bin"), { recursive: true, force: true });
    }
    const t = mk({ bytes: program("silent"), addressTimeoutMs: 1_000 });
    await t.ensureProgram();
    expect(await kindOf(t.startOwn({ socket: sock, tokenFile }))).toBe("no-answer");
    expect(await t.active()).toBe(false);
  });

  it("the own tunnel stops by itself after it connected: onExit; connected() is false", async () => {
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "x", { mode: 0o600 });
    let exits = 0;
    const t = mk({ bytes: program("own"), onExit: () => { exits += 1; } });
    await t.ensureProgram();
    await t.startOwn({ socket: sock, tokenFile });
    process.kill(Number(readFileSync(join(rec, "pids.txt"), "utf8").trim()), "SIGTERM");
    for (let i = 0; i < 50 && exits === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(1);
    expect(t.connected()).toBe(false);
  });

  it("the program stops at its start: the exit error; the unit is gone", async () => {
    const t = mk({ bytes: program("exit") });
    await t.ensureProgram();
    expect(await kindOf(t.start({ socket: sock }))).toBe("exit");
    expect(await t.active()).toBe(false);
    expect(t.address()).toBeNull();
  });

  it("no address in time: the timeout error; the unit is stopped", async () => {
    const t = mk({ bytes: program("silent"), addressTimeoutMs: 1_000 });
    await t.ensureProgram();
    expect(await kindOf(t.start({ socket: sock }))).toBe("timeout");
    expect(await t.active()).toBe(false);
    expect(TUNNEL_ERROR_LINES.timeout).toBe("No test link came in 30 seconds.");
  });

  it("the program stops by itself after its start: onExit, no address", async () => {
    let exits = 0;
    const t = mk({ bytes: program("ok"), onExit: () => { exits += 1; } });
    await t.ensureProgram();
    await t.start({ socket: sock });
    process.kill(Number(readFileSync(join(rec, "pids.txt"), "utf8").trim()), "SIGTERM");
    for (let i = 0; i < 50 && exits === 0; i++) await new Promise((r) => setTimeout(r, 50));
    expect(exits).toBe(1);
    expect(t.address()).toBeNull();
    // stop() itself never calls onExit.
    const u = mk({ bytes: program("ok"), onExit: () => { exits += 1; } });
    await u.start({ socket: sock });
    await u.stop();
    await new Promise((r) => setTimeout(r, 200));
    expect(exits).toBe(1);
  });
});

it("the made-up program's file is written as given", () => {
  writeFileSync(join(dir, "x"), program("ok"));
  expect(readFileSync(join(dir, "x"), "utf8")).toContain("exec sleep 600");
});
