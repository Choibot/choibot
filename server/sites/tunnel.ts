// server/sites/tunnel.ts — the tunnel program of the share links (spec item 4d): one fixed version
// of cloudflared, its quick tunnel to the share listener (listener.ts), the test link's address.
//
// The program file: <sites data>/bin/cloudflared-<version>-<arch> (folder 0700, file 0700). The
// console downloads it from the maker's release page (redirects to the maker's release hosts only,
// a size cap, a time limit) and checks its SHA-256 against the value in this file: after the
// download, and again before each start. A file that fails the check is deleted. No terminal step.
//
// A start: the program runs as the console's account in its own systemd user scope, with a fixed
// environment (systemEnv() and HOME, nothing else: no secret of the console, no token):
//   systemd-run --user --scope --quiet --collect --unit=<unit> -p TimeoutStopSec=10 --
//     <program> tunnel --no-autoupdate --config <sites data>/tunnel/config.yml
//     --metrics 127.0.0.1:0 --grace-period 2s --url http://127.0.0.1:9
// The visitors go to the share listener's socket file (listener.ts), by the one ingress rule of the
// config file that the console writes (tunnelConfig, 0600, new at each start):
//   ingress:
//     - service: "unix:<sites data>/tunnel/listener.sock"
// cloudflared reads the ingress rules of its config file before --url, and they win over it; a
// quick tunnel still needs --url to start (QUICK_TUNNEL_URL). The console passes its file by its
// full path and never writes in ~/.cloudflared; HOME is an empty folder of the console
// (<sites data>/tunnel/home, 0700). The output goes to <sites data>/tunnel/tunnel.log (0600, new at
// each start); the console reads the address of the test link there. The unit name comes from the
// sites data folder: one per console, so a console start first stops the old one. The unit is gone
// only when systemctl says "inactive" or "unknown"; an error or no answer counts as still there.
// Before each start: /proc/sys/net/ipv4/ip_unprivileged_port_start. At 9 or lower any account can
// bind the port of --url, so the start is refused. No such file (not Linux): the start goes on.
//
// The own tunnel (spec item 5): the person's tunnel of their Cloudflare account, by its token.
//   <program> tunnel --no-autoupdate --config <config.yml> --metrics 127.0.0.1:0 --grace-period 2s
//     run --token-file <sites data>/tunnel/token
// The token is read by the program from its file (0600, in the 0700 folder; domain.ts writes it):
// never on the command line or in the environment. No --url and no port check: the visitors come by
// the routes of the person's tunnel (the dashboard's Service URL is the listener's socket; the
// config file's rule to the same socket applies until the program gets those routes). The console
// waits for the line "Registered tunnel connection" in the log. One mode at a time: a start of one
// mode stops the other (one unit).
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, openSync } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { sysBin, systemEnv } from "../agents/headless/local.js";
import { socketPathOk } from "./listener.js";

const run = promisify(execFile);

export const CLOUDFLARED_VERSION = "2026.11.2";
export type TunnelArch = "amd64" | "arm64";
export type ProgramRelease = { version: string; arch: TunnelArch; url: string; sha256: string; size: number };
const RELEASE_BASE = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`;
export const CLOUDFLARED_RELEASES: Readonly<Record<TunnelArch, ProgramRelease>> = Object.freeze({
  amd64: {
    version: CLOUDFLARED_VERSION, arch: "amd64", url: `${RELEASE_BASE}/cloudflared-linux-amd64`,
    sha256: "56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf", size: 40334417,
  },
  arm64: {
    version: CLOUDFLARED_VERSION, arch: "arm64", url: `${RELEASE_BASE}/cloudflared-linux-arm64`,
    sha256: "04a7b7f08bce85d56b26ffe1fdbfbb21a074495a363d16f0783c40e25b5c5281", size: 37820665,
  },
});
// The maker's release page and the hosts that it sends the download to.
export const RELEASE_HOSTS: ReadonlySet<string> = new Set(["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"]);
const MAX_REDIRECTS = 5;

// A quick tunnel starts only with --url; the config file's ingress rule wins over it, so no visitor
// goes there. Port 9 is below 1024: no agent can bind it, so if the rule were ever ignored, nothing
// of an agent gets the visitors.
export const QUICK_TUNNEL_URL = "http://127.0.0.1:9";
const QUICK_TUNNEL_PORT = Number(new URL(QUICK_TUNNEL_URL).port);
// The first port that any account can bind (Linux).
export const PORT_START_FILE = "/proc/sys/net/ipv4/ip_unprivileged_port_start";

// The config file of a start: one ingress rule, to the share listener's socket. The value is
// JSON-quoted (a JSON string is a YAML double-quoted string). A path that is not absolute, or that
// has a character outside printable ASCII (listener.ts socketPathOk), is refused.
export function tunnelConfig(socket: string): string {
  if (!socketPathOk(socket)) throw new Error("the socket: an absolute path of printable ASCII");
  return `ingress:\n  - service: ${JSON.stringify(`unix:${socket}`)}\n`;
}

export const DOWNLOAD_TIMEOUT_MS = 120_000;
export const ADDRESS_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 20_000;
// After `systemctl stop`: how long stop() waits for the unit to be gone.
export const STOP_WAIT_MS = 3_000;
// The states of `systemctl is-active` that say the unit is gone.
const GONE_STATES: ReadonlySet<string> = new Set(["inactive", "unknown"]);
// The address of a quick tunnel in the program's output. "api" is the name of the service that
// gives the address (it shows in an error line), never a test link.
const ADDRESS_RE = /https:\/\/([a-z0-9-]+)\.trycloudflare\.com/g;
// The own tunnel: connected; refused by Cloudflare (a retry loop on "Unauthorized"; an exit on a token
// that does not parse).
const REGISTERED_RE = /Registered tunnel connection/;
const REFUSED_RE = /\bUnauthorized\b|token is not valid/;
const LOG_READ_MAX = 1 << 20;
// The program's log: at most this size; a bigger file is cut to empty (the program writes at the
// end: the file is open with O_APPEND). The check runs at this interval while the program runs.
export const LOG_MAX = 1 << 20;
export const LOG_CHECK_MS = 5_000;

export type TunnelErrorKind = "download" | "check" | "exit" | "timeout" | "arch" | "old-unit" | "port" | "token" | "no-answer";
// The line that a person reads after SHARING_DID_NOT_START (part 2 shows both).
export const SHARING_DID_NOT_START = "Sharing did not start.";
export const TUNNEL_ERROR_LINES: Readonly<Record<TunnelErrorKind, string>> = Object.freeze({
  download: "The download failed.",
  check: "The file did not match its check.",
  exit: "The program stopped at its start.",
  timeout: "No test link came in 30 seconds.",
  arch: "This server type is not supported.",
  // The tunnel unit of the last run was not known to be gone at the console start (sharing.ts).
  "old-unit": "The old tunnel did not stop.",
  port: "This server lets any account use port 9.",
  // The own tunnel: the program stopped or Cloudflare refused the token; no connection in time.
  token: "Cloudflare did not accept this token.",
  "no-answer": "No answer from Cloudflare in 30 seconds.",
});

export class TunnelError extends Error {
  readonly line: string;
  // detail: for the console's log only, never for the page.
  constructor(readonly kind: TunnelErrorKind, detail?: string) {
    super(detail ? `${kind}: ${detail}` : kind);
    this.line = TUNNEL_ERROR_LINES[kind];
  }
}

// The release of this server type: x64 -> amd64, arm64 -> arm64; any other: not supported.
export function releaseFor(arch: string = process.arch): ProgramRelease {
  if (arch === "x64") return CLOUDFLARED_RELEASES.amd64;
  if (arch === "arm64") return CLOUDFLARED_RELEASES.arm64;
  throw new TunnelError("arch", arch);
}

// The systemd scope of this console's tunnel: from the sites data folder.
export const DEFAULT_TUNNEL_UNIT_PREFIX = "sites-tunnel-";
export function tunnelUnit(sitesDir: string, prefix: string = DEFAULT_TUNNEL_UNIT_PREFIX): string {
  if (!/^[A-Za-z0-9_-]*$/.test(prefix)) throw new Error(`bad unit prefix ${JSON.stringify(prefix)}`);
  return `${prefix}${createHash("sha256").update(resolve(sitesDir)).digest("hex").slice(0, 12)}.scope`;
}

export type FetchLike = (url: string, init: { redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

// `systemctl --user <args>`: its exit code and output; null: no answer (no program, a time limit).
export type SystemctlRun = (args: string[]) => Promise<{ code: number; stdout: string } | null>;
const systemctlRun: SystemctlRun = async (args) => {
  try {
    const r = await run(sysBin("systemctl"), ["--user", ...args], { env: systemEnv(), timeout: STOP_TIMEOUT_MS });
    return { code: 0, stdout: r.stdout };
  } catch (err) {
    const e = err as { code?: unknown; killed?: unknown; stdout?: unknown };
    if (typeof e.code !== "number" || e.killed === true) return null;
    return { code: e.code, stdout: typeof e.stdout === "string" ? e.stdout : "" };
  }
};

export type TunnelOpts = {
  sitesDir: string;
  fetch?: FetchLike;
  arch?: string;
  // Tests: a made-up program in place of the fixed release.
  release?: ProgramRelease;
  downloadTimeoutMs?: number;
  addressTimeoutMs?: number;
  unitPrefix?: string;
  // The program stopped by itself after its start (never after stop()).
  onExit?: () => void;
  // Tests: a made-up systemctl, a made-up PORT_START_FILE reader, a shorter wait in stop().
  systemctl?: SystemctlRun;
  portStart?: () => Promise<string>;
  stopWaitMs?: number;
  // The log cap and the interval of its check (tests).
  logMax?: number;
  logCheckMs?: number;
};

const code = (err: unknown): string => (err as NodeJS.ErrnoException | undefined)?.code ?? "error";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Tunnel {
  readonly unit: string;
  readonly sitesDir: string;
  private readonly fetch: FetchLike;
  private readonly systemctl: SystemctlRun;
  private addr: string | null = null;
  // The own tunnel is connected (memory only).
  private own = false;
  private gen = 0;
  private logTimer: NodeJS.Timeout | null = null;

  constructor(private readonly o: TunnelOpts) {
    this.sitesDir = resolve(o.sitesDir);
    this.unit = tunnelUnit(this.sitesDir, o.unitPrefix);
    this.fetch = o.fetch ?? ((url, init) => fetch(url, init));
    this.systemctl = o.systemctl ?? systemctlRun;
  }

  private release(): ProgramRelease { return this.o.release ?? releaseFor(this.o.arch); }

  get paths() {
    const dir = join(this.sitesDir, "tunnel");
    return { bin: join(this.sitesDir, "bin"), dir, config: join(dir, "config.yml"), home: join(dir, "home"), log: join(dir, "tunnel.log") };
  }

  programPath(): string {
    const r = this.release();
    return join(this.paths.bin, `cloudflared-${r.version}-${r.arch}`);
  }

  // The address of the running quick tunnel (memory only), or null.
  address(): string | null { return this.addr; }

  // The own tunnel is connected (memory only).
  connected(): boolean { return this.own; }

  // The program file, checked; downloaded when it is missing or does not match its check.
  async ensureProgram(): Promise<string> {
    const rel = this.release();
    const file = this.programPath();
    await mkdir(this.paths.bin, { recursive: true, mode: 0o700 });
    await chmod(this.paths.bin, 0o700);
    if (await fileMatches(file, rel.sha256)) {
      await chmod(file, 0o700);
      return file;
    }
    const tmp = join(this.paths.bin, `.cloudflared-${rel.version}-${rel.arch}.tmp-${randomBytes(6).toString("hex")}`);
    try {
      await this.download(rel, tmp);
      await chmod(tmp, 0o700);
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
    return file;
  }

  private async download(rel: ProgramRelease, tmp: string): Promise<void> {
    const signal = AbortSignal.timeout(this.o.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS);
    let res: Response | null = null;
    try {
      let url = rel.url;
      for (let hop = 0; ; hop++) {
        const u = new URL(url);
        if (u.protocol !== "https:" || !RELEASE_HOSTS.has(u.hostname) || u.port !== "" || u.username !== "" || u.password !== "") {
          throw new TunnelError("download", `a host that is not the maker's: ${u.hostname}`);
        }
        res = await this.fetch(url, { redirect: "manual", signal });
        if (![301, 302, 303, 307, 308].includes(res.status)) break;
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc || hop >= MAX_REDIRECTS) throw new TunnelError("download", "a redirect with no end");
        url = new URL(loc, url).href;
      }
      if (res.status !== 200 || !res.body) throw new TunnelError("download", `status ${res.status}`);
      const len = res.headers.get("content-length");
      if (len !== null && Number(len) > rel.size) throw new TunnelError("download", "larger than the release");
      const hash = createHash("sha256");
      let n = 0;
      const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.byteLength;
          if (n > rel.size) {
            await reader.cancel().catch(() => {});
            throw new TunnelError("download", "larger than the release");
          }
          hash.update(value);
          await fh.write(value);
        }
      } finally {
        await fh.close();
      }
      if (n !== rel.size || hash.digest("hex") !== rel.sha256) throw new TunnelError("check");
    } catch (err) {
      await res?.body?.cancel().catch(() => {});
      if (err instanceof TunnelError) throw err;
      throw new TunnelError("download", err instanceof Error ? err.message : String(err));
    }
  }

  // The tunnel to the share listener's socket file; resolves with the test link's address.
  async start(o: { socket: string }): Promise<string> {
    const config = tunnelConfig(o.socket);
    this.release();
    await this.portCheck();
    return this.launch(config, ["--url", QUICK_TUNNEL_URL], async (log) => {
      const found = await addressIn(log);
      return found ? { done: found } : null;
    }, "timeout", (found) => { this.addr = found; });
  }

  // The own tunnel, by the token in `tokenFile` (an absolute path of printable ASCII). Resolves when
  // the program says it is connected; TunnelError "token" when it stops or Cloudflare refuses the
  // token, "no-answer" after ADDRESS_TIMEOUT_MS.
  async startOwn(o: { socket: string; tokenFile: string }): Promise<void> {
    const config = tunnelConfig(o.socket);
    if (!socketPathOk(o.tokenFile)) throw new Error("the token file: an absolute path of printable ASCII");
    this.release();
    await this.launch(config, ["run", "--token-file", o.tokenFile], async (log) => {
      const text = await logText(log);
      if (REFUSED_RE.test(text)) return { refused: true };
      return REGISTERED_RE.test(text) ? { done: true } : null;
    }, "no-answer", () => { this.own = true; }, "token");
  }

  // The start of either mode: the check of the program file, the old unit stops, the files, the
  // program in its scope, then `seen` on the log until it has the result or the time is out.
  private async launch<T>(
    config: string, modeArgs: string[], seen: (log: string) => Promise<{ done: T } | { refused: true } | null>,
    late: TunnelErrorKind, ok: (found: T) => void, exitKind: TunnelErrorKind = "exit",
  ): Promise<T> {
    const rel = this.release();
    const program = this.programPath();
    // The program is started by its path: the file is checked by its SHA-256 just before the start;
    // only the console's account can write its 0700 folder.
    if (!(await fileMatches(program, rel.sha256))) throw new TunnelError("check");
    await this.stop();
    const gen = ++this.gen;
    const p = this.paths;
    await mkdir(p.dir, { recursive: true, mode: 0o700 });
    await chmod(p.dir, 0o700);
    await rm(p.config, { force: true });
    await writeFile(p.config, config, { mode: 0o600, flag: "wx" });
    await rm(p.home, { recursive: true, force: true });
    await mkdir(p.home, { mode: 0o700 });
    await rm(p.log, { force: true });
    const fd = openSync(p.log, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    let child: ChildProcess;
    let exited = false;
    try {
      child = spawn(sysBin("systemd-run"), [
        "--user", "--scope", "--quiet", "--collect", `--unit=${this.unit}`, "-p", "TimeoutStopSec=10", "--",
        program, "tunnel", "--no-autoupdate", "--config", p.config,
        // cloudflared always opens this loopback port; any local account can read the test link's
        // host name there (never the key: every path needs it).
        "--metrics", "127.0.0.1:0",
        "--grace-period", "2s", ...modeArgs,
      ], { cwd: p.home, env: { ...systemEnv(), HOME: p.home }, stdio: ["ignore", fd, fd] });
    } finally {
      closeSync(fd);
    }
    child.on("error", () => { exited = true; });
    child.on("exit", () => {
      exited = true;
      if (gen === this.gen) this.stopLogCap();
      // A program that stops by itself after its start: the link is gone.
      if (gen === this.gen && (this.addr !== null || this.own)) {
        this.addr = null;
        this.own = false;
        this.o.onExit?.();
      }
    });
    child.unref();

    const deadline = Date.now() + (this.o.addressTimeoutMs ?? ADDRESS_TIMEOUT_MS);
    for (;;) {
      const r = await seen(p.log);
      if (r && "refused" in r) {
        await this.stop();
        throw new TunnelError(exitKind, "refused");
      }
      if (r && !exited) {
        ok(r.done);
        // From here the log has a cap (before, the start reads its first part).
        this.startLogCap(gen);
        return r.done;
      }
      if (exited) {
        await this.stop();
        throw new TunnelError(exitKind);
      }
      if (Date.now() >= deadline) {
        await this.stop();
        throw new TunnelError(late);
      }
      await sleep(100);
    }
  }

  // While the program of start `gen` runs: its log is cut when it passes the cap.
  private startLogCap(gen: number): void {
    this.stopLogCap();
    const t = setInterval(() => {
      if (gen !== this.gen) return;
      void capLog(this.paths.log, this.o.logMax ?? LOG_MAX).catch(() => {});
    }, this.o.logCheckMs ?? LOG_CHECK_MS);
    t.unref();
    this.logTimer = t;
  }

  private stopLogCap(): void {
    if (this.logTimer) clearInterval(this.logTimer);
    this.logTimer = null;
  }

  // Any account can bind the port of --url: refused. The file cannot be read: the start goes on.
  private async portCheck(): Promise<void> {
    let text: string;
    try {
      text = (await (this.o.portStart ?? (() => readFile(PORT_START_FILE, "utf8")))()).trim();
    } catch {
      return;
    }
    if (/^\d+$/.test(text) && Number(text) <= QUICK_TUNNEL_PORT) throw new TunnelError("port", `${PORT_START_FILE} is ${text}`);
  }

  // Stops the scope of this console's tunnel (also one that a console before a restart started).
  // True only when systemctl says the unit is gone; false when it is still there after the wait,
  // or when systemctl gives no answer.
  async stop(): Promise<boolean> {
    this.gen += 1;
    this.addr = null;
    this.own = false;
    this.stopLogCap();
    await this.call(["stop", this.unit]);
    const deadline = Date.now() + (this.o.stopWaitMs ?? STOP_WAIT_MS);
    for (;;) {
      const state = await this.unitState();
      if (state === "gone") return true;
      if (state === null || Date.now() >= deadline) return false;
      await sleep(100);
    }
  }

  // The unit is not known to be gone: any state but inactive or unknown, an error, no answer.
  async active(): Promise<boolean> {
    return (await this.unitState()) !== "gone";
  }

  // "gone": systemctl is-active says inactive or unknown; "there": another state; null: no answer.
  private async unitState(): Promise<"gone" | "there" | null> {
    const r = await this.call(["is-active", this.unit]);
    if (!r) return null;
    return r.code !== 0 && GONE_STATES.has(r.stdout.trim()) ? "gone" : "there";
  }

  private async call(args: string[]): Promise<{ code: number; stdout: string } | null> {
    try {
      return await this.systemctl(args);
    } catch {
      return null;
    }
  }
}

// The file is a regular file (not a link) whose SHA-256 is `sha256`. A file that is not: deleted.
async function fileMatches(file: string, sha256: string): Promise<boolean> {
  try {
    const st = await lstat(file);
    if (!st.isFile()) {
      await rm(file, { recursive: true, force: true });
      return false;
    }
  } catch (err) {
    if (code(err) === "ENOENT") return false;
    throw err;
  }
  const fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let digest: string;
  try {
    const hash = createHash("sha256");
    for await (const chunk of fh.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    digest = hash.digest("hex");
  } finally {
    await fh.close();
  }
  if (digest === sha256) return true;
  await rm(file, { force: true });
  return false;
}

// A log file bigger than `max` is cut to empty. A missing file is no error. True when it was cut.
export async function capLog(file: string, max: number): Promise<boolean> {
  let size: number;
  try {
    const st = await lstat(file);
    if (!st.isFile()) return false;
    size = st.size;
  } catch (err) {
    if (code(err) === "ENOENT") return false;
    throw err;
  }
  if (size <= max) return false;
  await truncate(file, 0);
  return true;
}

// The start of the log (LOG_READ_MAX), or "" when there is none yet.
async function logText(log: string): Promise<string> {
  try {
    const buf = await readFile(log);
    return buf.subarray(0, LOG_READ_MAX).toString("utf8");
  } catch (err) {
    if (code(err) === "ENOENT") return "";
    throw err;
  }
}

// The first address of a test link in the log, or null.
async function addressIn(log: string): Promise<string | null> {
  const text = await logText(log);
  for (const m of text.matchAll(ADDRESS_RE)) if (m[1] !== "api") return m[0];
  return null;
}
