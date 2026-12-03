// server/svc/control.ts — the console's hands on its own user manager for the services: the unit
// files, the calls of systemctl and journalctl (through `run`, always with --user) and the cgroup
// files of a unit. It decides nothing: manager.ts holds the rules of who may start what.
//
// The three places (run, unitDir, cgroupRoot) have no default. Only server/index.ts gives the
// real ones; a test gives a fake user manager and temp folders.
import { closeSync, constants as C, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Names } from "../names.mjs";
import { cgroupFor, checkName, cleanText, sliceChain } from "./rules.mjs";
import { SvcError } from "./store.js";
import { unitName } from "./units.js";

export type Run = (cmd: "systemctl" | "journalctl", args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export type UnitState = {
  active: "active" | "activating" | "deactivating" | "inactive" | "failed";
  sub: string;
  result: string;
  restarts: number;
  since?: string;
  exitCode?: number;
  exitSignal?: number;
  enabled: boolean;
  cgroup: string;
};

const SHOW_PROPS = "ActiveState,SubState,Result,NRestarts,ActiveEnterTimestamp,ExecMainCode,ExecMainStatus,UnitFileState,ControlGroup";
export const JOURNAL_MAX_LINES = 50;
export const JOURNAL_MAX_BYTES = 16384;

const bytesOf = (s: string): number => Buffer.byteLength(s, "utf8");

/** One plain line of a tool's error text, at most 200 characters. */
export function firstLine(s: string): string {
  const line = s.split("\n").map((l) => cleanText(l).trim()).find((l) => l !== "") ?? "";
  return line.slice(0, 200);
}

/** The time of a `show` line as ISO text: "@<seconds>", or "Wed 2026-12-02 09:12:00 UTC" (the zone of this process). */
function showTime(v: string): string | undefined {
  const unix = /^@(\d+)$/.exec(v);
  const text = /^\w{3} (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (\S+)$/.exec(v);
  const d = unix ? new Date(Number(unix[1]) * 1000)
    : text ? new Date(`${text[1]}T${text[2]}${text[3] === "UTC" || text[3] === "GMT" ? "Z" : ""}`)
      : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}

function activeOf(v: string): UnitState["active"] {
  if (v === "active" || v === "reloading" || v === "refreshing") return "active";
  if (v === "activating" || v === "deactivating" || v === "failed") return v;
  return "inactive";
}

const wholeOr = (v: string | undefined): number | undefined => (v !== undefined && /^\d+$/.test(v) ? Number(v) : undefined);

/**
 * The user manager refused a step. The message has the first line of its answer and is for the
 * console's log. `line` names the step only: it is all that an answer of a route says, because
 * the words of the user manager can name a path of this server.
 */
export class SvcCtlError extends SvcError {
  readonly line: string;
  constructor(readonly step: string, detail: string) {
    super(500, `the service manager refused (${step}): ${detail}`);
    this.name = "SvcCtlError";
    this.line = `the service manager refused (${step})`;
  }
}

export class SvcCtl {
  readonly n: Readonly<Names>;
  private readonly uid = process.getuid!();

  constructor(private readonly o: { run: Run; unitDir: string; cgroupRoot: string; n: Readonly<Names> }) {
    this.n = o.n;
  }

  private async systemctl(what: string, args: string[]): Promise<string> {
    const r = await this.o.run("systemctl", ["--user", ...args]);
    if (r.code !== 0) throw new SvcCtlError(what, firstLine(r.stderr) || `exit ${r.code}`);
    return r.stdout;
  }

  async show(name: string): Promise<UnitState> {
    const out = await this.systemctl("show", ["show", unitName(name, this.n), "-p", SHOW_PROPS]);
    const p = new Map<string, string>();
    for (const line of out.split("\n")) {
      const eq = line.indexOf("=");
      if (eq > 0) p.set(line.slice(0, eq), line.slice(eq + 1).trim());
    }
    const since = showTime(p.get("ActiveEnterTimestamp") ?? "");
    const mainCode = wholeOr(p.get("ExecMainCode"));
    const mainStatus = wholeOr(p.get("ExecMainStatus"));
    const file = p.get("UnitFileState") ?? "";
    return {
      active: activeOf(p.get("ActiveState") ?? ""),
      sub: cleanText(p.get("SubState") ?? ""),
      result: cleanText(p.get("Result") ?? ""),
      restarts: wholeOr(p.get("NRestarts")) ?? 0,
      ...(since ? { since } : {}),
      // ExecMainCode: 1 = it ended by itself (the status is its exit code); 2 and 3 = a signal ended it.
      ...(mainCode === 1 && mainStatus !== undefined ? { exitCode: mainStatus } : {}),
      ...((mainCode === 2 || mainCode === 3) && mainStatus !== undefined ? { exitSignal: mainStatus } : {}),
      enabled: file === "enabled" || file === "enabled-runtime",
      cgroup: cleanText(p.get("ControlGroup") ?? ""),
    };
  }

  async enableNow(name: string): Promise<void> { await this.systemctl("enable", ["enable", "--now", unitName(name, this.n)]); }
  async disableNow(name: string): Promise<void> { await this.systemctl("disable", ["disable", "--now", unitName(name, this.n)]); }
  async disable(name: string): Promise<void> { await this.systemctl("disable", ["disable", unitName(name, this.n)]); }
  /** A plain stop, for a unit whose file is gone. Only the person's Stop and Remove use it. */
  async stop(name: string): Promise<void> { await this.systemctl("stop", ["stop", unitName(name, this.n)]); }
  async restart(name: string): Promise<void> { await this.systemctl("restart", ["restart", unitName(name, this.n)]); }
  async tryRestart(name: string): Promise<void> { await this.systemctl("try-restart", ["try-restart", unitName(name, this.n)]); }
  /**
   * Takes the failed state and the count of starts of a unit away. The manager refuses it ("not
   * loaded") for a unit that it does not keep in memory: a new one, or one that the person
   * stopped. Such a unit has nothing to reset, so a refusal is not an error. The start that comes
   * after it says what is wrong.
   */
  async resetFailed(name: string): Promise<void> { await this.o.run("systemctl", ["--user", "reset-failed", unitName(name, this.n)]); }
  async daemonReload(): Promise<void> { await this.systemctl("daemon-reload", ["daemon-reload"]); }

  /**
   * The last lines of a unit's journal, as plain text: at most JOURNAL_MAX_LINES lines and
   * JOURNAL_MAX_BYTES bytes (the last lines stay). No line when the journal cannot be read.
   */
  async journal(name: string, n = JOURNAL_MAX_LINES): Promise<string[]> {
    const count = Math.max(1, Math.min(JOURNAL_MAX_LINES, Math.floor(n) || JOURNAL_MAX_LINES));
    const r = await this.o.run("journalctl", ["--user", "-u", unitName(name, this.n), "-n", String(count), "-o", "cat", "--no-pager"]);
    if (r.code !== 0) return [];
    const lines = r.stdout.split("\n").map((l) => cleanText(l));
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const out: string[] = [];
    let left = JOURNAL_MAX_BYTES;
    for (let i = lines.length - 1; i >= 0 && out.length < count; i--) {
      const cost = bytesOf(lines[i]) + 1;
      if (cost > left) {
        // A line longer than all the room: its start, cut on a character.
        if (out.length === 0) out.unshift(Buffer.from(lines[i], "utf8").subarray(0, left - 1).toString("utf8").replace(/\ufffd+$/, ""));
        break;
      }
      left -= cost;
      out.unshift(lines[i]);
    }
    return out;
  }

  /** The cgroup of a service's unit in this account's user manager. */
  cgroup(name: string): string {
    return cgroupFor(this.uid, name, this.n);
  }

  /** The folder of a cgroup under cgroupRoot. Only the cgroup of a service's unit passes. */
  private cgroupDir(cg: string): string {
    const unit = cg.slice(cg.lastIndexOf("/") + 1);
    const name = unit.startsWith(this.n.svcUnitPrefix) && unit.endsWith(".service")
      ? unit.slice(this.n.svcUnitPrefix.length, -".service".length) : "";
    if (checkName(name) !== null || cg !== this.cgroup(name)) throw new Error("services: not the cgroup of a service");
    return join(this.o.cgroupRoot, cg);
  }

  /** True: the cgroup has a process. A cgroup that is gone has none; one that cannot be read counts as true. */
  populated(cg: string): boolean {
    const dir = this.cgroupDir(cg);
    try {
      return /^populated 1$/m.test(readFileSync(join(dir, "cgroup.events"), "utf8"));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return code !== "ENOENT" && code !== "ENOTDIR";
    }
  }

  /** Asks the kernel to end every process of the cgroup. False: the file is not there or the write failed. */
  killCgroup(cg: string): boolean {
    const dir = this.cgroupDir(cg);
    let fd: number;
    try {
      fd = openSync(join(dir, "cgroup.kill"), C.O_WRONLY | C.O_NOFOLLOW);
    } catch {
      return false;
    }
    try {
      writeSync(fd, "1");
      return true;
    } catch {
      return false;
    } finally {
      closeSync(fd);
    }
  }

  private writeFile(file: string, text: string): void {
    mkdirSync(this.o.unitDir, { recursive: true, mode: 0o755 });
    const path = join(this.o.unitDir, file);
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o644 });
      renameSync(tmp, path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  hasUnit(name: string): boolean { return existsSync(join(this.o.unitDir, unitName(name, this.n))); }
  writeUnit(name: string, text: string): void { this.writeFile(unitName(name, this.n), text); }
  removeUnit(name: string): void { rmSync(join(this.o.unitDir, unitName(name, this.n)), { force: true }); }
  /** The slice of all services (<p>-services.slice). */
  writeSlice(text: string): void { this.writeFile(this.n.svcSlice, text); }
  /** The parent of that slice (<p>.slice). */
  writeParentSlice(text: string): void { this.writeFile(sliceChain(this.n.svcSlice)[0], text); }
}
