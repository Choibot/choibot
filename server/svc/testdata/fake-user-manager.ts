// server/svc/testdata/fake-user-manager.ts — a user manager for the tests of the services: it
// stands for `systemctl --user` and `journalctl --user` behind the `run` seam of SvcCtl. No real
// unit and no real process: the state of each unit is in memory, "enabled" is the link in
// <unitDir>/default.target.wants (as the real tool makes it), and the cgroup files of a unit are
// plain files under a temp cgroupRoot.
//
// What it models: enable / disable (with --now), start, stop, restart, try-restart, reset-failed,
// daemon-reload, show; Restart=always with the start limit (5 starts in 10 minutes, the 6th is
// refused and the unit is "failed"); a reboot (every enabled unit starts); processes that stay
// after a stop. Each call is in `calls`, without the --user word.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Names } from "../../names.mjs";
import type { Run } from "../control.js";
import { cgroupFor } from "../rules.mjs";

const LIMIT_BURST = 5;
const LIMIT_MS = 600_000;

type Unit = {
  active: "active" | "activating" | "deactivating" | "inactive" | "failed";
  sub: string;
  result: string;
  restarts: number;
  since: number | null;
  mainCode: number;
  mainStatus: number;
  /** The times of the starts that count for the start limit. */
  starts: number[];
  /** A restart that waits (RestartSec) until settle(). */
  pending: boolean;
  /** The cgroup has a process. */
  procs: boolean;
  /** What a stop leaves: nothing, processes that cgroup.kill ends, or processes that stay. */
  stays: "no" | "until-kill" | "always";
};

type Out = { code: number; stdout: string; stderr: string };
const ok = (stdout = ""): Out => ({ code: 0, stdout, stderr: "" });
const no = (stderr: string): Out => ({ code: 1, stdout: "", stderr: `${stderr}\n` });

export class FakeUserManager {
  /** Every call, in order: "enable --now choibot-svc-web.service", "daemon-reload", "journalctl -u …". */
  readonly calls: string[] = [];
  /** Runs after a `show` made its answer and before the caller gets it. */
  onShow: ((unit: string) => void) | null = null;
  /** A verb that fails once: "enable" → the next enable answers exit 1. */
  failNext: string | null = null;
  /** A verb that gives its answer too late once: the manager does the work, and the caller gets exit 1 (wire.ts RUN_MS). */
  lateNext: string | null = null;
  private readonly units = new Map<string, Unit>();
  /** The unit files as the manager read them at the last daemon-reload. */
  private loaded = new Map<string, string>();
  private readonly journals = new Map<string, string[]>();
  private clock: () => number;

  constructor(private readonly o: { unitDir: string; cgroupRoot: string; n: Readonly<Names>; uid: number; now?: () => number }) {
    this.clock = o.now ?? Date.now;
  }

  // ---- the seam ----

  readonly run: Run = async (cmd, args) => {
    if (args[0] !== "--user") throw new Error(`fake user manager: ${cmd} without --user`);
    const rest = args.slice(1);
    if (cmd === "journalctl") {
      this.calls.push(`journalctl ${rest.join(" ")}`);
      return this.journalctl(rest);
    }
    this.calls.push(rest.join(" "));
    const out = this.systemctl(rest);
    if (rest[0] === "show") this.onShow?.(rest[1]);
    if (this.lateNext === rest[0]) {
      this.lateNext = null;
      return no(`Command failed: systemctl --user ${rest.join(" ")}`);
    }
    return out;
  };

  // ---- what a test does to the units ----

  /** The unit name of a service. */
  unit(name: string): string {
    return `${this.o.n.svcUnitPrefix}${name}.service`;
  }

  /** The main process of a running unit ends by itself. With hold, the restart waits until settle(). */
  crash(name: string, how: { code?: number; signal?: number; oom?: boolean; hold?: boolean } = {}): void {
    const unit = this.unit(name);
    const u = this.get(unit);
    if (u.active !== "active") throw new Error(`fake user manager: ${unit} does not run`);
    if (how.signal !== undefined || how.oom) {
      u.mainCode = 2;
      u.mainStatus = how.signal ?? 9;
      u.result = how.oom ? "oom-kill" : "signal";
    } else {
      u.mainCode = 1;
      u.mainStatus = how.code ?? 1;
      u.result = u.mainStatus === 0 ? "success" : "exit-code";
    }
    this.setProcs(unit, u, false);
    // Restart=always: the manager plans a restart for each end that is not a stop.
    u.active = "activating";
    u.sub = "auto-restart";
    u.since = null;
    u.restarts += 1;
    u.pending = true;
    if (!how.hold) this.settle();
  }

  /** The planned restarts run now. */
  settle(): void {
    for (const [unit, u] of this.units) {
      if (!u.pending) continue;
      u.pending = false;
      this.startUnit(unit, u);
    }
  }

  /** A restart of the server: all run state is gone, then every enabled unit starts. */
  reboot(): void {
    this.units.clear();
    rmSync(this.o.cgroupRoot, { recursive: true, force: true });
    this.reload();
    for (const unit of this.loaded.keys()) if (this.enabled(unit)) this.startUnit(unit, this.get(unit));
  }

  /** What the next stop of this unit leaves in its cgroup. */
  leave(name: string, stays: Unit["stays"]): void {
    this.get(this.unit(name)).stays = stays;
  }

  /** The 1 s after a write to cgroup.kill: the kernel ends the processes that it can end. */
  tick(): void {
    for (const [unit, u] of this.units) {
      if (!u.procs) continue;
      const file = join(this.cgroupDir(unit), "cgroup.kill");
      if (!existsSync(file) || readFileSync(file, "utf8").trim() !== "1") continue;
      writeFileSync(file, "");
      if (u.stays !== "always" && u.active !== "active") this.setProcs(unit, u, false);
    }
  }

  /** True: something wrote to cgroup.kill of this unit and tick() did not read it yet. */
  killAsked(name: string): boolean {
    const file = join(this.cgroupDir(this.unit(name)), "cgroup.kill");
    return existsSync(file) && readFileSync(file, "utf8").trim() === "1";
  }

  setJournal(name: string, lines: string[]): void {
    this.journals.set(this.unit(name), lines);
  }

  /** The starts that count for the start limit now. */
  startCount(name: string): number {
    return this.window(this.get(this.unit(name))).length;
  }

  state(name: string): { active: Unit["active"]; sub: string; enabled: boolean; populated: boolean } {
    const unit = this.unit(name);
    const u = this.get(unit);
    return { active: u.active, sub: u.sub, enabled: this.enabled(unit), populated: u.procs };
  }

  /** The calls of one verb: verbs("disable") gives each "disable …" line. */
  verbs(verb: string): string[] {
    return this.calls.filter((c) => c === verb || c.startsWith(`${verb} `));
  }

  // ---- the model ----

  private get(unit: string): Unit {
    let u = this.units.get(unit);
    if (!u) {
      u = { active: "inactive", sub: "dead", result: "success", restarts: 0, since: null, mainCode: 0, mainStatus: 0, starts: [], pending: false, procs: false, stays: "no" };
      this.units.set(unit, u);
    }
    return u;
  }

  private window(u: Unit): number[] {
    const now = this.clock();
    return u.starts.filter((t) => t > now - LIMIT_MS);
  }

  private cgroupDir(unit: string): string {
    const name = unit.slice(this.o.n.svcUnitPrefix.length, -".service".length);
    return join(this.o.cgroupRoot, cgroupFor(this.o.uid, name, this.o.n));
  }

  private setProcs(unit: string, u: Unit, on: boolean): void {
    u.procs = on;
    const dir = this.cgroupDir(unit);
    if (!on) {
      // An empty cgroup of a unit that is down goes away.
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cgroup.events"), "populated 1\nfrozen 0\n");
    if (!existsSync(join(dir, "cgroup.kill"))) writeFileSync(join(dir, "cgroup.kill"), "");
  }

  private file(unit: string): string {
    return join(this.o.unitDir, unit);
  }

  private wants(unit: string): string {
    return join(this.o.unitDir, "default.target.wants", unit);
  }

  private enabled(unit: string): boolean {
    // The link itself, not what it names: a link stays "enabled" when its unit file is gone.
    try {
      lstatSync(this.wants(unit));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The real manager keeps a unit in memory only while something needs it: it runs or is failed, it
   * has processes, or it is enabled. It drops each other unit (also its count of starts), and
   * reset-failed does not load one: it answers "not loaded".
   */
  private inMemory(unit: string, u: Unit): boolean {
    return u.active !== "inactive" || u.procs || this.enabled(unit);
  }

  private reload(): void {
    this.loaded = new Map();
    if (!existsSync(this.o.unitDir)) return;
    for (const f of readdirSync(this.o.unitDir)) {
      if (f.endsWith(".service") || f.endsWith(".slice")) this.loaded.set(f, readFileSync(this.file(f), "utf8"));
    }
  }

  /** True: the manager has the text that is on disk now. */
  private fresh(unit: string): boolean {
    return existsSync(this.file(unit)) && this.loaded.get(unit) === readFileSync(this.file(unit), "utf8");
  }

  private startUnit(unit: string, u: Unit): boolean {
    const now = this.clock();
    if (this.window(u).length >= LIMIT_BURST) {
      // The start limit: the result of the last end stays, but for a clean end.
      if (u.result === "success") u.result = "start-limit-hit";
      u.active = "failed";
      u.sub = "failed";
      u.since = null;
      u.pending = false;
      return false;
    }
    u.starts = [...this.window(u), now];
    u.active = "active";
    u.sub = "running";
    u.result = "success";
    u.since = now;
    u.pending = false;
    this.setProcs(unit, u, true);
    return true;
  }

  private stopUnit(unit: string, u: Unit): void {
    u.pending = false;
    if (u.active === "active" || u.active === "activating" || u.active === "deactivating") {
      u.active = "inactive";
      u.sub = "dead";
      u.since = null;
      if (u.stays === "no") this.setProcs(unit, u, false);
    }
  }

  private systemctl(a: string[]): Out {
    const verb = a[0];
    if (this.failNext === verb) {
      this.failNext = null;
      return no(`Failed to ${verb} unit: a test fault`);
    }
    if (verb === "daemon-reload" && a.length === 1) {
      this.reload();
      return ok();
    }
    if (verb === "show" && a.length === 4 && a[2] === "-p") return ok(this.show(a[1], a[3].split(",")));
    const now = a[1] === "--now";
    const unit = a[now ? 2 : 1];
    if (a.length !== (now ? 3 : 2) || !unit?.startsWith(this.o.n.svcUnitPrefix) || !unit.endsWith(".service")) {
      throw new Error(`fake user manager: unknown call: systemctl --user ${a.join(" ")}`);
    }
    const u = this.get(unit);
    switch (verb) {
      case "enable": {
        if (!existsSync(this.file(unit))) return no(`Failed to enable unit: Unit file ${unit} does not exist.`);
        mkdirSync(join(this.o.unitDir, "default.target.wants"), { recursive: true });
        if (!this.enabled(unit)) symlinkSync(this.file(unit), this.wants(unit));
        if (!now) return ok();
        return this.startCall(unit, u);
      }
      case "disable": {
        if (!existsSync(this.file(unit))) return no(`Failed to disable unit: Unit file ${unit} does not exist.`);
        rmSync(this.wants(unit), { force: true });
        if (now) this.stopUnit(unit, u);
        return ok();
      }
      case "start": return now ? this.unknown(a) : this.startCall(unit, u);
      case "stop": {
        if (now) return this.unknown(a);
        this.stopUnit(unit, u);
        return ok();
      }
      case "restart": {
        if (now) return this.unknown(a);
        this.stopUnit(unit, u);
        return this.startCall(unit, u, true);
      }
      case "try-restart": {
        if (now) return this.unknown(a);
        if (u.active !== "active" && u.active !== "activating") return ok();
        this.stopUnit(unit, u);
        return this.startCall(unit, u, true);
      }
      case "reset-failed": {
        if (now) return this.unknown(a);
        const there = this.inMemory(unit, u);
        u.starts = [];
        u.restarts = 0;
        if (!there) return no(`Failed to reset failed state of unit ${unit}: Unit ${unit} not loaded.`);
        if (u.active === "failed") {
          u.active = "inactive";
          u.sub = "dead";
          u.result = "success";
        }
        return ok();
      }
      default: return this.unknown(a);
    }
  }

  private unknown(a: string[]): never {
    throw new Error(`fake user manager: unknown call: systemctl --user ${a.join(" ")}`);
  }

  /** A start that a call asks for. A unit that runs stays as it is (but for a restart). */
  private startCall(unit: string, u: Unit, again = false): Out {
    if (!this.fresh(unit)) return no(`Failed to start ${unit}: the unit file changed on disk: daemon-reload first`);
    if (u.active === "active" && !again) return ok();
    if (u.active === "inactive" || u.active === "failed") u.restarts = 0;
    if (this.startUnit(unit, u)) return ok();
    return no(`Job for ${unit} failed: start request repeated too quickly.`);
  }

  private show(unit: string, props: string[]): string {
    const u = this.get(unit);
    const stamp = u.since === null ? "" : `@${Math.floor(u.since / 1000)}`;
    const all: Record<string, string> = {
      ActiveState: u.active, SubState: u.sub, Result: u.result, NRestarts: String(u.restarts),
      ActiveEnterTimestamp: stamp, ExecMainCode: String(u.mainCode), ExecMainStatus: String(u.mainStatus),
      UnitFileState: !existsSync(this.file(unit)) ? "" : this.enabled(unit) ? "enabled" : "disabled",
      ControlGroup: u.active === "active" ? cgroupFor(this.o.uid, unit.slice(this.o.n.svcUnitPrefix.length, -".service".length), this.o.n) : "",
    };
    return props.map((p) => {
      if (!(p in all)) throw new Error(`fake user manager: unknown property ${p}`);
      return `${p}=${all[p]}\n`;
    }).join("");
  }

  private journalctl(a: string[]): Out {
    // journalctl --user -u <unit> -n <count> -o cat --no-pager
    if (a.length !== 7 || a[0] !== "-u" || a[2] !== "-n" || !/^\d+$/.test(a[3]) || a[4] !== "-o" || a[5] !== "cat" || a[6] !== "--no-pager") {
      throw new Error(`fake user manager: unknown call: journalctl --user ${a.join(" ")}`);
    }
    const lines = (this.journals.get(a[1]) ?? []).slice(-Number(a[3]));
    return ok(lines.map((l) => `${l}\n`).join(""));
  }
}
