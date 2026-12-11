// server/svc/manager.ts — the life of a service. The rules of this file:
//
// - Only a press of the person (start, startAgain, and the update that start is) enables, starts
//   or resets a unit. The console's own start (boot) and the watcher only disable.
// - "Stopped" is the person's Stop and nothing else: the record says it before the unit stops,
//   and a stopped or failed service stays down after a restart of the server (its unit is
//   disabled).
// - A failure makes one Queue ticket for the episode; the next press of the person closes it.
// - Every press and the watcher's step for a service run inside the lock of its name, and read
//   the record and the unit again inside it.
//
// The words of an agent in a ticket are plain text (rules.mjs cleanText); no log line is in one.
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CONSOLE_AGENT_ID } from "../chief/deploy/ticket.js";
import { onChain } from "../chief/files.js";
import type { NewItem, QueueStore } from "../chief/queue/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import type { SvcCtl, UnitState } from "./control.js";
import type { SvcHelper } from "./helper.js";
import { packDir } from "./pack.js";
import { checkName, cleanText, MAX_SERVICES, SVC_RUN_VERSION } from "./rules.mjs";
import { PROPOSAL_ID_RE, SvcError, type Proposal, type SvcRecord, type SvcStore } from "./store.js";
import {
  failedTitle, reasonLine, SERVICE_CLOSED, SERVICE_REPO, startTitle, TICKET_LIST_MAX, type FailedInfo, type ServiceTicketInfo,
} from "./ticket.js";
import { renderParentSlice, renderServiceUnit, renderServicesSlice, type BasicRun, type StrongRun } from "./units.js";

export type { SvcHelper } from "./helper.js";

export type SvcView = {
  name: string;
  state: "running" | "starting" | "stopped" | "failed" | "still-running";
  since?: string;
  restarts: number;
  /** Running or starting, but the last update is not complete: the program can be the old one. */
  unfinished?: true;
  failed?: FailedInfo & { at?: string };
  stoppedAt?: string;
  memoryMb: number;
  argv: string[];
  dataDir: string;
};
export type ProposalView = { id: string; name: string; ticketId: string; update: boolean };

/**
 * What a widget with `"service": "<name>"` in its meta.json gets (spec section 9): to its refresh
 * script on stdin under the key `service`, or as its data.json. "waiting": a proposal of the name
 * waits for the person; "none": no service and no proposal of that name. The log lines are plain
 * text (cleaned), at most 50 lines and 16384 bytes.
 */
export type SvcSnapshot = {
  name: string;
  state: SvcView["state"] | "waiting" | "none";
  since?: string;
  restarts: number;
  lastExit?: { at?: string; reason: "exit" | "signal" | "oom"; code?: number };
  /** When the person approved the program that the service runs (the start or the last update). */
  approvedAt?: string;
  log: string[];
};

/** Who asks for a restart that is not the person's press on the Server page. */
export type RestartBy = "widget" | { agentId: string };
/**
 * "too-soon": an agent's second restart of the service in AGENT_RESTART_MS. "unfinished": the last
 * update is not complete; only the person's Restart on the Server page completes it.
 */
export type RestartResult = "restarted" | "no-service" | "not-running" | "unfinished" | "too-soon" | "error";

export const RESTART_ERR = {
  "no-service": "no such service",
  "not-running": "the service does not run; only the person starts it, on the Server page",
  unfinished: "the last update of the service is not complete; the person restarts it on the Server page",
  "too-soon": "an agent restarts a service at most once in 10 minutes",
  error: "the user manager did not restart the service",
} as const;
/** The answer of a route to a RestartResult: the one map for the widget's and the agent's route. */
export function restartReply(r: RestartResult): { status: number; body: { ok: true } | { error: string } } {
  if (r === "restarted") return { status: 200, body: { ok: true } };
  const status = r === "no-service" ? 404 : r === "not-running" || r === "unfinished" ? 409 : r === "too-soon" ? 429 : 500;
  return { status, body: { error: RESTART_ERR[r] } };
}

export type ProposeInput = {
  name: string;
  /** The folder of the agent to copy. */
  dir: string;
  about: string;
  argv: string[];
  settings: Record<string, string>;
  memoryMb?: number;
  update: boolean;
};

/**
 * A press that the state does not allow (status 409). CHANGED: the proposal is not the one the
 * person saw. NEEDS_UPDATE: the helper of the server is older than the services. FULL: the cap
 * of services. STILL_RUNS: processes of the service stay after its end. NO_FILES: its copy is gone.
 * STATE: the service is not in a state for this press.
 */
export class SvcRefused extends SvcError {
  constructor(readonly code: "CHANGED" | "NEEDS_UPDATE" | "FULL" | "STILL_RUNS" | "NO_FILES" | "STATE", message: string) {
    super(409, message);
    this.name = "SvcRefused";
  }
}

export type SvcManagerOpts = {
  store: SvcStore;
  ctl: SvcCtl;
  queue: QueueStore;
  /** null = basic protection: the console reads the folder and the unit runs the program itself. */
  helper: SvcHelper | null;
  units: { strong: StrongRun | null; basic: BasicRun | null };
  slice: { memMb: number; cpuPercent: number };
  /** The folder that holds the data folder of each service (<dataRoot>/<name>). Remove keeps it. */
  dataRoot: string;
  /** The title of an agent, for the ticket of its proposal. "": it has none. */
  agentTitle?: (agentId: string) => Promise<string>;
  now?: () => Date;
  /** The wait after the console asked the kernel to end the processes of a cgroup. */
  wait?: (ms: number) => Promise<void>;
  /** The time between two looks of the watcher; 0 = no timer (a test calls watch()). */
  watchMs?: number;
  log?: (s: string) => void;
};

const WATCH_MS = 30_000;
const KILL_WAIT_MS = 1000;
const VERSION_AGAIN_MS = 10_000;
const STILL_RUNS = "processes of the service still run; stop it first";
/** An agent gets one restart of a service in this time (spec section 9, decision D2). */
export const AGENT_RESTART_MS = 10 * 60_000;

const isOpen = (i: QueueItem): boolean => i.status === "open" || i.status === "snoozed";
const isUp = (u: UnitState): boolean => u.active === "active" || u.active === "activating" || u.active === "deactivating";
const noSuch = (): SvcError => new SvcError(404, "no such service");
/** A unit that the manager gave no answer for: it shows as down. */
const DOWN: UnitState = { active: "inactive", sub: "dead", result: "", restarts: 0, enabled: false, cgroup: "" };
const errLine = (e: unknown): string => cleanText(e instanceof Error ? e.message : String(e)).slice(0, 200);

/**
 * Why a failed unit failed. A unit of a service restarts after each end, so it is "failed" only
 * when the manager gave the restarts up: the start limit, but for the two results below.
 */
function failureOf(u: UnitState): FailedInfo {
  if (u.result === "oom-kill") return { reason: "oom" };
  if (u.result === "start-limit-hit" || u.restarts >= 4) return { reason: "start-limit" };
  if (u.result === "exit-code" && u.exitCode !== undefined) return { reason: "exit", code: u.exitCode };
  if ((u.result === "signal" || u.result === "core-dump") && u.exitSignal !== undefined) return { reason: "signal", code: u.exitSignal };
  return { reason: "down" };
}

/** How the program of a unit ended the last time, when the user manager or the record knows it. */
function lastExitOf(u: UnitState, failed: SvcRecord["failed"]): SvcSnapshot["lastExit"] | undefined {
  const at = failed?.at ? { at: failed.at } : {};
  if (u.result === "oom-kill") return { ...at, reason: "oom" };
  if (u.exitCode !== undefined && u.exitCode !== 0) return { ...at, reason: "exit", code: u.exitCode };
  if (u.exitSignal !== undefined) return { ...at, reason: "signal", code: u.exitSignal };
  if (failed && (failed.reason === "oom" || failed.reason === "exit" || failed.reason === "signal")) {
    return { ...at, reason: failed.reason, ...(failed.code !== undefined ? { code: failed.code } : {}) };
  }
  return undefined;
}

export class SvcManager {
  private timer: ReturnType<typeof setInterval> | null = null;
  private watching = false;
  private helperOk = false;
  private helperAgainAt = 0;
  /** The time of the last agent restart of each service (in memory). */
  private readonly agentRestarts = new Map<string, number>();

  constructor(private readonly o: SvcManagerOpts) {}

  private iso(): string { return (this.o.now?.() ?? new Date()).toISOString(); }
  private log(s: string): void { (this.o.log ?? ((t) => console.warn(t)))(`[services] ${s}`); }
  private dataDir(name: string): string { return join(this.o.dataRoot, name); }
  private hasCopy(name: string): boolean { return existsSync(join(this.o.store.root, name, "files")); }

  // The order of the two locks: all before name; never name before all. (A press takes only the
  // lock of its name; propose takes only "all"; the ticket check of boot takes "all", and then a
  // name.)

  /** One at a time for a service: every press, and the watcher's step. */
  private withLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    return onChain(`svc:${this.o.store.root}:${name}`, fn);
  }

  /** One add at a time, so two copies are never read together and the caps hold. */
  private withAll<T>(fn: () => Promise<T>): Promise<T> {
    return onChain(`svc-all:${this.o.store.root}`, fn);
  }

  private need(name: string): SvcRecord {
    const r = checkName(name) === null ? this.o.store.record(name) : null;
    if (!r) throw noSuch();
    return r;
  }

  private unitText(r: SvcRecord): string {
    const strong = this.o.helper !== null;
    return renderServiceUnit({
      name: r.name, memoryMb: r.memoryMb, n: this.o.ctl.n,
      strong: strong ? this.o.units.strong : null, basic: strong ? null : this.o.units.basic,
    });
  }

  /**
   * True: strong protection with a helper that is older than the services. A good answer holds
   * for the life of the console; a bad one for a short time (a press asks again at once).
   */
  private async needsUpdate(press = false): Promise<boolean> {
    const { helper } = this.o;
    if (!helper || this.helperOk) return false;
    if (!press && Date.now() < this.helperAgainAt) return true;
    let v: number | null = null;
    try {
      v = await helper.version();
    } catch { /* no answer is no version */ }
    if (v === SVC_RUN_VERSION) {
      this.helperOk = true;
      return false;
    }
    this.helperAgainAt = Date.now() + VERSION_AGAIN_MS;
    return true;
  }

  private async refuseOldHelper(): Promise<void> {
    if (await this.needsUpdate(true)) throw new SvcRefused("NEEDS_UPDATE", "the server needs an update before it can run services");
  }

  // ---- the Queue tickets ----

  private item(title: string, service: ServiceTicketInfo): NewItem {
    return {
      kind: "service", agentId: CONSOLE_AGENT_ID, createdBy: { agentId: CONSOLE_AGENT_ID, kind: "console" },
      repo: SERVICE_REPO, area: SERVICE_REPO, title, body: "", blocking: false, service,
    };
  }

  /** The agent as the ticket names it: its title as plain text, or the start of its id. */
  private async agentOf(agentId: string): Promise<string> {
    let title = "";
    try {
      title = cleanText((await this.o.agentTitle?.(agentId)) ?? "").trim();
    } catch (e) {
      this.log(`the title of ${agentId} could not be read: ${errLine(e)}`);
    }
    return title || cleanText(agentId.replace(/^agent-/, "")).slice(0, 8);
  }

  private startItem(p: Proposal, agent: string): NewItem {
    return this.item(startTitle(p.name, p.update), {
      what: "start", name: p.name, proposalId: p.id, sha256: p.sha256, update: p.update, agent,
      argv: p.argv.map((a) => cleanText(a)), memoryMb: p.memoryMb, about: cleanText(p.about),
      files: { count: p.files.length, bytes: p.bytes, list: p.files.slice(0, TICKET_LIST_MAX).map((f) => cleanText(f.path)) },
      keyFiles: p.keyFiles.slice(0, TICKET_LIST_MAX).map((f) => cleanText(f)),
      settings: Object.entries(p.settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [cleanText(k), cleanText(v)]),
      ...(this.o.helper ? {} : { basic: true }),
    });
  }

  /** Closes a ticket of a service that is still open. It never throws: a press is done when the unit is. */
  private async closeTicket(id: string | undefined, why: string): Promise<void> {
    if (!id) return;
    const { queue } = this.o;
    try {
      await queue.withItem(id, async () => {
        const item = await queue.get(id);
        if (!item || !isOpen(item) || item.kind !== "service") return;
        const { snoozedUntil: _ended, ...rest } = item;
        await queue.write({ ...rest, status: "withdrawn", lastError: why, closedAt: Date.parse(this.iso()) });
      });
    } catch (e) {
      this.log(`the ticket ${id} could not be closed: ${errLine(e)}`);
    }
  }

  /** The one ticket of a failure: the record keeps its id, so the next look makes no second one. */
  private async failTicket(r: SvcRecord): Promise<void> {
    if (!r.failed || r.failed.ticketId) return;
    const { id } = await this.o.queue.add(this.item(failedTitle(r.name), { what: "failed", name: r.name, reason: reasonLine(r.failed) }));
    this.o.store.writeRecord({ ...r, failed: { ...r.failed, ticketId: id } });
  }

  // ---- what the page reads ----

  private viewOf(r: SvcRecord, u: UnitState): SvcView {
    // A record with a changed command (not a list of words) is a failed service, not an error of the list.
    const argvOk = Array.isArray(r.argv) && r.argv.every((a) => typeof a === "string");
    const base = { name: r.name, restarts: u.restarts, memoryMb: r.memoryMb, argv: argvOk ? [...r.argv] : [], dataDir: this.dataDir(r.name) };
    if (!argvOk) return { ...base, state: "failed", failed: { reason: "down" } };
    if (r.desired === "running" && !r.removing) {
      const unfinished = r.unfinished ? { unfinished: true as const } : {};
      if (u.active === "active") return { ...base, state: "running", ...(u.since ? { since: u.since } : {}), ...unfinished };
      if (u.active === "activating" || u.active === "deactivating") return { ...base, state: "starting", ...unfinished };
      // Down with no Stop of the person: failed, also before the watcher has written it.
      return { ...base, state: "failed", failed: u.active === "failed" ? failureOf(u) : { reason: "down" } };
    }
    // After a Stop (or a failure) it is "stopped" (or "failed") only when nothing of it runs.
    if (isUp(u) || this.o.ctl.populated(this.o.ctl.cgroup(r.name))) return { ...base, state: "still-running" };
    if (r.desired === "failed" && r.failed) {
      const { ticketId: _t, ...failed } = r.failed;
      return { ...base, state: "failed", failed };
    }
    return { ...base, state: "stopped", ...(r.notStarted ? {} : { stoppedAt: r.pressAt }) };
  }

  async view(name: string): Promise<SvcView> {
    const r = this.need(name);
    return this.viewOf(r, await this.o.ctl.show(name));
  }

  async list(): Promise<{ services: SvcView[]; proposals: ProposalView[]; needsUpdate: boolean; basic: boolean }> {
    const services: SvcView[] = [];
    for (const r of this.o.store.records()) {
      let u = DOWN;
      try {
        u = await this.o.ctl.show(r.name);
      } catch (e) {
        // One unit with no answer does not hide the other services.
        this.log(`${r.name}: ${errLine(e)}`);
      }
      services.push(this.viewOf(r, u));
    }
    const proposals = this.o.store.proposals().map((p) => ({ id: p.id, name: p.name, ticketId: p.ticketId ?? "", update: p.update }));
    return { services, proposals, needsUpdate: await this.needsUpdate(), basic: this.o.helper === null };
  }

  /** The last lines of the service's journal: plain text, at most 50 lines and 16384 bytes. */
  async logs(name: string): Promise<string[]> {
    this.need(name);
    return this.o.ctl.journal(name);
  }

  /** The snapshot of a service for a widget (SvcSnapshot). Reads the user manager; no helper. */
  async snapshot(name: string): Promise<SvcSnapshot> {
    const bad = checkName(name);
    if (bad) throw new SvcError(400, bad);
    const r = this.o.store.record(name);
    if (!r || r.removing) {
      const waits = this.o.store.proposals().some((p) => p.name === name);
      return { name, state: waits ? "waiting" : "none", restarts: 0, log: [] };
    }
    const u = await this.o.ctl.show(name);
    const v = this.viewOf(r, u);
    const lastExit = lastExitOf(u, r.failed);
    return {
      name, state: v.state, ...(v.since ? { since: v.since } : {}), restarts: v.restarts,
      ...(lastExit ? { lastExit } : {}), ...(typeof r.approvedAt === "string" ? { approvedAt: r.approvedAt } : {}),
      log: await this.o.ctl.journal(name),
    };
  }

  // ---- an agent's proposal ----

  async propose(input: ProposeInput, agentId: string): Promise<{ id: string; ticketId: string }> {
    const bad = checkName(input.name) ?? (typeof input.dir !== "string" || !isAbsolute(input.dir) || input.dir.includes("\0") ? "folder: an absolute path" : null);
    if (bad) throw new SvcError(400, bad);
    const { store, queue, helper } = this.o;
    return this.withAll(async () => {
      await this.refuseOldHelper();
      const src = helper ? helper.pack(input.dir) : packDir(input.dir);
      const { proposal, replaced } = await store.addProposal({
        name: input.name, update: input.update, agentId, about: input.about, argv: input.argv, settings: input.settings,
        ...(input.memoryMb === undefined ? {} : { memoryMb: input.memoryMb }), sliceMb: this.o.slice.memMb,
      }, src);
      const agent = await this.agentOf(agentId);
      let ticketId = "";
      try {
        ticketId = (await queue.add(this.startItem(proposal, agent))).id;
        store.setTicket(proposal.id, ticketId);
      } catch (e) {
        // No proposal without its ticket: the person could never see it.
        store.dropProposal(proposal.id);
        await this.closeTicket(ticketId, SERVICE_CLOSED.gone);
        // The proposal that this one replaced is gone too: its ticket does not stay open.
        if (replaced) await this.closeTicket(replaced.ticketId, SERVICE_CLOSED.gone);
        throw new SvcError(500, "the ticket of the proposal could not be made", e);
      }
      if (replaced) await this.closeTicket(replaced.ticketId, SERVICE_CLOSED.replaced);
      return { id: proposal.id, ticketId };
    });
  }

  async notNow(id: string): Promise<void> {
    const first = this.proposalOf(id);
    await this.withLock(first.name, async () => {
      const p = this.proposalOf(id);
      this.o.store.dropProposal(id);
      await this.closeTicket(p.ticketId, SERVICE_CLOSED.notNow);
    });
  }

  private proposalOf(id: string): Proposal {
    if (typeof id !== "string" || !PROPOSAL_ID_RE.test(id)) throw new SvcError(400, "id: not the id of a proposal");
    const p = this.o.store.proposal(id);
    if (!p) throw new SvcError(404, "no such proposal");
    return p;
  }

  // ---- the person's presses ----

  /**
   * The steps that make a service run with the files and the record it has now. Each press does all
   * of them: an earlier press can have failed before the manager read the unit. `again`: the program
   * that is up starts again. Only after the last good answer does the record say "running", with no
   * mark of an earlier end. Call inside the lock.
   */
  private async bringUp(r: SvcRecord, again: boolean): Promise<void> {
    const { store, ctl } = this.o;
    ctl.writeUnit(r.name, this.unitText(r));
    await ctl.daemonReload();
    await ctl.resetFailed(r.name);
    await ctl.enableNow(r.name);
    if (again) await ctl.restart(r.name);
    const { failed, leftover: _l, notStarted: _n, unfinished: _u, ...rest } = r;
    store.writeRecord({ ...rest, desired: "running", pressAt: this.iso() });
    await this.closeTicket(failed?.ticketId, SERVICE_CLOSED.again);
  }

  /** Start of a proposal: the copy the person saw (sha256) becomes the service, and its unit starts. */
  async start(id: string, sha256: string): Promise<SvcView> {
    const first = this.proposalOf(id);
    const { store, ctl } = this.o;
    return this.withLock(first.name, async () => {
      this.proposalOf(id);
      await this.refuseOldHelper();
      const before = first.update ? await ctl.show(first.name) : null;
      // From here to the end of install nothing waits: the checks and the swap are one step.
      const p = this.proposalOf(id);
      if (p.sha256 !== sha256) throw new SvcRefused("CHANGED", "the proposal changed; look at it again");
      if (!p.update && store.records().length >= MAX_SERVICES) throw new SvcRefused("FULL", `at most ${MAX_SERVICES} services; remove one first`);
      // An update of a service that is down while processes of it stay: no second set beside them.
      if (before && !isUp(before) && ctl.populated(ctl.cgroup(p.name))) throw new SvcRefused("STILL_RUNS", STILL_RUNS);
      // An update does not stop the old program first: it runs until the restart of bringUp, so a
      // person's update is one short gap. If a step between fails or gives no answer in time, the
      // record stays `unfinished`: the ticket and the page say that the update is not complete, and
      // the person's Restart does all the steps again.
      const ran = before !== null && isUp(before);
      const rec = store.install(id);
      let end: string = ran ? SERVICE_CLOSED.unfinished : SERVICE_CLOSED.installed;
      try {
        await this.bringUp(rec, ran);
        end = p.update ? SERVICE_CLOSED.updated : SERVICE_CLOSED.started;
      } finally {
        // The proposal is the service now, also when a step after the install failed.
        await this.closeTicket(p.ticketId, end);
      }
      return this.view(rec.name);
    });
  }

  /**
   * Stops the unit and ends what stays of it. True: processes are still there (the record says
   * `leftover`). Call inside the lock, after the record says "stopped". Only the person's Stop and
   * Remove come here: the watcher and the console's own start stop nothing.
   */
  private async down(r: SvcRecord): Promise<boolean> {
    const { store, ctl } = this.o;
    let u: UnitState;
    if (ctl.hasUnit(r.name)) {
      await ctl.disableNow(r.name);
      u = await ctl.show(r.name);
    } else {
      u = await ctl.show(r.name);
      if (isUp(u)) {
        // The unit file is gone, but the manager still runs the unit: a plain stop.
        await ctl.stop(r.name);
        u = await ctl.show(r.name);
      }
    }
    const cg = ctl.cgroup(r.name);
    let left = isUp(u);
    if (!left && ctl.populated(cg)) {
      ctl.killCgroup(cg);
      await (this.o.wait ?? ((ms) => new Promise<void>((res) => { setTimeout(res, ms); })))(KILL_WAIT_MS);
      left = ctl.populated(cg);
    }
    const { leftover: _l, ...rest } = r;
    store.writeRecord(left ? { ...rest, leftover: true } : rest);
    return left;
  }

  async stop(name: string): Promise<SvcView> {
    return this.withLock(name, async () => {
      const { failed, notStarted: _n, unfinished: _u, ...rest } = this.need(name);
      // The record first: if the console ends in the middle, the service never reads as "running".
      const rec: SvcRecord = { ...rest, desired: "stopped", pressAt: this.iso() };
      this.o.store.writeRecord(rec);
      await this.closeTicket(failed?.ticketId, SERVICE_CLOSED.stopped);
      await this.down(rec);
      return this.view(name);
    });
  }

  /** The person's Restart of a service that runs. */
  async restart(name: string): Promise<SvcView> {
    return this.withLock(name, async () => {
      const r = this.need(name);
      const u = await this.o.ctl.show(name);
      if (r.removing || r.desired !== "running" || (u.active !== "active" && u.active !== "activating")) {
        throw new SvcRefused("STATE", "the service does not run");
      }
      if (r.unfinished) {
        // This Restart completes the update.
        await this.refuseOldHelper();
        await this.bringUp(r, true);
        return this.view(name);
      }
      // The press of the person is not one of the 5 stops that make a service "failed".
      await this.o.ctl.resetFailed(name);
      await this.o.ctl.restart(name);
      return this.view(name);
    });
  }

  /** The person's Start again of a stopped or failed service. */
  async startAgain(name: string): Promise<SvcView> {
    const { ctl } = this.o;
    return this.withLock(name, async () => {
      const r = this.need(name);
      if (r.removing) throw new SvcRefused("STATE", "this service is being removed");
      if (!this.hasCopy(name)) throw new SvcRefused("NO_FILES", "the files of this service are gone; remove it");
      await this.refuseOldHelper();
      const u = await ctl.show(name);
      if (r.desired === "running" && (u.active === "active" || u.active === "activating")) throw new SvcRefused("STATE", "the service runs");
      if (!isUp(u) && ctl.populated(ctl.cgroup(name))) throw new SvcRefused("STILL_RUNS", STILL_RUNS);
      await this.bringUp(r, false);
      return this.view(name);
    });
  }

  /** Remove: the unit, the copy and the record go; the data folder stays, and its path is the answer. */
  async remove(name: string): Promise<{ dataDir: string }> {
    const { store, ctl } = this.o;
    return this.withLock(name, async () => {
      const { failed, ...rest } = this.need(name);
      const rec: SvcRecord = { ...rest, desired: "stopped", pressAt: this.iso(), removing: true };
      store.writeRecord(rec);
      await this.closeTicket(failed?.ticketId, SERVICE_CLOSED.removed);
      if (await this.down(rec)) {
        // Nothing is taken away while processes of it run: the person sees "still running".
        const { removing: _r, ...keep } = store.record(name) ?? rec;
        store.writeRecord(keep);
        throw new SvcRefused("STILL_RUNS", "processes of the service still run; it is not removed");
      }
      // A failed unit stays in the manager's list after its file is gone, until this.
      await ctl.resetFailed(name);
      ctl.removeUnit(name);
      await ctl.daemonReload();
      store.removeCopy(name);
      store.removeRecord(name);
      // With the record gone no update of it can come in; the open ones have nothing to update.
      for (const p of store.proposals().filter((x) => x.name === name)) {
        store.dropProposal(p.id);
        await this.closeTicket(p.ticketId, SERVICE_CLOSED.removed);
      }
      return { dataDir: this.dataDir(name) };
    });
  }

  /**
   * The one check of a restart that is not the person's press on the Server page: a widget's
   * Restart (after the console's own confirm bar) and an agent's `choibot service restart`. It never
   * brings a stopped or a failed service up and never resets a unit: a try-restart, and only of
   * a unit that runs, and not in the middle of an update (its files can be half new). An agent
   * gets one restart of a service in AGENT_RESTART_MS (each start counts toward the unit's start
   * limit). A refused ask does not count; a try-restart that fails counts, because a call that ends
   * by time-out can still restart the unit.
   */
  async restartNotByPerson(name: string, by: RestartBy): Promise<RestartResult> {
    if (checkName(name) !== null) return "no-service";
    return this.withLock(name, async () => {
      const r = this.o.store.record(name);
      if (!r || r.removing) return "no-service";
      if (r.desired !== "running") return "not-running";
      if (r.unfinished) return "unfinished";
      const now = (this.o.now?.() ?? new Date()).getTime();
      const last = this.agentRestarts.get(name);
      if (by !== "widget" && last !== undefined && now - last < AGENT_RESTART_MS) return "too-soon";
      try {
        if ((await this.o.ctl.show(name)).active !== "active") return "not-running";
        if (by !== "widget") this.agentRestarts.set(name, now);
        await this.o.ctl.tryRestart(name);
      } catch (e) {
        this.log(`${name}: no restart: ${errLine(e)}`);
        return "error";
      }
      this.log(`${name}: restarted by ${by === "widget" ? "a widget, after the person's press" : `agent ${by.agentId}`}`);
      return "restarted";
    });
  }

  // ---- the watcher and the console's own start ----

  /** One look at every service. It only disables, writes records and makes tickets. */
  async watch(): Promise<void> {
    for (const r of this.o.store.records()) {
      try {
        // A look without the lock; the step itself reads both again inside it.
        if (!this.wantsCare(r, await this.o.ctl.show(r.name))) continue;
        await this.withLock(r.name, () => this.care(r.name));
      } catch (e) {
        this.log(`${r.name}: ${errLine(e)}`);
      }
    }
  }

  // A service that another tool stopped ("inactive", not "failed") gets no step here, by design: the
  // person approved that it runs, so it stays enabled, and the page says "It is not running" with a
  // Start again.
  private wantsCare(r: SvcRecord, u: UnitState): boolean {
    if (r.desired === "running" && !r.removing) return u.active === "failed";
    return u.enabled || r.leftover === true || (r.desired === "failed" && r.failed !== undefined && !r.failed.ticketId);
  }

  private async care(name: string): Promise<void> {
    const { store, ctl } = this.o;
    const r = store.record(name);
    if (!r) return;
    const u = await ctl.show(name);
    if (r.desired === "running" && !r.removing) {
      // The reading before the lock can be old (the person pressed Start again since): only this one counts.
      if (u.active !== "failed") return;
      const { code, ...why } = failureOf(u);
      const rec: SvcRecord = { ...r, desired: "failed", failed: { at: this.iso(), ...why, ...(code === undefined ? {} : { code }) } };
      // The record first, as Stop does: if the console ends in the middle, the next look (or the
      // console's next start) finds a failed record and finishes the step.
      store.writeRecord(rec);
      try {
        // Disabled at once, so it stays down after a restart of the server. Not "--now": it is down.
        if (ctl.hasUnit(name)) await ctl.disable(name);
      } finally {
        await this.failTicket(rec);
      }
      return;
    }
    if (u.enabled && ctl.hasUnit(name)) await ctl.disable(name);
    let rec = r;
    if (rec.leftover && !isUp(u) && !ctl.populated(ctl.cgroup(name))) {
      const { leftover: _l, ...rest } = rec;
      rec = rest;
      store.writeRecord(rec);
    }
    if (rec.desired === "failed") await this.failTicket(rec);
  }

  /**
   * The console starts: the slices and the unit of each record are written and loaded, and each
   * unit whose record says stopped or failed is disabled. It never enables, starts, restarts or
   * resets a unit: what runs is what the user manager started from the enabled units.
   */
  async boot(): Promise<void> {
    const { store, ctl } = this.o;
    try {
      // Each step by itself: one that fails is a line in the log, and the disables, the first
      // look and the watcher still come.
      this.step("the folders", () => store.ensureLayout());
      this.step("the parent slice", () => ctl.writeParentSlice(renderParentSlice(ctl.n)));
      this.step("the slice", () => ctl.writeSlice(renderServicesSlice(this.o.slice)));
      const names: string[] = [];
      this.step("the records", () => {
        for (const r of store.records()) {
          names.push(r.name);
          this.step(r.name, () => ctl.writeUnit(r.name, this.unitText(r)));
        }
      });
      // The disables below need no reload: a stopped service stays down also when it fails.
      await this.stepAsync("the reload", () => ctl.daemonReload());
      for (const name of names) await this.stepAsync(name, () => this.withLock(name, () => this.bootOne(name)));
      await this.stepAsync("tickets", () => this.withAll(() => this.bootTickets()));
      await this.stepAsync("the first look", () => this.watch());
    } finally {
      this.startTimer();
    }
  }

  private step(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log(`${what}: ${errLine(e)}`);
    }
  }

  private async stepAsync(what: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.log(`${what}: ${errLine(e)}`);
    }
  }

  private startTimer(): void {
    const ms = this.o.watchMs ?? WATCH_MS;
    if (ms <= 0 || this.timer) return;
    this.timer = setInterval(() => {
      if (this.watching) return;
      this.watching = true;
      void this.watch().catch((e) => this.log(errLine(e))).finally(() => { this.watching = false; });
    }, ms);
    this.timer.unref();
  }

  /** Stops the watcher's timer. */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async bootOne(name: string): Promise<void> {
    const { store, ctl } = this.o;
    let r = store.record(name);
    if (!r) return;
    if (r.desired === "running" && !r.removing && !this.hasCopy(name)) {
      // The files are gone: nothing of it can start again.
      r = { ...r, desired: "failed", failed: { at: this.iso(), reason: "down" } };
      store.writeRecord(r);
    }
    if (r.desired !== "running" || r.removing) await ctl.disable(name);
  }

  /** Tickets and proposals that lost each other while the console did not run. */
  private async bootTickets(): Promise<void> {
    const { store, queue } = this.o;
    const open = (await queue.list()).filter((i) => i.kind === "service" && isOpen(i));
    const kept = new Set<string>();
    for (const t of open) {
      const s = t.service;
      if (s?.what === "start") {
        if (store.proposals().some((p) => p.id === s.proposalId && p.ticketId === t.id)) kept.add(t.id);
        else await this.closeTicket(t.id, SERVICE_CLOSED.gone);
        continue;
      }
      const name = s?.name ?? "";
      const mine = checkName(name) === null && await this.withLock(name, async () => {
        const r = store.record(name);
        if (r?.desired !== "failed" || !r.failed) return false;
        // A ticket that was made just before the console ended: the record takes it.
        if (!r.failed.ticketId) store.writeRecord({ ...r, failed: { ...r.failed, ticketId: t.id } });
        return (r.failed.ticketId ?? t.id) === t.id;
      });
      if (!mine) await this.closeTicket(t.id, SERVICE_CLOSED.gone);
    }
    for (const p of store.proposals()) {
      // No open ticket: the person cannot see it. An update of a service that is gone: nothing to update.
      if (p.ticketId && kept.has(p.ticketId) && (!p.update || store.record(p.name))) continue;
      store.dropProposal(p.id);
      await this.closeTicket(p.ticketId, SERVICE_CLOSED.gone);
    }
  }
}
