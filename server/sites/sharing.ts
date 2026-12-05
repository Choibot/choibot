// server/sites/sharing.ts — the state and the rules of the share links (spec item 4d).
//
//   <sites data>/sharing.json   {on, stopped?}: the person's "Sharing" switch (Settings > Sites);
//                               stopped "protection": lost strong protection turned it off (the
//                               Server page's warning, until the person turns sharing on again)
//   site.json `share`           {linkKey, until, sharedAt, device} of each shared kept site (store.ts)
//   the tunnel's address        in memory only (tunnel.ts); a new one after each start
// A share: only with sharing on, protectionOk() (strong protection; part 2 wires the real check),
// a kept site (not an offered copy), each warning of the site's check accepted, and fewer than
// MAX_SHARED_SITES shared. Each share has a new link key (16 random bytes) and an end date of 24
// hours or 7 days, never more. The first share starts the tunnel; the last stop stops it.
// A share ends by the person (stop, stop all, sharing off, Remove of the site, Replace by a copy with
// warnings), at its end date (a timer to the nearest end date, and the listener's check at each
// request), when protectionOk() turns false, and when the tunnel program stops by itself.
// The log (store.ts log.jsonl, with the site id): shared {device, until, address}, resumed {until,
// address} (a console start), stopped {device}, ended {cause}. The link (linkOf) is for the
// person's routes only: never in a log line, a ticket, or a message to an agent.
// Every change runs on one chain, so a share, a stop and an end never cross.
// A console start (index.ts): listen() before the routes listen (the old tunnel unit stops first),
// then start() once, after the hardened monitor's first check (before it, protectionOk() is false).
// A resumed share gets a new link key: the old link no longer opens. An old unit that is not known
// to be gone keeps sharing off until the next console start: start() ends the shares of the last
// run, and the switch and Share refuse ("Sharing did not start." and "The old tunnel did not stop.").
// With no site store, index.ts still stops the old unit (stopOldTunnel).
//
// The own domain (spec item 5; domain.ts has the files). A saved token is the own mode; else the
// quick mode. One mode at a time: in the own mode the quick tunnel never starts and the quick
// address is not a name of the listener. The own tunnel runs while a token is saved, sharing is on,
// protectionOk() is true and the old unit stopped at listen(). It starts at Connect (the token is
// accepted), at sharing on, at a console start and at "Connect again"; when it stops by itself the
// shares and names stay and the Sharing row says so (no start loop). Connect ends the shares of the
// quick mode. In the own mode a share needs the name for links; its link is https://<name>/<key>/,
// it keeps its key at a console start, and it can last 30 days. A site name shows one kept site at
// the top of a name, until its end date or until the person stops it ("stop"); a site with
// warnings needs "I checked", as a share does. 5 names in all. Sharing off, lost protection and
// Disconnect end every share and every site name (the name for links stays); Disconnect also
// deletes the token. The log of a site name (log.jsonl): public {host, device, until, index},
// stopped {host, device}, ended {host, cause}.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { onChain, readJson, writeJson } from "../chief/files.js";
import type { Warning } from "../health/warn.js";
import {
  CHECK_PREFIX, LINKS, MAX_NAMES, commitToken, deleteToken, dropTokenNext, hostOf, logTunnel, newCheckNonce, readNames, tokenFormatOk,
  tokenPaths, tokenSaved, writeNames, writeTokenNext, type DomainName, type NameUntil,
} from "./domain.js";
import {
  createSitesListener, listenerSocket, type HostRoute, type SharedFiles, type SharedLink, type SitesListener, type SitesListenerOpts, type SitesLookup,
} from "./listener.js";
import { NO_SITE, type SiteRecord, type SiteResult, type SiteStore } from "./store.js";
import { SHARING_DID_NOT_START, Tunnel, TunnelError, type FetchLike, type SystemctlRun, type TunnelErrorKind } from "./tunnel.js";

// "30d": only with the own tunnel and a name for links.
export type ShareUntil = "24h" | "7d" | "30d";
export const MAX_SHARED_SITES = 10;
const HOUR = 60 * 60 * 1000;
export const UNTIL_MS: Readonly<Record<ShareUntil, number>> = Object.freeze({ "24h": 24 * HOUR, "7d": 7 * 24 * HOUR, "30d": 30 * 24 * HOUR });
// The longest share: 7 days on a test link, 30 days on the name for links.
export const MAX_SHARE_MS = 7 * 24 * HOUR;
export const MAX_OWN_SHARE_MS = 30 * 24 * HOUR;
// A name's check: the time limit and the most bytes read of the answer.
export const CHECK_TIMEOUT_MS = 10_000;
const CHECK_BODY_MAX = 256;
// While a site is shared, protectionOk() is asked again this often (and at each change): the
// console's one watch of strong protection for the shares.
export const PROTECTION_CHECK_MS = 30_000;
// setTimeout's longest wait.
const MAX_TIMER_MS = 2 ** 31 - 1;

export type ShareRefusal =
  | "off" | "protection" | "no-site" | "not-checked" | "full" | "not-understood" | "tunnel"
  | "no-links-name" | "not-connected" | "not-token" | "bad-name" | "taken" | "names-full" | "no-name";
// The lines that a person reads. "tunnel": SHARING_DID_NOT_START and the tunnel's line (a share, the
// switch); the tunnel's line alone (Connect, Replace, "Connect again").
export const SHARE_LINES: Readonly<Record<Exclude<ShareRefusal, "tunnel">, string>> = Object.freeze({
  off: "Sharing is off. Turn it on in Settings > Sites.",
  protection: "Sharing needs strong protection. See the Server page.",
  "no-site": NO_SITE,
  "not-checked": "Check each warning of this site first.",
  full: `${MAX_SHARED_SITES} sites are shared. Stop one first.`,
  "not-understood": "The request was not understood.",
  "no-links-name": "Save a name for links first.",
  "not-connected": "The tunnel is not connected.",
  "not-token": "This is not a tunnel token.",
  "bad-name": "Write a name like sites.example.com.",
  taken: "This name is already in use.",
  "names-full": `${MAX_NAMES} names are in use. Remove one first.`,
  "no-name": "This name is not saved.",
});

export type ShareFailure = { ok: false; refusal: ShareRefusal; error: string; tunnel?: TunnelErrorKind };
export type ShareResult = { ok: true; siteId: string; until: number; link: string } | ShareFailure;
export type SwitchResult = { ok: true; on: boolean } | ShareFailure;
export type DomainResult = { ok: true } | ShareFailure;
export type NameResult = { ok: true; host: string; until: number | null } | ShareFailure;
export type CheckResult = { ok: true; reaches: boolean } | ShareFailure;
// Why a share or a site name ended (the "ended" line).
export type EndCause = "end date" | "protection" | "tunnel stopped" | "sharing off" | "no name for links" | "a copy with warnings" | `tunnel: ${TunnelErrorKind}`;

// The own domain for the person's Settings > Sites. Never the token.
export type DomainState = {
  token: boolean;
  // "off": no token, or sharing off; "stopped": the program stopped or did not start (`error`).
  tunnel: "connected" | "stopped" | "off";
  error?: TunnelErrorKind;
  // The dashboard's Service URL: the listener's socket.
  address: string;
  names: { host: string; site: string; until: number | null; index: boolean }[];
};

export type TunnelLike = {
  ensureProgram(): Promise<string>;
  start(o: { socket: string }): Promise<string>;
  startOwn(o: { socket: string; tokenFile: string }): Promise<void>;
  stop(): Promise<boolean>;
  address(): string | null;
  connected(): boolean;
};

// The one GET of a name's check (index.ts: fetch with no redirect, a time limit).
export type CheckFetch = (url: string, init: { redirect: "manual"; signal: AbortSignal }) => Promise<Response>;

export type SharingOpts = {
  store: SiteStore;
  tunnel: TunnelLike;
  // The socket file of the share listener (listener.ts listenerSocket).
  socket: string;
  protectionOk: () => boolean | Promise<boolean>;
  now?: () => number;
  newKey?: () => string;
  protectionCheckMs?: number;
  warn?: (line: string) => void;
  checkFetch?: CheckFetch;
  checkTimeoutMs?: number;
};

const fail = (refusal: Exclude<ShareRefusal, "tunnel">): ShareFailure => ({ ok: false, refusal, error: SHARE_LINES[refusal] });
const tunnelFail = (err: unknown): ShareFailure => {
  if (err instanceof TunnelError) return { ok: false, refusal: "tunnel", error: `${SHARING_DID_NOT_START} ${err.line}`, tunnel: err.kind };
  throw err;
};
// Connect, Replace, "Connect again": the tunnel's line alone.
const ownFail = (err: unknown): ShareFailure => {
  if (err instanceof TunnelError) return { ok: false, refusal: "tunnel", error: err.line, tunnel: err.kind };
  throw err;
};
const NAME_UNTIL: ReadonlySet<unknown> = new Set(["24h", "7d", "30d", "stop"]);
// The token as the person pastes it: Cloudflare's page shows it inside a command; the last word.
const pastedToken = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const words = v.trim().split(/\s+/);
  return words.at(-1) ?? null;
};
const hostOfAddress = (a: string): string | null => { try { return new URL(a).hostname; } catch { return null; } };

export class Sharing {
  private readonly links = new Map<string, SharedLink>();
  private readonly now: () => number;
  private readonly newKey: () => string;
  private readonly chainKey: string;
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private started: Promise<void> | null = null;
  // Lost strong protection stopped every share and turned sharing off (sharing.json `stopped`).
  private stoppedMark = false;
  // The old tunnel unit was not known to be gone at listen(): no sharing until the next start.
  private blocked: TunnelError | null = null;
  // The own domain: a token is saved (the own mode); the names (domain.json, in memory too); why the
  // own tunnel stopped or did not start; the checks under way (host -> nonce and answer).
  private token = false;
  private names: DomainName[] = [];
  private ownError: TunnelErrorKind | null = null;
  private readonly checks = new Map<string, { nonce: string; answer: string }>();
  private readonly checkRuns = new Map<string, Promise<CheckResult>>();

  constructor(private readonly o: SharingOpts) {
    this.now = o.now ?? Date.now;
    this.newKey = o.newKey ?? (() => randomBytes(16).toString("hex"));
    this.chainKey = `sharing:${o.store.root}`;
    this.file = join(o.store.root, "sharing.json");
  }

  private chain<T>(fn: () => Promise<T>): Promise<T> { return onChain(this.chainKey, fn); }
  private warn(line: string): void { (this.o.warn ?? ((l) => console.warn(l)))(`[sites] ${line}`); }

  private async isOn(): Promise<boolean> {
    return (await readJson<{ on?: unknown }>(this.file))?.on === true;
  }

  // Sharing off, with the mark of lost protection.
  private async markStopped(): Promise<void> {
    this.stoppedMark = true;
    await writeJson(this.file, { on: false, stopped: "protection" });
  }

  private async protection(): Promise<boolean> {
    try {
      return (await this.o.protectionOk()) === true;
    } catch (err) {
      this.warn(`the protection check failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  // ---------------------------------------------------------------- reads (part 2, the listener)

  // The person's Settings > Sites: the switch, the shared sites and their links; `blocked`: why
  // sharing did not start at this console start (the Sharing row's cause).
  async state(): Promise<{ on: boolean; shared: { siteId: string; until: number; link: string | null }[]; blocked?: TunnelErrorKind }> {
    return {
      on: await this.isOn(),
      shared: [...this.links.values()].map((l) => ({ siteId: l.siteId, until: l.until, link: this.linkOf(l.siteId) })),
      ...(this.blocked ? { blocked: this.blocked.kind } : {}),
    };
  }

  // The number of shared sites (the Server page's line).
  sharedCount(): number { return this.links.size; }

  // Lost strong protection stopped the sharing; sharing is not on again (the Server page's warning).
  protectionStopped(): boolean { return this.stoppedMark; }

  // Strong protection now (the person's list: the Share button and the switch).
  ready(): Promise<boolean> { return this.protection(); }

  // The link of a shared site: the address of the links ("https://<name for links>" in the own mode,
  // the quick tunnel's address), "/", the link key, "/". For the person's routes only.
  linkOf(siteId: string): string | null {
    const l = this.links.get(siteId);
    const base = this.linksBase();
    return l && base ? `${base}/${l.key}/` : null;
  }

  private linksName(): DomainName | undefined { return this.names.find((n) => n.site === LINKS); }
  private siteNames(): DomainName[] { return this.names.filter((n) => n.site !== LINKS); }

  private linksBase(): string | null {
    if (this.token) {
      const n = this.linksName();
      return n ? `https://${n.host}` : null;
    }
    return this.o.tunnel.address();
  }

  // Every saved name (the console's port refuses a request for one: previewRoutes.ts).
  ownHosts(): string[] { return this.names.map((n) => n.host); }

  // The own domain (Settings > Sites). Never the token.
  domainState(): DomainState {
    const connected = this.token && this.o.tunnel.connected();
    return {
      token: this.token,
      tunnel: connected ? "connected" : this.token && this.ownError ? "stopped" : "off",
      ...(this.token && !connected && this.ownError ? { error: this.ownError } : {}),
      address: `unix:${this.o.socket}`,
      names: this.names.map((n) => ({ host: n.host, site: n.site, until: n.until, index: n.index === true })),
    };
  }

  // The listener's lookup and end check (listener.ts createSitesListener).
  lookup(): SitesLookup {
    return {
      links: () => this.links.values(),
      files: (l) => this.files(l),
      route: (host) => this.route(host),
      siteFiles: (siteId, host) => this.siteFiles(siteId, host),
      check: (host, nonce) => this.checkAnswer(host, nonce),
    };
  }

  // What a host name shows. The quick mode: only the quick tunnel's own name, the links. The own
  // mode: the name for links, the links; a site name before its end date, its site; else nothing.
  route(host: string): HostRoute | null {
    if (!this.token) {
      const a = this.o.tunnel.address();
      return a && hostOfAddress(a) === host ? { kind: "links" } : null;
    }
    const n = this.names.find((x) => x.host === host);
    if (!n) return null;
    if (n.site === LINKS) return { kind: "links" };
    if (n.until !== null && n.until <= this.now()) {
      this.onNameEnded(n.host);
      return null;
    }
    return { kind: "site", siteId: n.site, index: n.index === true };
  }

  // The files of a site at its name (read at each request, as files() does).
  async siteFiles(siteId: string, host: string): Promise<SharedFiles | null> {
    const route = this.route(host);
    if (!route || route.kind !== "site" || route.siteId !== siteId) return null;
    let rec: SiteRecord | null;
    try { rec = await this.o.store.get(siteId); } catch { return null; }
    if (!rec || rec.state !== "kept") return null;
    return { dir: this.o.store.filesDir(rec), files: new Map(rec.files.map((f) => [f.path, f.size])) };
  }

  // The answer of a check under way for this name and nonce, or null.
  checkAnswer(host: string, nonce: string): string | null {
    const c = this.checks.get(host);
    return c && c.nonce === nonce ? c.answer : null;
  }

  private onNameEnded(host: string): void {
    void this.chain(async () => {
      const n = this.names.find((x) => x.host === host);
      if (n && n.site !== LINKS && n.until !== null && n.until <= this.now()) await this.endNames([host], "end date");
    }).catch((err: unknown) => this.warn(`the end of a name: ${String(err)}`));
  }

  onEnded(siteId: string): void {
    void this.chain(async () => {
      const l = this.links.get(siteId);
      if (l && l.until <= this.now()) await this.end([siteId], "end date");
    }).catch((err: unknown) => this.warn(`the end of a share: ${String(err)}`));
  }

  // The files of a live link, from the site's record (read at each request: a Replace keeps the
  // key and the link opens the new files).
  async files(link: SharedLink): Promise<SharedFiles | null> {
    const cur = this.links.get(link.siteId);
    if (!cur || cur.key !== link.key || cur.until <= this.now()) return null;
    let rec: SiteRecord | null;
    try { rec = await this.o.store.get(link.siteId); } catch { return null; }
    if (!rec || rec.state !== "kept" || rec.share?.linkKey !== link.key) return null;
    return { dir: this.o.store.filesDir(rec), files: new Map(rec.files.map((f) => [f.path, f.size])) };
  }

  // ---------------------------------------------------------------- the person's acts

  // Sharing on: the program file (download and check); only with strong protection. Off: every
  // share stops.
  setOn(on: boolean, device: string): Promise<SwitchResult> {
    return this.chain(async () => {
      if (on) {
        if (this.blocked) return tunnelFail(this.blocked);
        if (!(await this.protection())) return fail("protection");
        try {
          await this.o.tunnel.ensureProgram();
        } catch (err) {
          this.warn(`sharing on: ${err instanceof Error ? err.message : String(err)}`);
          return tunnelFail(err);
        }
        await writeJson(this.file, { on: true });
        this.stoppedMark = false;
        // A saved token: the own tunnel starts (a failure shows in the Sharing row).
        if (this.token && !this.o.tunnel.connected()) await this.startOwn();
        this.arm();
        return { ok: true, on: true };
      }
      await this.stopSites([...this.links.keys()], device);
      await this.stopNames(this.siteNames().map((n) => n.host), device);
      await writeJson(this.file, this.stoppedMark ? { on: false, stopped: "protection" } : { on: false });
      await this.o.tunnel.stop();
      this.ownError = null;
      this.arm();
      return { ok: true, on: false };
    });
  }

  share(siteId: string, o: { until: unknown; checked?: unknown; device: string }): Promise<ShareResult> {
    return this.chain(async () => {
      const own = this.token;
      if (o.until !== "24h" && o.until !== "7d" && !(own && o.until === "30d")) return fail("not-understood");
      if (this.blocked) return tunnelFail(this.blocked);
      if (!(await this.isOn())) return fail("off");
      if (!(await this.protection())) return fail("protection");
      const rec = await this.o.store.get(siteId).catch(() => null);
      if (!rec || rec.state !== "kept") return fail("no-site");
      if (rec.warnings.length > 0 && o.checked !== true) return fail("not-checked");
      const t = this.now();
      const others = [...this.links.values()].filter((l) => l.siteId !== siteId && l.until > t).length;
      if (others >= MAX_SHARED_SITES) return fail("full");
      if (own) return this.shareOwn(siteId, o.until as ShareUntil, o.device);
      let address = this.o.tunnel.address();
      if (!address) {
        try {
          address = await this.o.tunnel.start({ socket: this.o.socket });
        } catch (err) {
          this.warn(`the tunnel: ${err instanceof Error ? err.message : String(err)}`);
          if (this.links.size === 0) await this.o.tunnel.stop();
          return tunnelFail(err);
        }
      }
      const now = this.now();
      const until = Math.min(now + UNTIL_MS[o.until], now + MAX_SHARE_MS);
      const key = this.newKey();
      try {
        const next = await this.o.store.setShare(siteId, { linkKey: key, until, sharedAt: now, device: o.device });
        if (!next) {
          if (this.links.size === 0) await this.o.tunnel.stop();
          return fail("no-site");
        }
      } catch (err) {
        if (this.links.size === 0) await this.o.tunnel.stop();
        throw err;
      }
      this.links.set(siteId, { key, siteId, until });
      await this.o.store.log(siteId, "shared", { device: o.device, until, address });
      this.arm();
      return { ok: true, siteId, until, link: `${address}/${key}/` };
    });
  }

  // A share in the own mode: on the name for links, while the own tunnel is connected; up to 30 days.
  private async shareOwn(siteId: string, untilChoice: ShareUntil, device: string): Promise<ShareResult> {
    const name = this.linksName();
    if (!name) return fail("no-links-name");
    if (!this.o.tunnel.connected()) return fail("not-connected");
    const now = this.now();
    const until = Math.min(now + UNTIL_MS[untilChoice], now + MAX_OWN_SHARE_MS);
    const key = this.newKey();
    const next = await this.o.store.setShare(siteId, { linkKey: key, until, sharedAt: now, device });
    if (!next) return fail("no-site");
    const address = `https://${name.host}`;
    this.links.set(siteId, { key, siteId, until });
    await this.o.store.log(siteId, "shared", { device, until, address });
    this.arm();
    return { ok: true, siteId, until, link: `${address}/${key}/` };
  }

  // The person's "Stop sharing". False: the site was not shared.
  stop(siteId: string, device: string): Promise<boolean> {
    return this.chain(async () => (await this.stopSites([siteId], device)) > 0);
  }

  // The person's "Stop all sharing": every link share and every site name (the name for links
  // stays). The number of shares and site names that stopped.
  stopAll(device: string): Promise<number> {
    return this.chain(async () => {
      const shares = await this.stopSites([...this.links.keys()], device);
      const hosts = this.siteNames().map((n) => n.host);
      await this.stopNames(hosts, device);
      return shares + hosts.length;
    });
  }

  // The person's Remove of a kept site (4b's remove route): its share stops first.
  remove(siteId: string, device: string): Promise<SiteRecord | null> {
    return this.chain(async () => {
      await this.stopSites([siteId], device);
      await this.stopNames(this.namesOf(siteId), device);
      return this.o.store.remove(siteId, device);
    });
  }

  private namesOf(siteId: string): string[] { return this.siteNames().filter((n) => n.site === siteId).map((n) => n.host); }

  // The person's Replace of a kept site by an offered copy (a site ticket's `replaces`). A new copy
  // with no warning keeps the share: the link opens the new files (files() reads the record at each
  // request). A new copy with warnings: the share of the target stops first (the stopped line, with
  // the device), then the files change; the person shares again with the check of each warning. The
  // stop removes the link before the store moves a file, and the new files go to a folder of a new
  // name, so no request gets a new file through the old share. A copy that cannot be read counts as
  // one with warnings. A second press of the same Replace (the target already names this copy) stops
  // nothing: a share made after the first press stays.
  replace(id: string, target: string, device: string): Promise<SiteResult> {
    return this.chain(async () => {
      const rec = await this.o.store.get(id).then((r) => r, () => undefined);
      const old = await this.o.store.get(target).then((r) => r, () => undefined);
      const warned = rec === undefined || (rec !== null && rec.state === "offered" && rec.warnings.length > 0);
      const again = old?.state === "kept" && old.replacedBy === id;
      const shared = this.links.has(target) || old === undefined || old?.share !== undefined;
      if (warned && !again && shared) await this.stopSites([target], device);
      // A site public at a name: the same rule (its names stop first).
      if (warned && !again) await this.stopNames(this.namesOf(target), device);
      return this.o.store.replace(id, target, device);
    });
  }

  // ---------------------------------------------------------------- the own domain (person only)

  // Connect (no token saved) or Replace (a token saved): the token goes to token.new, the program
  // starts with it, and only when Cloudflare accepts it does it become the token. Connect ends the
  // shares of the quick mode first. A Replace that fails: the saved token comes back (and runs again
  // if it ran before).
  connect(input: unknown, device: string): Promise<DomainResult> {
    return this.chain(async () => {
      const token = pastedToken(input);
      if (this.blocked) return ownFail(this.blocked);
      if (!(await this.isOn())) return fail("off");
      if (!(await this.protection())) return fail("protection");
      if (!token || !tokenFormatOk(token)) return fail("not-token");
      try {
        await this.o.tunnel.ensureProgram();
      } catch (err) {
        this.warn(`connect: ${err instanceof Error ? err.message : String(err)}`);
        return ownFail(err);
      }
      const replacing = this.token;
      const ran = replacing && this.o.tunnel.connected();
      if (!replacing && this.links.size > 0) await this.stopSites([...this.links.keys()], device);
      const sitesDir = this.o.store.root;
      const tokenFile = await writeTokenNext(sitesDir, token);
      try {
        await this.o.tunnel.startOwn({ socket: this.o.socket, tokenFile });
      } catch (err) {
        await dropTokenNext(sitesDir);
        this.warn(`connect: ${err instanceof Error ? err.message : String(err)}`);
        if (ran) await this.startOwn();
        else if (!replacing) await this.o.tunnel.stop();
        return ownFail(err);
      }
      try {
        await commitToken(sitesDir);
      } catch (err) {
        // The program runs with token.new: it stops, and the saved token (if any) runs again.
        this.warn(`connect: the token file: ${err instanceof Error ? err.message : String(err)}`);
        await this.o.tunnel.stop().catch(() => false);
        await dropTokenNext(sitesDir).catch(() => {});
        if (ran) await this.startOwn();
        throw err;
      }
      this.token = true;
      this.ownError = null;
      await logTunnel(sitesDir, replacing ? "replaced" : "connected", device, this.now());
      this.arm();
      return { ok: true };
    });
  }

  // "Connect again": the saved token, after the program stopped or did not start.
  reconnect(): Promise<DomainResult> {
    return this.chain(async () => {
      if (!this.token) return fail("not-connected");
      if (this.blocked) return ownFail(this.blocked);
      if (!(await this.isOn())) return fail("off");
      if (!(await this.protection())) return fail("protection");
      const r = await this.startOwn();
      this.arm();
      return r;
    });
  }

  // Disconnect: every share and every site name stops, the program stops, the token file goes.
  disconnect(device: string): Promise<DomainResult> {
    return this.chain(async () => {
      await this.stopSites([...this.links.keys()], device);
      await this.stopNames(this.siteNames().map((n) => n.host), device);
      await this.o.tunnel.stop();
      const had = this.token;
      await deleteToken(this.o.store.root);
      this.token = false;
      this.ownError = null;
      if (had) await logTunnel(this.o.store.root, "disconnected", device, this.now());
      this.arm();
      return { ok: true };
    });
  }

  // The name for links (site LINKS) or a name of one kept site. A new name for links in place of
  // another stops every share (their links change). A site name: until "24h", "7d", "30d" or "stop"
  // (until the person stops it); index: search engines may list it; a site with warnings needs
  // checked. 5 names in all.
  addName(o: { host: unknown; site: unknown; until?: unknown; index?: unknown; checked?: unknown }, device: string): Promise<NameResult> {
    return this.chain(async () => {
      if (this.blocked) return ownFail(this.blocked);
      if (!(await this.isOn())) return fail("off");
      if (!(await this.protection())) return fail("protection");
      if (!this.token) return fail("not-connected");
      const host = hostOf(o.host);
      if (!host) return fail("bad-name");
      const now = this.now();
      if (o.site === LINKS) {
        if ((o.until !== undefined && o.until !== null) || (o.index !== undefined && o.index !== false)) return fail("not-understood");
        const old = this.linksName();
        if (old?.host === host) return { ok: true, host, until: null };
        if (this.names.some((n) => n.host === host)) return fail("taken");
        if (!old && this.names.length >= MAX_NAMES) return fail("names-full");
        if (old && this.links.size > 0) await this.stopSites([...this.links.keys()], device);
        this.names = [...this.names.filter((n) => n.site !== LINKS), { host, site: LINKS, until: null, addedAt: now, device }];
        await writeNames(this.o.store.root, this.names);
        return { ok: true, host, until: null };
      }
      if (typeof o.site !== "string" || !NAME_UNTIL.has(o.until) || (o.index !== undefined && typeof o.index !== "boolean")) return fail("not-understood");
      const rec = await this.o.store.get(o.site).catch(() => null);
      if (!rec || rec.state !== "kept") return fail("no-site");
      if (rec.warnings.length > 0 && o.checked !== true) return fail("not-checked");
      if (this.names.some((n) => n.host === host)) return fail("taken");
      if (this.names.length >= MAX_NAMES) return fail("names-full");
      const choice = o.until as NameUntil;
      const until = choice === "stop" ? null : now + UNTIL_MS[choice];
      const index = o.index === true;
      this.names = [...this.names, { host, site: rec.id, until, ...(index ? { index: true as const } : {}), addedAt: now, device }];
      await writeNames(this.o.store.root, this.names);
      await this.o.store.log(rec.id, "public", { host, device, until, index });
      this.arm();
      return { ok: true, host, until };
    });
  }

  // The person removes a name ("Stop sharing" on a site at a name, or the name for links: every
  // share stops then).
  removeName(input: unknown, device: string): Promise<DomainResult> {
    return this.chain(async () => {
      const host = hostOf(input);
      const n = host ? this.names.find((x) => x.host === host) : undefined;
      if (!n) return fail("no-name");
      if (n.site === LINKS) {
        if (this.links.size > 0) await this.stopSites([...this.links.keys()], device);
        this.names = this.names.filter((x) => x.host !== n.host);
        await writeNames(this.o.store.root, this.names);
        this.arm();
        return { ok: true };
      }
      await this.stopNames([n.host], device);
      return { ok: true };
    });
  }

  // "Check": one GET of https://<name>/.well-known/sites-check/<nonce> (port 443, no redirect, a
  // time limit, 256 bytes at most). It passes only when the listener gives this check's answer,
  // so a name that reaches another place (the console's port, another server) does not pass. Only a
  // saved name (a public DNS name: domain.ts hostOf). Not on the chain (the network is slow).
  async check(input: unknown): Promise<CheckResult> {
    const host = hostOf(input);
    if (!host || !this.names.some((n) => n.host === host)) return fail("no-name");
    if (!this.token || !this.o.tunnel.connected()) return fail("not-connected");
    // A second press while a check of this name is under way gets the same answer (one GET).
    const running = this.checkRuns.get(host);
    if (running) return running;
    const run = this.runCheck(host).finally(() => this.checkRuns.delete(host));
    this.checkRuns.set(host, run);
    return run;
  }

  private async runCheck(host: string): Promise<CheckResult> {
    const nonce = newCheckNonce();
    const answer = randomBytes(16).toString("hex");
    this.checks.set(host, { nonce, answer });
    try {
      const doFetch = this.o.checkFetch ?? ((url, init) => fetch(url, init));
      const res = await doFetch(`https://${host}${CHECK_PREFIX}${nonce}`, {
        redirect: "manual", signal: AbortSignal.timeout(this.o.checkTimeoutMs ?? CHECK_TIMEOUT_MS),
      });
      if (res.status !== 200 || !res.body) {
        await res.body?.cancel().catch(() => {});
        return { ok: true, reaches: false };
      }
      return { ok: true, reaches: (await readCapped(res.body, CHECK_BODY_MAX)) === answer };
    } catch {
      return { ok: true, reaches: false };
    } finally {
      this.checks.delete(host);
    }
  }

  // The own tunnel with the saved token. A failure: ownError (the Sharing row), the program stops.
  private async startOwn(): Promise<DomainResult> {
    try {
      await this.o.tunnel.startOwn({ socket: this.o.socket, tokenFile: tokenPaths(this.o.store.root).file });
      this.ownError = null;
      return { ok: true };
    } catch (err) {
      this.warn(`the own tunnel: ${err instanceof Error ? err.message : String(err)}`);
      this.ownError = err instanceof TunnelError ? err.kind : "exit";
      await this.o.tunnel.stop().catch(() => false);
      return err instanceof TunnelError ? ownFail(err) : ownFail(new TunnelError("exit"));
    }
  }

  // ---------------------------------------------------------------- the console's acts

  // At console start, before any share: the old tunnel unit of this console stops (a console that
  // stopped with no shutdown leaves it running), then the share listener listens on its socket.
  // The old unit stops also when the listen then fails. A unit not known to be gone (false or an
  // error): sharing stays off until the next console start.
  async listen(create: (o: SitesListenerOpts) => Promise<SitesListener> = createSitesListener): Promise<SitesListener> {
    const gone = await this.chain(() => this.o.tunnel.stop()).catch((err: unknown) => {
      this.warn(`the old tunnel unit: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    });
    if (!gone) {
      this.warn("the old tunnel unit did not stop: sharing is off until the next console start");
      this.blocked = new TunnelError("old-unit");
    }
    // The own domain's files, before any route can ask (start() reads them again). A token.new that
    // a stop during Connect left goes: only a Connect that Cloudflare accepts makes it the token.
    await this.chain(async () => {
      await dropTokenNext(this.o.store.root).catch((err: unknown) => this.warn(`the token.new file: ${err instanceof Error ? err.message : String(err)}`));
      this.token = await tokenSaved(this.o.store.root);
      this.names = await readNames(this.o.store.root);
    });
    return create({ socket: this.o.socket, lookup: this.lookup(), onEnded: (id) => this.onEnded(id) });
  }

  // At console start, once (a second call is a no-op), after the hardened monitor's first check:
  // any old tunnel of this console stops. With sharing on, strong protection and shares before
  // their end date: a new tunnel (a new address) and a new link key for each. Else those shares
  // end; also when the old unit did not stop at listen() (no new tunnel then).
  start(): Promise<void> {
    this.started ??= this.resume();
    return this.started;
  }

  private resume(): Promise<void> {
    return this.chain(async () => {
      if (!this.blocked) await this.o.tunnel.stop();
      this.links.clear();
      this.stoppedMark = (await readJson<{ stopped?: unknown }>(this.file))?.stopped === "protection";
      this.token = await tokenSaved(this.o.store.root);
      this.names = await readNames(this.o.store.root);
      if (this.token) {
        await this.resumeOwn();
        return;
      }
      const shared = (await this.o.store.list()).filter((r) => r.share);
      if (shared.length === 0) return;
      const on = await this.isOn();
      const protection = await this.protection();
      const now = this.now();
      const live: { siteId: string; share: NonNullable<SiteRecord["share"]>; until: number }[] = [];
      for (const r of shared) {
        const s = r.share!;
        const until = Math.min(s.until, s.sharedAt + MAX_SHARE_MS);
        const cause: EndCause | null = !on ? "sharing off" : until <= now ? "end date" : !protection ? "protection" : null;
        if (cause) await this.endRecord(r.id, cause);
        else live.push({ siteId: r.id, share: s, until });
      }
      if (on && !protection) await this.markStopped();
      if (live.length === 0) return;
      if (this.blocked) {
        for (const l of live) await this.endRecord(l.siteId, `tunnel: ${this.blocked.kind}`);
        return;
      }
      let address: string;
      try {
        address = await this.o.tunnel.start({ socket: this.o.socket });
      } catch (err) {
        this.warn(`the tunnel at start: ${err instanceof Error ? err.message : String(err)}`);
        const cause: EndCause = err instanceof TunnelError ? `tunnel: ${err.kind}` : "tunnel stopped";
        for (const l of live) await this.endRecord(l.siteId, cause);
        await this.o.tunnel.stop();
        return;
      }
      // A new key for each: the address is new anyway, and the old link no longer opens.
      for (const l of live) {
        const key = this.newKey();
        const next = await this.o.store.setShare(l.siteId, { ...l.share, linkKey: key, until: l.until }).catch((err: unknown) => {
          this.warn(`the new key of ${l.siteId}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        });
        if (!next) continue;
        this.links.set(l.siteId, { key, siteId: l.siteId, until: l.until });
        await this.o.store.log(l.siteId, "resumed", { until: l.until, address });
      }
      if (this.links.size === 0) await this.o.tunnel.stop();
      this.arm();
    });
  }

  // A console start in the own mode: with sharing on, strong protection and the old unit gone, the
  // own tunnel starts with the saved token. The shares keep their keys (the links stay the same);
  // the shares and site names past their end date end. With sharing off or no protection, every
  // share and site name ends. A start that fails keeps them (the Sharing row says the tunnel stopped;
  // "Connect again").
  private async resumeOwn(): Promise<void> {
    const kept = await this.o.store.list();
    const shared = kept.filter((r) => r.share);
    // A site name whose site is gone (a Remove that did not finish): dropped, so it does not count.
    const ids = new Set(kept.map((r) => r.id));
    const orphans = this.siteNames().filter((n) => !ids.has(n.site));
    if (orphans.length > 0) {
      this.names = this.names.filter((n) => !orphans.includes(n));
      await writeNames(this.o.store.root, this.names).catch((err: unknown) => this.warn(`the names file: ${String(err)}`));
      this.warn(`dropped ${orphans.length} site name(s) of a removed site`);
    }
    const on = await this.isOn();
    const protection = await this.protection();
    const now = this.now();
    const cause: EndCause | null = !on ? "sharing off" : !protection ? "protection" : this.blocked ? `tunnel: ${this.blocked.kind}` : null;
    const linksName = this.linksName();
    for (const r of shared) {
      const s = r.share!;
      const until = Math.min(s.until, s.sharedAt + MAX_OWN_SHARE_MS);
      const why: EndCause | null = cause ?? (until <= now ? "end date" : !linksName ? "no name for links" : null);
      if (why) {
        await this.endRecord(r.id, why);
        continue;
      }
      this.links.set(r.id, { key: s.linkKey, siteId: r.id, until });
      await this.o.store.log(r.id, "resumed", { until, address: `https://${linksName!.host}` });
    }
    // A Replace with warnings while no Sharing ran (the listener did not start): the store dropped
    // the share, but domain.json kept the name. A site whose copy came after the name was added and
    // has warnings is not public by that name: the person adds it again with "I checked".
    const byId = new Map(kept.map((r) => [r.id, r]));
    const warned = this.siteNames().filter((n) => {
      const r = byId.get(n.site);
      return !!r && r.warnings.length > 0 && (r.keptAt ?? 0) > n.addedAt;
    });
    if (warned.length > 0) await this.endNames(warned.map((n) => n.host), "a copy with warnings", false);
    const site = this.siteNames();
    if (cause) await this.endNames(site.map((n) => n.host), cause, false);
    else await this.endNames(site.filter((n) => n.until !== null && n.until <= now).map((n) => n.host), "end date", false);
    if (on && !protection) await this.markStopped();
    if (!cause) await this.startOwn();
    this.arm();
  }

  // protectionOk() again: false while a site is shared, a site name is live or the own tunnel runs
  // ends every share and site name and stops the tunnel.
  checkProtection(): Promise<boolean> {
    return this.chain(async () => {
      if (!this.live()) return true;
      const ok = await this.protection();
      if (!ok) await this.loseProtection();
      return ok;
    });
  }

  // The tunnel program stopped by itself (tunnel.ts onExit). The quick mode: the links no longer
  // open, the shares end. The own mode: the shares and names stay (the links are the same at the
  // next connection); the Sharing row says the tunnel stopped.
  tunnelExited(): Promise<void> {
    return this.chain(async () => {
      if (this.token) {
        this.ownError = "exit";
        this.arm();
        return;
      }
      if (this.links.size > 0) await this.end([...this.links.keys()], "tunnel stopped");
    });
  }

  // Waits for the changes that are under way (tests; a shutdown).
  idle(): Promise<void> { return this.chain(async () => {}); }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // The console's stop: no timer, and the tunnel unit stops (it would outlive the console). The
  // shares stay in the records: the next start resumes them with a new address, or ends them.
  async shutdown(): Promise<void> {
    this.close();
    await this.idle().catch(() => {});
    await this.o.tunnel.stop().catch((err: unknown) => this.warn(`the tunnel at the console's stop: ${String(err)}`));
  }

  // ---------------------------------------------------------------- inside the chain

  private async stopSites(ids: string[], device: string): Promise<number> {
    let n = 0;
    for (const id of ids) {
      const had = this.links.delete(id);
      const rec = await this.o.store.get(id).catch(() => null);
      if (rec?.share) await this.o.store.setShare(id, null);
      if (had || rec?.share) {
        if (had) n += 1;
        await this.o.store.log(id, "stopped", { device });
      }
    }
    await this.after();
    return n;
  }

  private async end(ids: string[], cause: EndCause): Promise<void> {
    for (const id of ids) {
      this.links.delete(id);
      await this.endRecord(id, cause);
    }
    if (cause === "protection") await this.markStopped();
    await this.after();
  }

  // Lost strong protection: every share and site name ends, the tunnel stops (also the own one: the
  // token stays), sharing is off with the mark.
  private async loseProtection(): Promise<void> {
    await this.endNames(this.siteNames().map((n) => n.host), "protection", false);
    for (const id of [...this.links.keys()]) {
      this.links.delete(id);
      await this.endRecord(id, "protection");
    }
    await this.markStopped();
    await this.o.tunnel.stop();
    this.ownError = null;
    this.arm();
  }

  // The person's stop of site names (the stopped line, with the device and the host).
  private async stopNames(hosts: string[], device: string): Promise<void> {
    const gone = this.names.filter((n) => n.site !== LINKS && hosts.includes(n.host));
    if (gone.length === 0) return;
    this.names = this.names.filter((n) => !gone.includes(n));
    await writeNames(this.o.store.root, this.names);
    for (const n of gone) await this.o.store.log(n.site, "stopped", { device, host: n.host });
    this.arm();
  }

  // The end of site names (the ended line, with the cause and the host).
  private async endNames(hosts: string[], cause: EndCause, rearm = true): Promise<void> {
    const gone = this.names.filter((n) => n.site !== LINKS && hosts.includes(n.host));
    if (gone.length === 0) return;
    this.names = this.names.filter((n) => !gone.includes(n));
    await writeNames(this.o.store.root, this.names).catch((err: unknown) => this.warn(`the names file: ${String(err)}`));
    for (const n of gone) await this.o.store.log(n.site, "ended", { cause, host: n.host });
    if (rearm) this.arm();
  }

  private async endRecord(id: string, cause: EndCause): Promise<void> {
    await this.o.store.setShare(id, null).catch((err: unknown) => this.warn(`the end of the share of ${id}: ${String(err)}`));
    await this.o.store.log(id, "ended", { cause });
  }

  // After a stop or an end: in the quick mode the last share stops the tunnel (the own tunnel runs
  // with no share); the timer follows the end dates.
  private async after(): Promise<void> {
    if (this.links.size === 0 && !this.token) await this.o.tunnel.stop();
    this.arm();
  }

  // Something is open to the Internet: a share, a site name, or the own tunnel.
  private live(): boolean {
    return this.links.size > 0 || this.siteNames().length > 0 || (this.token && this.o.tunnel.connected());
  }

  // One timer: the nearest end date (shares and site names), or the next protection check,
  // whichever is first.
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || !this.live()) return;
    const ends = [...[...this.links.values()].map((l) => l.until), ...this.siteNames().flatMap((n) => (n.until === null ? [] : [n.until]))];
    const nearest = ends.length > 0 ? Math.min(...ends) : Infinity;
    const wait = Math.min(Math.max(0, nearest - this.now()), this.o.protectionCheckMs ?? PROTECTION_CHECK_MS, MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().catch((err: unknown) => this.warn(`the end-date check: ${String(err)}`));
    }, wait);
    this.timer.unref?.();
  }

  private tick(): Promise<void> {
    return this.chain(async () => {
      if (!this.live()) return;
      if (!(await this.protection())) {
        await this.loseProtection();
        return;
      }
      const t = this.now();
      const pastNames = this.siteNames().filter((n) => n.until !== null && n.until <= t).map((n) => n.host);
      if (pastNames.length > 0) await this.endNames(pastNames, "end date", false);
      const past = [...this.links.values()].filter((l) => l.until <= t).map((l) => l.siteId);
      if (past.length > 0) await this.end(past, "end date");
      else this.arm();
    });
  }
}

// The Server page's warning while lost strong protection keeps sharing off (index.ts extraWarnings).
export const SHARING_STOPPED_WARNING: Warning = Object.freeze({
  id: "sites-sharing-stopped",
  level: "warn",
  title: "Sharing stopped: strong protection is off.",
  text: "The links of the shared sites and the sites at your own names no longer open.",
  todo: "Turn strong protection on, then turn sharing on in Settings > Sites.",
});
export const sharingStoppedWarning = (s: Pick<Sharing, "protectionStopped">): Warning | null =>
  s.protectionStopped() ? SHARING_STOPPED_WARNING : null;

// The first `max` bytes of a body as text; the rest is not read.
async function readCapped(body: ReadableStream<Uint8Array>, max: number): Promise<string> {
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  try {
    while (n <= max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      n += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (n > max) return "";
  return Buffer.concat(parts).toString("utf8");
}

// A console start with no site store (no chief, or no sites on this console): the old tunnel unit
// of the sites data folder stops all the same. Never throws: a failure is one log line.
export async function stopOldTunnel(sitesDir: string, o: { systemctl?: SystemctlRun; stopWaitMs?: number; warn?: (line: string) => void } = {}): Promise<boolean> {
  const warn = o.warn ?? ((line: string) => console.warn(line));
  try {
    const tunnel = new Tunnel({
      sitesDir, ...(o.systemctl ? { systemctl: o.systemctl } : {}), ...(o.stopWaitMs !== undefined ? { stopWaitMs: o.stopWaitMs } : {}),
    });
    if (await tunnel.stop()) return true;
    warn("[sites] the old tunnel unit did not stop");
  } catch (err) {
    warn(`[sites] the old tunnel unit: ${err instanceof Error ? err.message : String(err)}`);
  }
  return false;
}

// The sharing of a console: its tunnel (in the sites data folder) and the state. The tunnel's stop
// by itself ends the shares.
export function createSharing(o: Omit<SharingOpts, "tunnel" | "socket"> & { fetch?: FetchLike }): Sharing {
  let sharing: Sharing | null = null;
  const tunnel = new Tunnel({
    sitesDir: o.store.root,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    onExit: () => { void sharing?.tunnelExited(); },
  });
  sharing = new Sharing({ ...o, tunnel, socket: listenerSocket(o.store.root) });
  return sharing;
}
