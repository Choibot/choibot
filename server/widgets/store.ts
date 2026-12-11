// server/widgets/store.ts — every widget operation behind the HTTP routes:
// list (with the ingest of agent-written data.json), read, state and ui
// writes, delete, and (Task 6) the script refresh and actions. All writes for
// one widget go through one KeyedLock key, so two viewers, or a scan during a
// refresh, never append the same history entry twice. Ids are checked here
// too, so no caller can turn an id into a path outside the root.
import { join } from "node:path";
import type { AgentExec } from "../agents/terminal.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { maskSecrets } from "../secrets/mask.js";
import { SvcCtlError } from "../svc/control.js";
import type { SvcManager } from "../svc/manager.js";
import { WidgetError } from "./errors.js";
import { FAULT_GAP_MS, type FaultReport } from "./faults.js";
import { entryOf, exists, listNames, mtimeOf, readCapped, readJsonSoft, removeTree, writeAtomic } from "./files.js";
import {
  appendHistory, ingestAgentData, readData, readHistory, readStatus, writeData, writeStatus,
  type HistoryEntry, type WidgetStatus,
} from "./history.js";
import { kitSource, type KitSource } from "./kit.js";
import { KeyedLock } from "./lock.js";
import { parseMeta, parseUi, resolveLayout, sortWidgets, uiFromObject, type WidgetLayout, type WidgetUi, type WidgetWidth } from "./meta.js";
import { PARTS_CAPS, PARTS_TOO_BIG, checkPartsText, type CheckedParts } from "./parts.js";
import { LIMITS, agentWidgetsDir, isAgentId, isWidgetId, widgetDir } from "./paths.js";
import {
  DRAIN_MS, KILL_GRACE_MS, SCRIPT_TIMEOUT_MS, resolveRunnable, runScript, scriptEnv, type RunResult,
} from "./runner.js";

// kind: "parts" when the folder has parts.json (the console draws the parts), else "html" (widget.html).
// htmlMtime: the mtime of the look file (parts.json for kind parts, else widget.html).
// kit: the version of the widget kit that meta.json asks for (kit.ts); always null for kind parts.
// service: the name of the service in meta.json ("service"), or null.
export type WidgetInfo = {
  id: string; kind: "html" | "parts"; title: string; width: WidgetWidth; height: number; chrome: boolean;
  autoRefresh: number | null; order: number; hasRefresh: boolean;
  htmlMtime: number; dataMtime: number | null; kit: 1 | null; status: WidgetStatus | null; service: string | null;
};
// A full GET has kind, and html (kind html) or the checked parts (kind parts); a `since` GET has neither.
// kit: only with html, and only when meta.json asks for the kit.
export type WidgetPayload = { kind?: "html" | "parts"; html?: string; kit?: KitSource; parts?: CheckedParts; data: unknown; history: HistoryEntry[]; state: unknown };
// agentExec: set only in a hardened deployment after the helper probe passed
// (the TerminalManager's); scripts then run as the agent uid (runner.ts).
// keep: the widget ids of an agent that the person pinned as pages (server/pages): removeAgent
// leaves their folders.
// runPass: the run passes of the secrets (server/secrets/pass.ts), set in index.ts only when the
// chief core is on: a script's run gets a pass for its owner "widget:<agentId>/<widgetId>" and
// ends it after the run, so that the script can use a secret by its name.
// services: the snapshot of a service for a widget with "service" in meta.json (server/svc). A getter,
// because the console makes the services after the widgets; undefined: this console has no services.
export type StoreOpts = {
  timeoutMs?: number;
  drainMs?: number;
  agentExec?: AgentExec;
  keep?: (agentId: string) => Promise<ReadonlySet<string>>;
  runPass?: { make(owner: string, ttlMs: number): string; end(pass: string): boolean };
  services?: () => WidgetServices | undefined;
};
export type WidgetServices = Pick<SvcManager, "snapshot" | "view" | "restartNotByPerson">;
/** The key of the snapshot in the stdin of a service widget's refresh script; the args cannot use it. */
export const SERVICE_KEY = "service";
// The status line of a read that failed for another reason: a fixed line, because the error of the
// file system can name a path of the console, and the line goes to status.json and the page.
export const SERVICE_NO_ANSWER = "the service manager did not answer";
export const NO_SERVICES = "this console has no services";
export type ScriptRefresh = { data: unknown; status: WidgetStatus };
// Spec "Script contract": at most 2 actions run at once per widget.
export const MAX_ACTIONS = 2;

const HTML = "widget.html";
const PARTS = "parts.json";
export const NEEDS_HELPER = "widget scripts need the agent helper";

// The args of a service widget's refresh: an object (or none), with no key SERVICE_KEY.
export function serviceArgsProblem(args: unknown): string | null {
  if (args === undefined || args === null) return null;
  if (typeof args !== "object" || Array.isArray(args)) return "args: an object for a widget with a service";
  return Object.hasOwn(args, SERVICE_KEY) ? `args: the key "${SERVICE_KEY}" is the console's for a widget with a service` : null;
}

export class WidgetStore {
  private locks = new KeyedLock();

  constructor(readonly root: string, private opts: StoreOpts = {}) {}

  dir(agentId: string, wid: string): string {
    return widgetDir(this.root, agentId, wid);
  }

  private key(agentId: string, wid: string): string {
    return `${agentId}/${wid}`;
  }

  // Ruling F3: in a hardened deployment a script runs only as the agent uid,
  // through the helper. Without agentExec (its probe failed) it is refused:
  // never agent-written code as the console uid. Not hardened: nothing.
  private requireHelper(): void {
    if (!this.opts.agentExec && hardenedDeployment()) throw new WidgetError(503, NEEDS_HELPER);
  }

  // The look file: any entry named parts.json (any content; a folder or a link too) → kind parts;
  // else widget.html → kind html; else null (not a widget). mtime: that entry's (a link's own, never
  // its target's). A parts.json that is not a regular file is not read: readParts gives its problem.
  private async source(dir: string): Promise<{ kind: WidgetInfo["kind"]; mtime: number } | null> {
    const parts = await entryOf(join(dir, PARTS));
    if (parts) return { kind: "parts", mtime: parts.mtimeMs };
    const html = await mtimeOf(join(dir, HTML));
    return html === null ? null : { kind: "html", mtime: html };
  }

  // parts.json, checked. A file over 64 KB is refused by the capped read (413); it gets the check's
  // own over-64 KB problem, so the widget shows it in place of failing the request. Never read
  // through a link: a link, a folder or any other entry that is not a regular file gives the
  // "missing or not readable" problem.
  private async readParts(dir: string): Promise<CheckedParts> {
    let text: string | null;
    try {
      text = await readCapped(join(dir, PARTS), PARTS_CAPS.bytes, { noFollow: true });
    } catch (e) {
      if (e instanceof WidgetError && e.code === 413) return { ok: false, problem: PARTS_TOO_BIG };
      throw e;
    }
    return checkPartsText(text);
  }

  // meta.json + ui.json → layout. A file over 64 KB counts as missing.
  private async layout(dir: string, wid: string): Promise<WidgetLayout> {
    const soft = (name: string) => readCapped(join(dir, name), LIMITS.small).catch(() => null);
    const [meta, ui] = await Promise.all([soft("meta.json"), soft("ui.json")]);
    return resolveLayout(wid, parseMeta(meta), parseUi(ui));
  }

  async list(agentId: string): Promise<WidgetInfo[]> {
    if (!isAgentId(agentId)) return [];
    const names = await listNames(agentWidgetsDir(this.root, agentId));
    const infos = await Promise.all(names.filter(isWidgetId).map((w) => this.info(agentId, w)));
    return sortWidgets(infos.filter((i): i is WidgetInfo => i !== null));
  }

  // One widget's list entry. A folder with neither parts.json nor widget.html is not a widget.
  async info(agentId: string, wid: string): Promise<WidgetInfo | null> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) return null;
    const dir = this.dir(agentId, wid);
    const src = await this.source(dir);
    if (!src) return null;
    const layout = await this.layout(dir, wid);
    // Agent-written data.json → history (spec "History"). Never fails the list.
    await this.locks.run(this.key(agentId, wid), () => ingestAgentData(dir, layout.historyMax)).catch(() => null);
    const [hasRefresh, dataMtime, status] = await Promise.all([
      exists(join(dir, "refresh")), mtimeOf(join(dir, "data.json")), readStatus(dir),
    ]);
    return {
      id: wid, kind: src.kind, title: layout.title, width: layout.width, height: layout.height, chrome: layout.chrome,
      autoRefresh: layout.autoRefresh, order: layout.order, hasRefresh, htmlMtime: src.mtime, dataMtime,
      kit: src.kind === "html" ? layout.kit : null, status: status.last, service: layout.service,
    };
  }

  // Full: kind, and html (kind html) or the checked parts (kind parts: never html, even when
  // widget.html is there too). A page with a kit has the kit's css and js too, from the console's own
  // files. `since` given: only history entries with at > since, and no kind, html, kit or parts (the
  // client asks this way on each dataMtime change).
  async get(agentId: string, wid: string, since?: number): Promise<WidgetPayload | null> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) return null;
    const dir = this.dir(agentId, wid);
    const src = await this.source(dir);
    if (!src) return null;
    const [data, history, state] = await Promise.all([
      readData(dir), readHistory(dir, since), readJsonSoft(join(dir, "state.json"), LIMITS.state),
    ]);
    const payload: WidgetPayload = { data, history, state: state ?? {} };
    if (since !== undefined) return payload;
    if (src.kind === "parts") return { kind: "parts", parts: await this.readParts(dir), ...payload };
    const { kit } = await this.layout(dir, wid);
    const html = (await readCapped(join(dir, HTML), LIMITS.html)) ?? "";
    return { kind: "html", html, ...(kit ? { kit: await kitSource(kit) } : {}), ...payload };
  }

  // parts.json of one widget, checked (read again on each call); null for a bad id or no widget.
  async parts(agentId: string, wid: string): Promise<CheckedParts | null> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) return null;
    const dir = this.dir(agentId, wid);
    if (!(await this.source(dir))) return null;
    return this.readParts(dir);
  }

  async setState(agentId: string, wid: string, state: unknown): Promise<boolean> {
    const text = JSON.stringify(state ?? {});
    if (Buffer.byteLength(text) > LIMITS.state) throw new WidgetError(413, "state is over 64 KB");
    return this.write(agentId, wid, (dir) => writeAtomic(join(dir, "state.json"), text));
  }

  // faults.json: one fixed file, replaced by each report, at most one report in FAULT_GAP_MS.
  async setFaults(agentId: string, wid: string, report: FaultReport): Promise<boolean> {
    const text = JSON.stringify(report);
    if (Buffer.byteLength(text) > LIMITS.faults) throw new WidgetError(413, "the report is over 4 KB");
    return this.write(agentId, wid, async (dir) => {
      const path = join(dir, "faults.json"), age = report.at - ((await mtimeOf(path)) ?? 0);
      if (Math.abs(age) < FAULT_GAP_MS) throw new WidgetError(429, "one report in 10 seconds");
      await writeAtomic(path, text);
    });
  }

  async setUi(agentId: string, wid: string, patch: WidgetUi): Promise<boolean> {
    return this.write(agentId, wid, async (dir) => {
      const cur = uiFromObject(await readJsonSoft(join(dir, "ui.json"), LIMITS.small));
      await writeAtomic(join(dir, "ui.json"), JSON.stringify({ ...cur, ...patch }));
    });
  }

  async remove(agentId: string, wid: string): Promise<boolean> {
    return this.write(agentId, wid, (dir) => removeTree(dir));
  }

  // Agent deleted → its widget folder goes (best effort, by the caller), but for the widgets
  // pinned as pages: those stay with all their files. When the list of pinned widgets cannot be
  // read, every folder stays (a page must never lose its widget).
  async removeAgent(agentId: string): Promise<void> {
    if (!isAgentId(agentId)) return;
    let keep: ReadonlySet<string> = new Set();
    if (this.opts.keep) {
      try {
        keep = await this.opts.keep(agentId);
      } catch (e) {
        console.warn(`[widgets] the pinned pages of agent ${agentId} could not be read; its widget folders stay: ${e instanceof Error ? e.message : String(e)}`);
        return;
      }
    }
    const agentDir = agentWidgetsDir(this.root, agentId);
    // Take each widget's lock first, so a running refresh or ingest ends before its folder goes.
    const names = await listNames(agentDir);
    const kept = names.filter((n) => isWidgetId(n) && keep.has(n));
    if (kept.length === 0) {
      for (const wid of names.filter(isWidgetId)) {
        await this.locks.run(this.key(agentId, wid), () => removeTree(this.dir(agentId, wid)));
      }
      await removeTree(agentDir);
      return;
    }
    for (const name of names) {
      if (kept.includes(name)) continue;
      if (isWidgetId(name)) await this.locks.run(this.key(agentId, name), () => removeTree(this.dir(agentId, name)));
      else await removeTree(join(agentDir, name));
    }
  }

  private flights = new Map<string, Promise<ScriptRefresh>>();
  private running = new Map<string, number>();

  // Script mode. One refresh per widget at a time: a second call joins the
  // running one (its args are ignored). The script runs outside the lock; the
  // writes (data.json, history, status) happen under it.
  async refreshScript(agentId: string, wid: string, cwd: string, args: unknown): Promise<ScriptRefresh> {
    const key = this.key(agentId, wid);
    const running = this.flights.get(key);
    if (running) return running;
    const p = this.runRefresh(agentId, wid, cwd, args).finally(() => this.flights.delete(key));
    this.flights.set(key, p);
    return p;
  }

  // A widget with a service: its script's stdin is the args with the service's snapshot under
  // SERVICE_KEY (the args cannot hold that key: 400). The snapshot comes from the console's own read
  // of its user manager, never from the widget. No snapshot (no services, a failed read): the run
  // fails as a script's failure does, and data.json stays.
  private async serviceArgs(service: string | null, args: unknown): Promise<RunResult> {
    if (service === null) return { ok: true, value: args ?? {} };
    const own = serviceArgsProblem(args);
    if (own) throw new WidgetError(400, own);
    const snap = await this.snapshot(service);
    return snap.ok ? { ok: true, value: { ...(args as object | undefined), [SERVICE_KEY]: snap.value } } : snap;
  }

  private async snapshot(service: string): Promise<RunResult> {
    const services = this.opts.services?.();
    if (!services) return { ok: false, error: NO_SERVICES };
    try {
      return { ok: true, value: await services.snapshot(service) };
    } catch (e) {
      return { ok: false, error: `the state of service ${service} could not be read: ${e instanceof SvcCtlError ? e.line : SERVICE_NO_ANSWER}` };
    }
  }

  private async runRefresh(agentId: string, wid: string, cwd: string, args: unknown): Promise<ScriptRefresh> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) throw new WidgetError(404, "not found");
    const dir = this.dir(agentId, wid);
    const file = await resolveRunnable(dir, "refresh");
    if (!file) throw new WidgetError(400, "not runnable");
    this.requireHelper();
    const before = await this.layout(dir, wid);
    const input = await this.serviceArgs(before.service, args);
    const res = input.ok
      ? await this.runWithPass(agentId, wid, { file, cwd, args: input.value, dir, maxOut: LIMITS.refreshOut })
      : input;
    return this.writeRefresh(agentId, wid, res);
  }

  // A widget with a service and no refresh script: the snapshot is its data.json (and a history entry).
  async refreshService(agentId: string, wid: string, args: unknown): Promise<ScriptRefresh> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) throw new WidgetError(404, "not found");
    const { service } = await this.layout(this.dir(agentId, wid), wid);
    if (service === null) throw new WidgetError(400, "this widget names no service");
    const own = serviceArgsProblem(args);
    if (own) throw new WidgetError(400, own);
    return this.writeRefresh(agentId, wid, await this.snapshot(service));
  }

  // The writes of a refresh, under the widget's lock: data.json, history and status. The mode is
  // "script" also for a service's snapshot with no script: the console made the data at once.
  private async writeRefresh(agentId: string, wid: string, res: RunResult): Promise<ScriptRefresh> {
    const mode = "script";
    const dir = this.dir(agentId, wid);
    const layout = await this.layout(dir, wid);
    return this.locks.run(this.key(agentId, wid), async () => {
      // Deleted while the script ran: write nothing, so no folder comes back.
      if (!(await this.source(dir))) throw new WidgetError(404, "not found");
      const prev = await readStatus(dir);
      const at = Date.now();
      if (!res.ok) {
        const status: WidgetStatus = { at, ok: false, mode, error: res.error };
        await writeStatus(dir, { ...prev, last: status });
        return { data: await readData(dir).catch(() => null), status };
      }
      // data.json first, then its mtime as ingestedMtime: the list scan will
      // see this file as already in history.
      const mtime = await writeData(dir, res.value);
      await appendHistory(dir, { at, data: res.value }, layout.historyMax);
      const status: WidgetStatus = { at, ok: true, mode };
      await writeStatus(dir, { last: status, ingestedMtime: mtime });
      return { data: res.value, status };
    });
  }

  // actions/<name>: the JSON result goes back to the calling widget only; no
  // data.json, no history. Callers validate `name` with isWidgetId.
  async action(agentId: string, wid: string, name: string, cwd: string, args: unknown): Promise<unknown> {
    if (!isAgentId(agentId) || !isWidgetId(wid) || !isWidgetId(name)) throw new WidgetError(400, "not runnable");
    const dir = this.dir(agentId, wid);
    const file = await resolveRunnable(dir, join("actions", name));
    if (!file) throw new WidgetError(400, "not runnable");
    this.requireHelper();
    const key = this.key(agentId, wid);
    const n = this.running.get(key) ?? 0;
    if (n >= MAX_ACTIONS) throw new WidgetError(429, "too many actions running");
    this.running.set(key, n + 1);
    try {
      const res = await this.runWithPass(agentId, wid, { file, cwd, args: args ?? {}, dir, maxOut: LIMITS.actionOut });
      if (!res.ok) throw new WidgetError(500, res.error);
      return res.value;
    } finally {
      const left = (this.running.get(key) ?? 1) - 1;
      if (left > 0) this.running.set(key, left);
      else this.running.delete(key);
    }
  }

  // One script run. With runPass: a run pass for "widget:<agentId>/<wid>" that lasts the run's
  // longest time (time limit + drain + kill grace) goes in the script's env, and it ends after the
  // run on each path (a result, a spawn error, a throw). No free pass: the script runs with no
  // pass, as with no runPass. Never the pass in a log line or in the error text.
  private async runWithPass(
    agentId: string, wid: string, o: { file: string; cwd: string; args: unknown; dir: string; maxOut: number },
  ): Promise<RunResult> {
    const { timeoutMs, drainMs, agentExec, runPass } = this.opts;
    let pass: string | undefined;
    if (runPass) {
      const owner = `widget:${agentId}/${wid}`;
      try {
        pass = runPass.make(owner, (timeoutMs ?? SCRIPT_TIMEOUT_MS) + (drainMs ?? DRAIN_MS) + KILL_GRACE_MS);
      } catch (e) {
        console.warn(`[widgets] no run pass for ${owner}; the script runs without one: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    try {
      const res = await runScript({
        file: o.file, cwd: o.cwd, args: o.args, env: scriptEnv(o.dir, agentId, process.env, pass), maxOut: o.maxOut,
        timeoutMs, drainMs, agentExec,
      });
      // The stderr tail of a script that prints its env or a value goes to the browser (the status
      // and an action's error): `[run pass]` in place of the pass, and the mask of the secrets.
      if (res.ok) return res;
      return { ok: false, error: maskSecrets(pass === undefined ? res.error : res.error.split(pass).join("[run pass]")) };
    } finally {
      if (pass !== undefined) runPass?.end(pass);
    }
  }

  // Run `fn` under the widget's lock when the widget exists; false otherwise.
  private async write(agentId: string, wid: string, fn: (dir: string) => Promise<void>): Promise<boolean> {
    if (!isAgentId(agentId) || !isWidgetId(wid)) return false;
    const dir = this.dir(agentId, wid);
    return this.locks.run(this.key(agentId, wid), async () => {
      if (!(await this.source(dir))) return false;
      await fn(dir);
      return true;
    });
  }
}
