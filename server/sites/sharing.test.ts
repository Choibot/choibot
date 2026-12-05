// server/sites/sharing.test.ts — the rules of the share links: the switch, each refusal, 10 shares
// at most, the end dates, the timer, the last stop, lost protection, a console start, the log, the
// link, Remove and Replace. A made-up tunnel (no program, no network); fake timers for the end dates.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeJson } from "../chief/files.js";
import type { SiteWarning } from "../chief/queue/types.js";
import { CHECK_PREFIX, LINKS, MAX_NAMES } from "./domain.js";
import { listenerSocket, type SharedLink, type SitesListenerOpts } from "./listener.js";
import { MAX_SHARED_SITES, PROTECTION_CHECK_MS, SHARE_LINES, Sharing, sharingStoppedWarning, stopOldTunnel, UNTIL_MS, type ShareRefusal, type TunnelLike } from "./sharing.js";
import { NO_SITE, SiteStore, type SiteRecord } from "./store.js";
import { TUNNEL_ERROR_LINES, TunnelError, tunnelUnit, type SystemctlRun, type TunnelErrorKind } from "./tunnel.js";

const HOUR = 60 * 60 * 1000;
const T0 = 1_800_000_000_000;

class FakeTunnel implements TunnelLike {
  addr: string | null = null;
  starts: string[] = [];
  stops = 0;
  failStop = false;
  // stop()'s answer: false, the unit is not known to be gone.
  gone = true;
  ensures = 0;
  failEnsure: TunnelErrorKind | null = null;
  failStart: TunnelErrorKind | null = null;
  async ensureProgram(): Promise<string> {
    this.ensures += 1;
    if (this.failEnsure) throw new TunnelError(this.failEnsure);
    return "/made/up/program";
  }
  async start({ socket }: { socket: string }): Promise<string> {
    this.starts.push(socket);
    if (this.failStart) throw new TunnelError(this.failStart);
    this.addr = `https://words-${this.starts.length}.trycloudflare.com`;
    return this.addr;
  }
  async stop(): Promise<boolean> {
    this.stops += 1;
    if (this.failStop) throw new Error("systemctl: no answer");
    this.addr = null;
    this.own = false;
    return this.gone;
  }
  address(): string | null { return this.addr; }
  // The own tunnel: the token read from its file at each start.
  own = false;
  ownTokens: string[] = [];
  failOwn: TunnelErrorKind | null = null;
  async startOwn({ socket, tokenFile }: { socket: string; tokenFile: string }): Promise<void> {
    this.starts.push(socket);
    this.ownTokens.push(readFileSync(tokenFile, "utf8"));
    this.addr = null;
    this.own = false;
    if (this.failOwn) throw new TunnelError(this.failOwn);
    this.own = true;
  }
  connected(): boolean { return this.own; }
}

let dir: string, root: string, sock: string, store: SiteStore, tunnel: FakeTunnel, protection: boolean, keys: number, made: Sharing[];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(T0);
  dir = mkdtempSync(join(tmpdir(), "sites-sharing-"));
  root = join(dir, "sites");
  sock = listenerSocket(root);
  store = new SiteStore(root, { now: () => Date.now() });
  tunnel = new FakeTunnel();
  protection = true;
  keys = 0;
  made = [];
});
afterEach(() => {
  for (const s of made) s.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

const key = (n: number) => n.toString(16).padStart(32, "a");
const mk = (o: { protectionCheckMs?: number; tunnel?: FakeTunnel } = {}) => {
  const s = new Sharing({
    store, tunnel: o.tunnel ?? tunnel, socket: sock, protectionOk: () => protection, now: () => Date.now(),
    newKey: () => key(++keys), protectionCheckMs: o.protectionCheckMs ?? 20 * 24 * HOUR, warn: () => {},
  });
  made.push(s);
  return s;
};

async function kept(files: Record<string, string> = { "index.html": "<h1>Hi</h1>" }, warnings: SiteWarning[] = []): Promise<SiteRecord> {
  const d = await store.begin();
  for (const [p, t] of Object.entries(files)) await d.add(p, Buffer.from(t));
  const rec = await d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings });
  const r = await store.keep(rec.id, "laptop");
  if (!r.ok) throw new Error(r.error);
  return r.site;
}
const offered = async (replaces?: string, warnings: SiteWarning[] = []): Promise<SiteRecord> => {
  const d = await store.begin();
  await d.add("index.html", Buffer.from("v2"));
  return d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings, ...(replaces ? { replaces } : {}) });
};
const EMAIL: SiteWarning[] = [{ file: "index.html", kind: "email" }];
const logText = () => { try { return readFileSync(store.logFile, "utf8"); } catch { return ""; } };
const lines = (event?: string) => logText().trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
  .filter((l) => !event || l.event === event);
const on = async (s: Sharing) => expect(await s.setOn(true, "laptop")).toEqual({ ok: true, on: true });
const refusedShare = async (s: Sharing, id: string, refusal: ShareRefusal) =>
  expect(await s.share(id, { until: "24h", checked: true, device: "laptop" })).toMatchObject({ ok: false, refusal });
const advance = async (s: Sharing, ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await s.idle();
};

describe("the Sharing switch", () => {
  it("on: the program file, sharing.json {on} (0600); off: every share stops", async () => {
    const s = mk();
    expect(await s.state()).toEqual({ on: false, shared: [] });
    await on(s);
    expect(tunnel.ensures).toBe(1);
    expect(JSON.parse(readFileSync(join(root, "sharing.json"), "utf8"))).toEqual({ on: true });
    expect(statSync(join(root, "sharing.json")).mode & 0o777).toBe(0o600);
    const a = await kept();
    expect((await s.share(a.id, { until: "24h", device: "laptop" })).ok).toBe(true);
    expect(await s.setOn(false, "phone")).toEqual({ ok: true, on: false });
    expect(JSON.parse(readFileSync(join(root, "sharing.json"), "utf8"))).toEqual({ on: false });
    expect(s.sharedCount()).toBe(0);
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(tunnel.addr).toBeNull();
    expect(lines("stopped")).toEqual([{ at: T0, site: a.id, event: "stopped", device: "phone" }]);
  });

  it("on with no strong protection: refused, no download", async () => {
    protection = false;
    const s = mk();
    expect(await s.setOn(true, "laptop")).toEqual({ ok: false, refusal: "protection", error: SHARE_LINES.protection });
    expect(tunnel.ensures).toBe(0);
    expect((await s.state()).on).toBe(false);
  });

  it("on: a failed download or check is the tunnel's line after 'Sharing did not start.'; sharing stays off", async () => {
    const s = mk();
    tunnel.failEnsure = "download";
    expect(await s.setOn(true, "laptop")).toEqual({ ok: false, refusal: "tunnel", tunnel: "download", error: "Sharing did not start. The download failed." });
    tunnel.failEnsure = "check";
    expect(await s.setOn(true, "laptop")).toEqual({ ok: false, refusal: "tunnel", tunnel: "check", error: "Sharing did not start. The file did not match its check." });
    expect((await s.state()).on).toBe(false);
  });
});

describe("a share", () => {
  it("each refusal; nothing is shared, logged or started", async () => {
    const s = mk();
    const a = await kept({ "index.html": "<p>me@example.com</p>" }, [{ file: "index.html", kind: "email" }]);
    const offer = await offered();
    const refused = async (id: string, o: { until: unknown; checked?: unknown }, refusal: string) => {
      const r = await s.share(id, { ...o, device: "laptop" });
      expect(r).toMatchObject({ ok: false, refusal });
    };
    await refused(a.id, { until: "24h", checked: true }, "off");
    await on(s);
    await refused(a.id, { until: "1y", checked: true }, "not-understood");
    await refused(a.id, { until: 7 * 24 * HOUR, checked: true }, "not-understood");
    protection = false;
    await refused(a.id, { until: "24h", checked: true }, "protection");
    protection = true;
    await refused("s99999999", { until: "24h" }, "no-site");
    await refused("../x", { until: "24h" }, "no-site");
    await refused(offer.id, { until: "24h" }, "no-site");
    await refused(a.id, { until: "24h" }, "not-checked");
    await refused(a.id, { until: "24h", checked: "yes" }, "not-checked");
    tunnel.failStart = "exit";
    expect(await s.share(a.id, { until: "24h", checked: true, device: "laptop" })).toEqual({
      ok: false, refusal: "tunnel", tunnel: "exit", error: "Sharing did not start. The program stopped at its start.",
    });
    tunnel.failStart = "timeout";
    expect(await s.share(a.id, { until: "24h", checked: true, device: "laptop" })).toMatchObject({ error: "Sharing did not start. No test link came in 30 seconds." });
    expect(s.sharedCount()).toBe(0);
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(lines("shared")).toEqual([]);
    expect(tunnel.addr).toBeNull();
    expect(SHARE_LINES["no-site"]).toBe(NO_SITE);
  });

  it("a share: a new key, the end date, the record, the shared line (the address, never the key); the first share starts the tunnel", async () => {
    const s = mk();
    await on(s);
    const a = await kept({ "index.html": "x" }, [{ file: "index.html", kind: "key" }]);
    const r = await s.share(a.id, { until: "24h", checked: true, device: "laptop" });
    expect(r).toEqual({ ok: true, siteId: a.id, until: T0 + 24 * HOUR, link: `https://words-1.trycloudflare.com/${key(1)}/` });
    expect(tunnel.starts).toEqual([sock]);
    expect((await store.get(a.id))!.share).toEqual({ linkKey: key(1), until: T0 + 24 * HOUR, sharedAt: T0, device: "laptop" });
    expect(lines("shared")).toEqual([{ at: T0, site: a.id, event: "shared", device: "laptop", until: T0 + 24 * HOUR, address: "https://words-1.trycloudflare.com" }]);
    expect(s.linkOf(a.id)).toBe(`https://words-1.trycloudflare.com/${key(1)}/`);
    // A second site: the same tunnel; 7 days.
    const b = await kept();
    expect(await s.share(b.id, { until: "7d", device: "phone" })).toMatchObject({ ok: true, until: T0 + 7 * 24 * HOUR });
    expect(tunnel.starts).toHaveLength(1);
    // A new share of a shared site: a new key; the old one no longer opens.
    vi.setSystemTime(T0 + HOUR);
    const again = await s.share(a.id, { until: "7d", checked: true, device: "phone" });
    expect(again).toMatchObject({ ok: true, until: T0 + HOUR + 7 * 24 * HOUR, link: `https://words-1.trycloudflare.com/${key(3)}/` });
    expect([...s.lookup().links()].map((l) => l.key).sort()).toEqual([key(2), key(3)].sort());
    expect(await s.files({ key: key(1), siteId: a.id, until: T0 + 24 * HOUR })).toBeNull();
    expect(logText()).not.toContain(key(1));
    expect(logText()).not.toContain(key(3));
    expect(await s.state()).toEqual({ on: true, shared: [
      { siteId: a.id, until: T0 + HOUR + 7 * 24 * HOUR, link: `https://words-1.trycloudflare.com/${key(3)}/` },
      { siteId: b.id, until: T0 + 7 * 24 * HOUR, link: `https://words-1.trycloudflare.com/${key(2)}/` },
    ] });
    expect(s.linkOf("s99999999")).toBeNull();
  });

  it(`${MAX_SHARED_SITES} shared sites at most; a new share of a shared one is not one more`, async () => {
    const s = mk();
    await on(s);
    const sites: SiteRecord[] = [];
    for (let i = 0; i <= MAX_SHARED_SITES; i++) sites.push(await kept());
    for (const site of sites.slice(0, MAX_SHARED_SITES)) expect((await s.share(site.id, { until: "24h", device: "laptop" })).ok).toBe(true);
    expect(await s.share(sites[MAX_SHARED_SITES]!.id, { until: "24h", device: "laptop" })).toEqual({ ok: false, refusal: "full", error: "10 sites are shared. Stop one first." });
    expect((await s.share(sites[0]!.id, { until: "7d", device: "laptop" })).ok).toBe(true);
    await s.stop(sites[1]!.id, "laptop");
    expect((await s.share(sites[MAX_SHARED_SITES]!.id, { until: "24h", device: "laptop" })).ok).toBe(true);
    expect(s.sharedCount()).toBe(MAX_SHARED_SITES);
  });

  it("the end date: 24 hours or 7 days, never more than 7 days", async () => {
    expect(UNTIL_MS).toEqual({ "24h": 24 * HOUR, "7d": 7 * 24 * HOUR, "30d": 30 * 24 * HOUR });
    const s = mk();
    await on(s);
    const a = await kept();
    expect(await s.share(a.id, { until: "7d", device: "laptop" })).toMatchObject({ until: T0 + 7 * 24 * HOUR });
    // A record with a later end date (written by hand): a console start keeps at most 7 days.
    await store.setShare(a.id, { linkKey: key(9), until: T0 + 30 * 24 * HOUR, sharedAt: T0, device: "laptop" });
    s.close();
    const next = mk();
    await next.start();
    // The resumed share has a new key (key(2)), and the record keeps the 7-day end date.
    expect([...next.lookup().links()]).toEqual([{ key: key(2), siteId: a.id, until: T0 + 7 * 24 * HOUR }]);
    expect((await store.get(a.id))!.share).toEqual({ linkKey: key(2), until: T0 + 7 * 24 * HOUR, sharedAt: T0, device: "laptop" });
  });
});

describe("the end of a share", () => {
  it("the timer: each share ends at its end date (the ended line); the last end stops the tunnel", async () => {
    const s = mk();
    await on(s);
    const a = await kept(), b = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    await s.share(b.id, { until: "7d", device: "laptop" });
    await advance(s, 24 * HOUR - 1);
    expect(s.sharedCount()).toBe(2);
    await advance(s, 1);
    expect(s.sharedCount()).toBe(1);
    expect(s.linkOf(a.id)).toBeNull();
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(lines("ended")).toEqual([{ at: T0 + 24 * HOUR, site: a.id, event: "ended", cause: "end date" }]);
    expect(tunnel.addr).not.toBeNull();
    await advance(s, 6 * 24 * HOUR);
    expect(s.sharedCount()).toBe(0);
    expect(lines("ended").map((l) => l.site)).toEqual([a.id, b.id]);
    expect(tunnel.addr).toBeNull();
  });

  it("a request after the end date (the listener's onEnded) ends the share before the timer", async () => {
    const s = mk();
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    const link = [...s.lookup().links()][0]!;
    s.onEnded(a.id);
    await s.idle();
    expect(s.sharedCount()).toBe(1);
    vi.setSystemTime(T0 + 24 * HOUR);
    expect(await s.files(link)).toBeNull();
    s.onEnded(a.id);
    await s.idle();
    expect(s.sharedCount()).toBe(0);
    expect(lines("ended")).toMatchObject([{ site: a.id, cause: "end date" }]);
  });

  it("stop and stop all: the stopped line; the last stop stops the tunnel; a site that is not shared: false", async () => {
    const s = mk();
    await on(s);
    const a = await kept(), b = await kept(), c = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    await s.share(b.id, { until: "24h", device: "laptop" });
    await s.share(c.id, { until: "24h", device: "laptop" });
    expect(await s.stop(a.id, "phone")).toBe(true);
    expect(tunnel.stops).toBe(0);
    expect(await s.files({ key: key(1), siteId: a.id, until: T0 + 24 * HOUR })).toBeNull();
    expect(await s.stop(a.id, "phone")).toBe(false);
    expect(await s.stopAll("laptop")).toBe(2);
    expect(tunnel.stops).toBe(1);
    expect(tunnel.addr).toBeNull();
    expect(lines("stopped")).toEqual([
      { at: T0, site: a.id, event: "stopped", device: "phone" },
      { at: T0, site: b.id, event: "stopped", device: "laptop" },
      { at: T0, site: c.id, event: "stopped", device: "laptop" },
    ]);
    expect(await s.stopAll("laptop")).toBe(0);
    // A share after the tunnel stopped starts a new one (a new address).
    expect(await s.share(a.id, { until: "24h", device: "laptop" })).toMatchObject({ link: `https://words-2.trycloudflare.com/${key(4)}/` });
  });

  it("protection lost while a site is shared: every share ends (cause protection), at the check and by the timer", async () => {
    const s = mk({ protectionCheckMs: 60_000 });
    await on(s);
    const a = await kept(), b = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    await s.share(b.id, { until: "24h", device: "laptop" });
    expect(await s.checkProtection()).toBe(true);
    protection = false;
    expect(await s.checkProtection()).toBe(false);
    expect(s.sharedCount()).toBe(0);
    expect(tunnel.addr).toBeNull();
    expect(lines("ended").map((l) => [l.site, l.cause])).toEqual([[a.id, "protection"], [b.id, "protection"]]);
    // Sharing is off, with the mark of the cause (the Server page's warning), until it is on again.
    expect(JSON.parse(readFileSync(join(root, "sharing.json"), "utf8"))).toEqual({ on: false, stopped: "protection" });
    expect(s.protectionStopped()).toBe(true);
    expect((await s.state()).on).toBe(false);
    await refusedShare(s, a.id, "off");
    // A press of "Turn off" keeps the mark; with no strong protection, "Turn on" is refused and keeps it.
    expect(await s.setOn(false, "laptop")).toEqual({ ok: true, on: false });
    expect(s.protectionStopped()).toBe(true);
    expect((await s.setOn(true, "laptop")).ok).toBe(false);
    expect(s.protectionStopped()).toBe(true);
    // The timer asks again while a site is shared.
    protection = true;
    await on(s);
    expect(s.protectionStopped()).toBe(false);
    expect(JSON.parse(readFileSync(join(root, "sharing.json"), "utf8"))).toEqual({ on: true });
    await s.share(a.id, { until: "24h", device: "laptop" });
    await advance(s, 60_000);
    expect(s.sharedCount()).toBe(1);
    protection = false;
    await advance(s, 60_000);
    expect(s.sharedCount()).toBe(0);
    expect(lines("ended").at(-1)).toMatchObject({ site: a.id, cause: "protection" });
    expect(tunnel.addr).toBeNull();
    expect(s.protectionStopped()).toBe(true);
  });

  it("the watch: every 30 s while a site is shared (PROTECTION_CHECK_MS); none with no shared site", async () => {
    expect(PROTECTION_CHECK_MS).toBe(30_000);
    let asked = 0;
    const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => { asked += 1; return protection; }, warn: () => {} });
    made.push(s);
    await on(s);
    asked = 0;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(asked).toBe(0);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    asked = 0;
    await advance(s, 30_000);
    expect(asked).toBe(1);
    protection = false;
    await advance(s, 29_999);
    expect(s.sharedCount()).toBe(1);
    await advance(s, 1);
    expect(s.sharedCount()).toBe(0);
    expect(s.protectionStopped()).toBe(true);
    asked = 0;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(asked).toBe(0);
  });

  it("protection lost with no shared site: nothing stops, no mark", async () => {
    const s = mk();
    await on(s);
    protection = false;
    expect(await s.checkProtection()).toBe(true);
    expect(s.protectionStopped()).toBe(false);
    expect((await s.state()).on).toBe(true);
    expect(await s.ready()).toBe(false);
    protection = true;
    expect(await s.ready()).toBe(true);
  });

  it("a protection check that throws counts as false", async () => {
    const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => { if (protection) return true; throw new Error("no"); }, warn: () => {} });
    made.push(s);
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    protection = false;
    expect(await s.checkProtection()).toBe(false);
    expect(s.sharedCount()).toBe(0);
  });

  it("the tunnel program stopped by itself: every share ends (cause tunnel stopped)", async () => {
    const s = mk();
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    await s.tunnelExited();
    expect(s.sharedCount()).toBe(0);
    expect(lines("ended")).toMatchObject([{ site: a.id, cause: "tunnel stopped" }]);
  });

  it("Remove of a shared site: the share stops first; of a site that is not shared: no stopped line", async () => {
    const s = mk();
    await on(s);
    const a = await kept(), b = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    expect(await s.remove(a.id, "phone")).toMatchObject({ id: a.id });
    expect(await store.get(a.id)).toBeNull();
    expect(s.sharedCount()).toBe(0);
    expect(tunnel.addr).toBeNull();
    expect(lines().filter((l) => l.site === a.id).map((l) => l.event)).toEqual(["added", "kept", "shared", "stopped", "removed"]);
    expect(await s.remove(b.id, "phone")).toMatchObject({ id: b.id });
    expect(lines().filter((l) => l.site === b.id).map((l) => l.event)).toEqual(["added", "kept", "removed"]);
    expect(await s.remove("s99999999", "phone")).toBeNull();
  });

  it("Replace by a copy with no warning, through sharing: the share and its key stay; the link opens the new copy", async () => {
    const s = mk();
    await on(s);
    const a = await kept({ "index.html": "v1", "old.css": "x" }, EMAIL);
    await s.share(a.id, { until: "24h", checked: true, device: "laptop" });
    const link = [...s.lookup().links()][0]!;
    expect(await s.files(link)).toEqual({ dir: join(root, a.id, "files"), files: new Map([["index.html", 2], ["old.css", 1]]) });
    const next = await offered(a.id);
    expect((await s.replace(next.id, a.id, "phone")).ok).toBe(true);
    expect((await store.get(a.id))!.share).toMatchObject({ linkKey: key(1) });
    expect(await s.files(link)).toEqual({ dir: join(root, a.id, "files-1"), files: new Map([["index.html", 2]]) });
    expect(s.sharedCount()).toBe(1);
    expect(tunnel.stops).toBe(0);
    expect(lines().filter((l) => l.site === a.id).map((l) => l.event)).toEqual(["added", "kept", "shared", "replaced"]);
  });

  it("Replace by a copy with warnings: the share stops first (stopped, with the device), then the files change; a new share needs the check", async () => {
    const steps: [string, unknown][] = [];
    let s: Sharing | undefined;
    let link: SharedLink | undefined;
    // At each step of the store's Replace, the old link opens nothing.
    store = new SiteStore(root, { now: () => Date.now(), afterStep: async (step) => { steps.push([step, await s!.files(link!)]); } });
    s = mk();
    await on(s);
    const a = await kept({ "index.html": "v1" });
    await s.share(a.id, { until: "24h", device: "laptop" });
    link = [...s.lookup().links()][0]!;
    const next = await offered(a.id, EMAIL);
    const real = store.replace.bind(store);
    let before: unknown = "not called";
    vi.spyOn(store, "replace").mockImplementation(async (id, target, device) => {
      before = { files: await s!.files(link!), share: (await store.get(a.id))!.share ?? null, shared: s!.sharedCount() };
      return real(id, target, device);
    });
    expect((await s.replace(next.id, a.id, "phone")).ok).toBe(true);
    expect(before).toEqual({ files: null, share: null, shared: 0 });
    expect(steps).toEqual([["moved", null], ["written", null], ["old-removed", null]]);
    expect(await s.files(link)).toBeNull();
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(tunnel.addr).toBeNull();
    expect(lines().filter((l) => l.site === a.id).map((l) => l.event)).toEqual(["added", "kept", "shared", "stopped", "replaced"]);
    expect(lines("stopped")).toMatchObject([{ site: a.id, device: "phone" }]);
    expect(await s.share(a.id, { until: "24h", device: "laptop" })).toMatchObject({ ok: false, refusal: "not-checked" });
    expect(await s.share(a.id, { until: "24h", checked: true, device: "laptop" })).toMatchObject({ ok: true });
  });

  it("Replace by a copy with warnings of a site that is not shared: nothing stops", async () => {
    const s = mk();
    await on(s);
    const a = await kept(), b = await kept();
    await s.share(b.id, { until: "24h", device: "laptop" });
    const next = await offered(a.id, EMAIL);
    expect((await s.replace(next.id, a.id, "phone")).ok).toBe(true);
    expect(s.sharedCount()).toBe(1);
    expect(tunnel.stops).toBe(0);
    expect(lines("stopped")).toEqual([]);
  });

  it("Replace when the copy cannot be read: the share stops (as for a copy with warnings)", async () => {
    const s = mk();
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    const next = await offered(a.id);
    vi.spyOn(store, "get").mockImplementationOnce(() => Promise.reject(new Error("EIO")));
    expect((await s.replace(next.id, a.id, "phone")).ok).toBe(true);
    expect(s.sharedCount()).toBe(0);
    expect(lines("stopped")).toMatchObject([{ site: a.id, device: "phone" }]);
  });

  it("a second press of the same Replace stops nothing: a share made after the first press stays", async () => {
    let fail = true;
    store = new SiteStore(root, { now: () => Date.now(), afterStep: (step) => { if (step === "written" && fail) { fail = false; throw new Error("stop here"); } } });
    const s = mk();
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    const next = await offered(a.id, EMAIL);
    await expect(s.replace(next.id, a.id, "phone")).rejects.toThrow("stop here");
    expect(s.sharedCount()).toBe(0);
    expect(await s.share(a.id, { until: "24h", checked: true, device: "laptop" })).toMatchObject({ ok: true });
    expect((await s.replace(next.id, a.id, "phone")).ok).toBe(true);
    expect(s.sharedCount()).toBe(1);
    expect(lines("stopped")).toHaveLength(1);
    expect(await store.get(next.id)).toBeNull();
  });
});

describe("a console start", () => {
  async function sharedThenRestart(o: { until?: "24h" | "7d" } = {}): Promise<{ a: SiteRecord; b: SiteRecord }> {
    const s = mk();
    await on(s);
    const a = await kept(), b = await kept();
    await s.share(a.id, { until: o.until ?? "24h", device: "laptop" });
    await s.share(b.id, { until: "7d", device: "laptop" });
    s.close();
    tunnel = new FakeTunnel(); // a new console: no address in memory
    return { a, b };
  }

  it("sharing on, shares before their end date, strong protection: the old unit stops, a new tunnel (a new address), new keys", async () => {
    const { a, b } = await sharedThenRestart();
    vi.setSystemTime(T0 + HOUR);
    const s = mk();
    await s.start();
    expect(tunnel.stops).toBe(1);
    expect(tunnel.starts).toEqual([sock]);
    // A new key for each resumed share (in the record too); the old keys no longer open anything.
    expect([s.linkOf(a.id), s.linkOf(b.id)].sort()).toEqual([key(3), key(4)].map((k) => `https://words-1.trycloudflare.com/${k}/`));
    for (const id of [a.id, b.id]) {
      const k = s.linkOf(id)!.split("/").at(-2);
      expect((await store.get(id))!.share).toMatchObject({ linkKey: k, sharedAt: T0, device: "laptop" });
    }
    expect([...s.lookup().links()].map((l) => l.key).sort()).toEqual([key(3), key(4)]);
    for (const [id, old] of [[a.id, key(1)], [b.id, key(2)]] as const) {
      expect(await s.files({ key: old, siteId: id, until: T0 + 24 * HOUR })).toBeNull();
    }
    expect(lines("resumed")).toEqual([
      { at: T0 + HOUR, site: a.id, event: "resumed", until: T0 + 24 * HOUR, address: "https://words-1.trycloudflare.com" },
      { at: T0 + HOUR, site: b.id, event: "resumed", until: T0 + 7 * 24 * HOUR, address: "https://words-1.trycloudflare.com" },
    ].sort((x, y) => x.site.localeCompare(y.site)));
    // The timer runs from the start.
    await advance(s, 23 * HOUR);
    expect(s.linkOf(a.id)).toBeNull();
    expect(s.sharedCount()).toBe(1);
  });

  it("a share past its end date ends; the others resume", async () => {
    const { a, b } = await sharedThenRestart();
    vi.setSystemTime(T0 + 24 * HOUR);
    const s = mk();
    await s.start();
    expect(lines("ended")).toMatchObject([{ site: a.id, cause: "end date" }]);
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(s.linkOf(b.id)).not.toBeNull();
  });

  it("sharing off, no strong protection, or no tunnel: the shares end; no tunnel runs", async () => {
    const cases: [() => Promise<void>, string, TunnelErrorKind | null][] = [
      [() => writeJson(join(root, "sharing.json"), { on: false }), "sharing off", null],
      [async () => { protection = false; }, "protection", null],
      [async () => {}, "tunnel: timeout", "timeout"],
    ];
    for (const [setUp, cause, fail] of cases) {
      rmSync(root, { recursive: true, force: true });
      protection = true;
      const { a, b } = await sharedThenRestart();
      await setUp();
      tunnel.failStart = fail;
      const s = mk();
      await s.start();
      expect(s.sharedCount()).toBe(0);
      expect(lines("ended").map((l) => [l.site, l.cause]).sort()).toEqual([[a.id, cause], [b.id, cause]].sort());
      expect((await store.list()).every((r) => r.share === undefined)).toBe(true);
      expect(tunnel.addr).toBeNull();
      expect(tunnel.starts).toHaveLength(fail ? 1 : 0);
      // Only lost protection marks the stop (the Server page's warning) and turns sharing off.
      expect(s.protectionStopped(), cause).toBe(cause === "protection");
      expect(JSON.parse(readFileSync(join(root, "sharing.json"), "utf8")), cause).toEqual(
        cause === "protection" ? { on: false, stopped: "protection" } : { on: cause !== "sharing off" });
    }
  });

  it("the mark of lost protection is read at start; sharing on clears it", async () => {
    await writeJson(join(root, "sharing.json"), { on: false, stopped: "protection" });
    const s = mk();
    expect(s.protectionStopped()).toBe(false);
    await s.start();
    expect(s.protectionStopped()).toBe(true);
    await on(s);
    expect(s.protectionStopped()).toBe(false);
    const again = mk();
    await again.start();
    expect(again.protectionStopped()).toBe(false);
  });

  it("the console's stop: the tunnel stops and no timer runs; the shares stay for the next start", async () => {
    const s = mk({ protectionCheckMs: 30_000 });
    await on(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    const stops = tunnel.stops;
    await s.shutdown();
    expect(tunnel.stops).toBe(stops + 1);
    expect(tunnel.addr).toBeNull();
    expect((await store.get(a.id))!.share).toMatchObject({ linkKey: key(1) });
    expect(lines("ended")).toEqual([]);
    protection = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(lines("ended")).toEqual([]);
  });

  it("no shared site: the old unit stops, no tunnel starts", async () => {
    const s = mk();
    await s.start();
    expect(tunnel.stops).toBe(1);
    expect(tunnel.starts).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it("start() runs once: a second call is a no-op (no second stop, start or log line)", async () => {
    const { a, b } = await sharedThenRestart();
    const s = mk();
    const first = s.start();
    const second = s.start();
    await Promise.all([first, second]);
    await s.start();
    expect(tunnel.stops).toBe(1);
    expect(tunnel.starts).toEqual([sock]);
    expect(lines("resumed").map((l) => l.site).sort()).toEqual([a.id, b.id].sort());
  });

  it("the boot order: before the monitor's first check protection is false; start() after it resumes", async () => {
    const { a } = await sharedThenRestart();
    let monitorChecked = false;
    protection = true;
    const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => monitorChecked && protection, warn: () => {} });
    made.push(s);
    // The listener listens first (protection is not asked there) ...
    const l = await s.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
    expect(l.socket).toBe(sock);
    expect(lines("ended")).toEqual([]);
    // ... then the monitor's first check, then start().
    monitorChecked = true;
    await s.start();
    expect(s.linkOf(a.id)).toMatch(/^https:\/\/words-1\.trycloudflare\.com\/[0-9a-f]{32}\/$/);
    expect(s.linkOf(a.id)).not.toContain(key(1));
    expect(lines("ended")).toEqual([]);
    expect(s.protectionStopped()).toBe(false);
  });

  it("listen(): the old tunnel unit stops before the listen, also when the listen then fails", async () => {
    const s = mk();
    const seen: { stops: number; o: SitesListenerOpts }[] = [];
    await expect(s.listen(async (o) => { seen.push({ stops: tunnel.stops, o }); throw new Error("listen EACCES"); }))
      .rejects.toThrow("listen EACCES");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.stops).toBe(1);
    expect(seen[0]!.o.socket).toBe(sock);
    expect(tunnel.stops).toBe(1);
    // A stop that throws: a warning, and the listen still runs.
    const warned: string[] = [];
    tunnel.failStop = true;
    const t = new Sharing({ store, tunnel, socket: sock, protectionOk: () => true, warn: (w) => warned.push(w) });
    made.push(t);
    await t.listen(async (o) => { seen.push({ stops: tunnel.stops, o }); return { server: null as never, socket: o.socket, close: async () => {} }; });
    expect(seen[1]!.stops).toBe(2);
    expect(warned.join("\n")).toContain("the old tunnel unit did not stop");
  });

  it("listen(): an old unit not known to be gone (false or an error): sharing stays off until the next console start", async () => {
    const DID_NOT_START = "Sharing did not start. The old tunnel did not stop.";
    expect(TUNNEL_ERROR_LINES["old-unit"]).toBe("The old tunnel did not stop.");
    for (const how of ["false", "error"] as const) {
      rmSync(root, { recursive: true, force: true });
      keys = 0;
      const { a, b } = await sharedThenRestart();
      if (how === "false") tunnel.gone = false;
      else tunnel.failStop = true;
      const warned: string[] = [];
      const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => protection, now: () => Date.now(), newKey: () => key(++keys), warn: (w) => warned.push(w) });
      made.push(s);
      const l = await s.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
      expect(l.socket).toBe(sock);
      expect(warned.join("\n"), how).toContain("the old tunnel unit did not stop");
      // start(): the shares of the last run end; no new tunnel, no second stop.
      await s.start();
      expect(tunnel.starts, how).toEqual([]);
      expect(tunnel.stops, how).toBe(1);
      expect(s.sharedCount()).toBe(0);
      expect(lines("ended").map((x) => [x.site, x.cause]).sort(), how).toEqual([[a.id, "tunnel: old-unit"], [b.id, "tunnel: old-unit"]].sort());
      expect((await store.list()).every((r) => r.share === undefined)).toBe(true);
      expect(lines("resumed")).toEqual([]);
      // The Sharing row's cause, and the same refusal for Share and Turn on (no download).
      expect(await s.state(), how).toEqual({ on: true, shared: [], blocked: "old-unit" });
      expect(await s.share(a.id, { until: "24h", device: "laptop" })).toEqual({ ok: false, refusal: "tunnel", tunnel: "old-unit", error: DID_NOT_START });
      expect(await s.setOn(true, "laptop")).toEqual({ ok: false, refusal: "tunnel", tunnel: "old-unit", error: DID_NOT_START });
      expect(tunnel.ensures).toBe(0);
      expect(tunnel.starts).toEqual([]);
      // Turn off still works.
      tunnel.failStop = false;
      expect(await s.setOn(false, "laptop")).toEqual({ ok: true, on: false });
      expect(await s.setOn(true, "laptop")).toMatchObject({ ok: false, tunnel: "old-unit" });
    }
    // A next console start whose stop is answered: sharing works again.
    tunnel = new FakeTunnel();
    const next = mk();
    await next.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
    expect((await next.state()).blocked).toBeUndefined();
    await on(next);
  });
});

describe("the old unit with no site store (stopOldTunnel)", () => {
  const fakeSystemctl = (answer: "inactive" | "active" | null | "throw") => {
    const calls: string[][] = [];
    const systemctl: SystemctlRun = async (args) => {
      calls.push(args);
      if (args[0] === "stop") return { code: 0, stdout: "" };
      if (answer === "throw") throw new Error("spawn systemctl ENOENT");
      return answer === null ? null : { code: answer === "active" ? 0 : 3, stdout: `${answer}\n` };
    };
    return { calls, systemctl };
  };

  it("stops the fixed unit of the sites data folder; no store, no folder made", async () => {
    vi.useRealTimers();
    const folder = join(dir, "no-store-here");
    const f = fakeSystemctl("inactive");
    const warned: string[] = [];
    expect(await stopOldTunnel(folder, { systemctl: f.systemctl, warn: (w) => warned.push(w) })).toBe(true);
    expect(f.calls).toEqual([["stop", tunnelUnit(folder)], ["is-active", tunnelUnit(folder)]]);
    expect(tunnelUnit(folder)).toMatch(/^sites-tunnel-[0-9a-f]{12}\.scope$/);
    expect(warned).toEqual([]);
    expect(() => statSync(folder)).toThrow();
  });

  it("a failure is one log line; the call never throws", async () => {
    vi.useRealTimers();
    for (const answer of [null, "throw", "active"] as const) {
      const f = fakeSystemctl(answer);
      const warned: string[] = [];
      await expect(stopOldTunnel(join(dir, "x"), { systemctl: f.systemctl, warn: (w) => warned.push(w), stopWaitMs: 100 })).resolves.toBe(false);
      expect(warned, String(answer)).toHaveLength(1);
      expect(warned[0]).toMatch(/^\[sites\] the old tunnel unit/);
    }
  });
});

describe("the own domain", () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const TOKEN = b64({ a: "0123456789abcdef0123456789abcdef", t: "00000000-0000-0000-0000-000000000001", s: "c2VjcmV0LW9uZQ==" });
  const TOKEN2 = b64({ a: "0123456789abcdef0123456789abcdef", t: "00000000-0000-0000-0000-000000000002", s: "c2VjcmV0LXR3bw==" });
  const LINKS_HOST = "sites.example.com";
  const tokenFile = () => join(root, "tunnel", "token");
  const tunnelLog = () => { try { return readFileSync(join(root, "domain.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>); } catch { return []; } };
  const connected = async (s: Sharing) => {
    await on(s);
    expect(await s.connect(TOKEN, "laptop")).toEqual({ ok: true });
  };
  const withLinks = async (s: Sharing) => {
    await connected(s);
    expect(await s.addName({ host: LINKS_HOST, site: LINKS }, "laptop")).toEqual({ ok: true, host: LINKS_HOST, until: null });
  };
  const siteName = (s: Sharing, host: string, site: string, until = "stop", extra: Record<string, unknown> = {}) =>
    s.addName({ host, site, until, ...extra }, "laptop");

  it("Connect: sharing on, strong protection and a token's form first; the token file 0600 in a 0700 folder; never in the state or the log", async () => {
    const s = mk();
    expect(await s.connect(TOKEN, "laptop")).toMatchObject({ ok: false, refusal: "off", error: SHARE_LINES.off });
    await on(s);
    protection = false;
    expect(await s.connect(TOKEN, "laptop")).toMatchObject({ ok: false, refusal: "protection" });
    protection = true;
    for (const bad of ["", "abc", b64({ a: "x" }), 42, null, "A".repeat(5000)]) {
      expect(await s.connect(bad, "laptop"), String(bad).slice(0, 20)).toMatchObject({ ok: false, refusal: "not-token", error: "This is not a tunnel token." });
    }
    expect(tunnel.ownTokens).toEqual([]);
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    // As Cloudflare's page shows it: inside the install command (the last word is the token).
    expect(await s.connect(`  sudo cloudflared service install ${TOKEN}\n`, "laptop")).toEqual({ ok: true });
    expect(tunnel.ownTokens).toEqual([TOKEN]);
    expect(tunnel.starts.at(-1)).toBe(sock);
    expect(readFileSync(tokenFile(), "utf8")).toBe(TOKEN);
    expect(statSync(tokenFile()).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "tunnel")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    const state = s.domainState();
    expect(state).toEqual({ token: true, tunnel: "connected", address: `unix:${sock}`, names: [] });
    expect(tunnelLog()).toEqual([{ at: T0, event: "connected", device: "laptop" }]);
    for (const text of [JSON.stringify(state), JSON.stringify(await s.state()), readFileSync(join(root, "domain.jsonl"), "utf8"), logText()]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain("c2VjcmV0");
    }
  });

  it("Stop all sharing: the link shares and the site names stop; the name for links stays", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept(), b = await kept();
    expect((await s.share(a.id, { until: "24h", device: "laptop" })).ok).toBe(true);
    expect((await siteName(s, "www.example.com", b.id)).ok).toBe(true);
    expect(await s.stopAll("phone")).toBe(2);
    expect(s.domainState().names.map((n) => n.host)).toEqual([LINKS_HOST]);
    expect(s.ownHosts()).toEqual([LINKS_HOST]);
    expect(lines("stopped")).toEqual([
      { at: T0, site: a.id, event: "stopped", device: "phone" },
      { at: T0, site: b.id, event: "stopped", device: "phone", host: "www.example.com" },
    ]);
    expect(await s.stopAll("phone")).toBe(0);
  });

  it("Connect while test links are live: those shares stop first (the quick tunnel stops); the own tunnel starts", async () => {
    const s = mk();
    await on(s);
    const a = await kept();
    expect((await s.share(a.id, { until: "24h", device: "laptop" })).ok).toBe(true);
    expect(tunnel.addr).not.toBeNull();
    expect(await s.connect(TOKEN, "phone")).toEqual({ ok: true });
    expect(s.sharedCount()).toBe(0);
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(lines("stopped")).toEqual([{ at: T0, site: a.id, event: "stopped", device: "phone" }]);
    expect(tunnel.addr).toBeNull();
    expect(tunnel.connected()).toBe(true);
  });

  it("Connect that Cloudflare refuses: the tunnel's line; no token kept; the program stops", async () => {
    const s = mk();
    await on(s);
    tunnel.failOwn = "token";
    expect(await s.connect(TOKEN, "laptop")).toEqual({ ok: false, refusal: "tunnel", error: TUNNEL_ERROR_LINES.token, tunnel: "token" });
    expect(existsSync(tokenFile())).toBe(false);
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    expect(s.domainState()).toMatchObject({ token: false, tunnel: "off" });
    expect(tunnelLog()).toEqual([]);
    tunnel.failOwn = "no-answer";
    expect(await s.connect(TOKEN, "laptop")).toMatchObject({ ok: false, error: TUNNEL_ERROR_LINES["no-answer"] });
  });

  it("Replace: the new token once it is accepted; a refused one keeps the old token, which runs again", async () => {
    const s = mk();
    await connected(s);
    tunnel.failOwn = "token";
    expect(await s.connect(TOKEN2, "phone")).toMatchObject({ ok: false, tunnel: "token" });
    expect(readFileSync(tokenFile(), "utf8")).toBe(TOKEN);
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    tunnel.failOwn = null;
    expect(await s.reconnect()).toEqual({ ok: true });
    expect(tunnel.ownTokens.at(-1)).toBe(TOKEN);
    expect(await s.connect(TOKEN2, "phone")).toEqual({ ok: true });
    expect(readFileSync(tokenFile(), "utf8")).toBe(TOKEN2);
    expect(tunnelLog().map((l) => l.event)).toEqual(["connected", "replaced"]);
  });

  it("a refused Replace while the old tunnel ran: the old token starts again at once", async () => {
    const s = mk();
    await connected(s);
    let n = 0;
    const orig = tunnel.startOwn.bind(tunnel);
    tunnel.startOwn = async (o) => { n += 1; if (n === 1) { tunnel.ownTokens.push(readFileSync(o.tokenFile, "utf8")); throw new TunnelError("token"); } return orig(o); };
    expect(await s.connect(TOKEN2, "phone")).toMatchObject({ ok: false, tunnel: "token" });
    expect(tunnel.ownTokens).toEqual([TOKEN, TOKEN2, TOKEN]);
    expect(s.domainState()).toMatchObject({ token: true, tunnel: "connected" });
  });

  it("a share in the own mode: needs the name for links; its link is on that name; 30 days; the quick mode has no 30 days", async () => {
    const q = mk();
    await on(q);
    const a = await kept();
    expect(await q.share(a.id, { until: "30d", device: "laptop" })).toMatchObject({ ok: false, refusal: "not-understood" });
    q.close();
    const s = mk();
    await connected(s);
    expect(await s.share(a.id, { until: "24h", device: "laptop" })).toMatchObject({ ok: false, refusal: "no-links-name", error: "Save a name for links first." });
    expect(await s.addName({ host: LINKS_HOST, site: LINKS }, "laptop")).toMatchObject({ ok: true });
    const r = await s.share(a.id, { until: "30d", device: "laptop" });
    expect(r).toMatchObject({ ok: true, until: T0 + 30 * 24 * HOUR });
    if (!r.ok) throw new Error();
    expect(r.link).toMatch(new RegExp(`^https://${LINKS_HOST.replace(/\./g, "\\.")}/[0-9a-f]{32}/$`));
    expect(s.linkOf(a.id)).toBe(r.link);
    expect(tunnel.addr).toBeNull();
    expect(lines("shared").at(-1)).toMatchObject({ address: `https://${LINKS_HOST}`, until: T0 + 30 * 24 * HOUR });
    expect(s.route(LINKS_HOST)).toEqual({ kind: "links" });
  });

  it("the names: a public DNS name; 5 in all; one per name; a site name needs a kept site and 'I checked' for a site with warnings", async () => {
    const s = mk();
    await on(s);
    const a = await kept();
    expect(await siteName(s, "www.example.com", a.id)).toMatchObject({ ok: false, refusal: "not-connected" });
    await connected(s);
    for (const bad of ["127.0.0.1", "localhost", "x.trycloudflare.com", "example.com:8080", "*.example.com", "https://www.example.com"]) {
      expect(await siteName(s, bad, a.id), bad).toMatchObject({ ok: false, refusal: "bad-name" });
    }
    expect(await s.addName({ host: LINKS_HOST, site: LINKS, until: "24h" }, "laptop")).toMatchObject({ ok: false, refusal: "not-understood" });
    expect(await s.addName({ host: LINKS_HOST, site: LINKS, index: true }, "laptop")).toMatchObject({ ok: false, refusal: "not-understood" });
    expect(await siteName(s, "www.example.com", a.id, "forever")).toMatchObject({ ok: false, refusal: "not-understood" });
    expect(await siteName(s, "www.example.com", "s99999999")).toMatchObject({ ok: false, refusal: "no-site" });
    const w = await kept({ "index.html": "<p>a@b.example</p>" }, EMAIL);
    expect(await siteName(s, "promo.example.com", w.id)).toMatchObject({ ok: false, refusal: "not-checked" });
    expect(await siteName(s, "promo.example.com", w.id, "7d", { checked: true })).toEqual({ ok: true, host: "promo.example.com", until: T0 + 7 * 24 * HOUR });
    expect(await siteName(s, "WWW.Example.com", a.id, "stop", { index: true })).toEqual({ ok: true, host: "www.example.com", until: null });
    expect(await siteName(s, "www.example.com", w.id, "24h", { checked: true })).toMatchObject({ ok: false, refusal: "taken" });
    expect(await s.addName({ host: "www.example.com", site: LINKS }, "laptop")).toMatchObject({ ok: false, refusal: "taken" });
    expect(lines("public")).toEqual([
      { at: T0, site: w.id, event: "public", host: "promo.example.com", device: "laptop", until: T0 + 7 * 24 * HOUR, index: false },
      { at: T0, site: a.id, event: "public", host: "www.example.com", device: "laptop", until: null, index: true },
    ]);
    expect(await s.addName({ host: LINKS_HOST, site: LINKS }, "laptop")).toMatchObject({ ok: true });
    expect(await siteName(s, "a.example.com", a.id)).toMatchObject({ ok: true });
    expect(await siteName(s, "b.example.com", a.id)).toMatchObject({ ok: true });
    expect(await siteName(s, "c.example.com", a.id)).toMatchObject({ ok: false, refusal: "names-full", error: `${MAX_NAMES} names are in use. Remove one first.` });
    expect(s.domainState().names).toEqual([
      { host: "promo.example.com", site: w.id, until: T0 + 7 * 24 * HOUR, index: false },
      { host: "www.example.com", site: a.id, until: null, index: true },
      { host: LINKS_HOST, site: LINKS, until: null, index: false },
      { host: "a.example.com", site: a.id, until: null, index: false },
      { host: "b.example.com", site: a.id, until: null, index: false },
    ]);
    expect(JSON.parse(readFileSync(join(root, "domain.json"), "utf8")).names).toHaveLength(5);
    expect(statSync(join(root, "domain.json")).mode & 0o777).toBe(0o600);
  });

  it("route(): the quick mode takes only the quick tunnel's own name; the own mode its saved names; anything else nothing", async () => {
    const q = mk();
    await on(q);
    const a = await kept();
    expect(q.route("words-1.trycloudflare.com")).toBeNull();
    await q.share(a.id, { until: "24h", device: "laptop" });
    expect(q.route("words-1.trycloudflare.com")).toEqual({ kind: "links" });
    expect(q.route("words-2.trycloudflare.com")).toBeNull();
    expect(q.route(LINKS_HOST)).toBeNull();
    q.close();
    const s = mk();
    await withLinks(s);
    expect(await siteName(s, "www.example.com", a.id, "stop", { index: true })).toMatchObject({ ok: true });
    expect(s.route(LINKS_HOST)).toEqual({ kind: "links" });
    expect(s.route("www.example.com")).toEqual({ kind: "site", siteId: a.id, index: true });
    // The quick tunnel's name is not a name of the own mode.
    expect(s.route("words-1.trycloudflare.com")).toBeNull();
    expect(s.route("other.example.com")).toBeNull();
    expect(await s.siteFiles(a.id, "www.example.com")).toMatchObject({ files: new Map([["index.html", 11]]) });
    // A name gives only its own site.
    const b = await kept();
    expect(await s.siteFiles(b.id, "www.example.com")).toBeNull();
    expect(await s.siteFiles(a.id, LINKS_HOST)).toBeNull();
  });

  it("a site name's end date: the timer ends it (the ended line with the host); then nothing at that name", async () => {
    const s = mk();
    await connected(s);
    const a = await kept();
    expect(await siteName(s, "www.example.com", a.id, "24h")).toMatchObject({ ok: true, until: T0 + 24 * HOUR });
    await advance(s, 24 * HOUR - 1);
    expect(s.route("www.example.com")).not.toBeNull();
    await advance(s, 1);
    expect(s.route("www.example.com")).toBeNull();
    expect(lines("ended")).toEqual([{ at: T0 + 24 * HOUR, site: a.id, event: "ended", cause: "end date", host: "www.example.com" }]);
    expect(s.domainState().names).toEqual([]);
  });

  it("the person removes a name: a site name stops (the stopped line); the name for links stops every share", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await siteName(s, "www.example.com", a.id);
    expect((await s.share(a.id, { until: "7d", device: "laptop" })).ok).toBe(true);
    expect(await s.removeName("other.example.com", "phone")).toMatchObject({ ok: false, refusal: "no-name" });
    expect(await s.removeName("www.example.com", "phone")).toEqual({ ok: true });
    expect(lines("stopped")).toEqual([{ at: T0, site: a.id, event: "stopped", device: "phone", host: "www.example.com" }]);
    expect(s.sharedCount()).toBe(1);
    expect(await s.removeName(LINKS_HOST, "phone")).toEqual({ ok: true });
    expect(s.sharedCount()).toBe(0);
    expect((await store.get(a.id))!.share).toBeUndefined();
    expect(s.domainState().names).toEqual([]);
    // The own tunnel still runs (no share needed).
    expect(tunnel.connected()).toBe(true);
  });

  it("a new name for links in place of another: every share stops (their links change)", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    expect(await s.addName({ host: LINKS_HOST, site: LINKS }, "laptop")).toMatchObject({ ok: true });
    expect(s.sharedCount()).toBe(1);
    expect(await s.addName({ host: "go.example.com", site: LINKS }, "laptop")).toMatchObject({ ok: true, host: "go.example.com" });
    expect(s.sharedCount()).toBe(0);
    expect(s.domainState().names).toEqual([{ host: "go.example.com", site: LINKS, until: null, index: false }]);
  });

  it("Remove of a site ends its names; a Replace with warnings stops them first, one with no warning keeps them", async () => {
    const s = mk();
    await connected(s);
    const a = await kept();
    await siteName(s, "www.example.com", a.id);
    const o1 = await offered(a.id);
    expect((await s.replace(o1.id, a.id, "laptop")).ok).toBe(true);
    expect(s.route("www.example.com")).toMatchObject({ kind: "site", siteId: a.id });
    const o2 = await offered(a.id, EMAIL);
    expect((await s.replace(o2.id, a.id, "laptop")).ok).toBe(true);
    expect(s.route("www.example.com")).toBeNull();
    expect(lines("stopped")).toMatchObject([{ site: a.id, host: "www.example.com", device: "laptop" }]);
    const b = await kept();
    await siteName(s, "b.example.com", b.id);
    await s.remove(b.id, "phone");
    expect(s.route("b.example.com")).toBeNull();
    expect(s.domainState().names).toEqual([]);
  });

  it("Sharing off: every share and site name stops, the tunnel stops; the token and the name for links stay; on again: the own tunnel starts", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await siteName(s, "www.example.com", a.id);
    await s.share(a.id, { until: "24h", device: "laptop" });
    expect(await s.setOn(false, "phone")).toEqual({ ok: true, on: false });
    expect(s.sharedCount()).toBe(0);
    expect(tunnel.connected()).toBe(false);
    expect(s.domainState()).toEqual({ token: true, tunnel: "off", address: `unix:${sock}`, names: [{ host: LINKS_HOST, site: LINKS, until: null, index: false }] });
    expect(lines("stopped").map((l) => l.host ?? "share")).toEqual(["share", "www.example.com"]);
    expect(s.route(LINKS_HOST)).toEqual({ kind: "links" });
    expect(await s.setOn(true, "phone")).toEqual({ ok: true, on: true });
    expect(tunnel.ownTokens).toEqual([TOKEN, TOKEN]);
    expect(s.domainState().tunnel).toBe("connected");
  });

  it("lost strong protection: every share and site name ends, the own tunnel stops, the mark; the token stays", async () => {
    const s = mk({ protectionCheckMs: HOUR });
    await withLinks(s);
    const a = await kept();
    await siteName(s, "www.example.com", a.id);
    protection = false;
    await advance(s, HOUR);
    expect(tunnel.connected()).toBe(false);
    expect(s.protectionStopped()).toBe(true);
    expect(s.domainState().names.map((n) => n.host)).toEqual([LINKS_HOST]);
    expect(lines("ended")).toEqual([{ at: T0 + HOUR, site: a.id, event: "ended", cause: "protection", host: "www.example.com" }]);
    expect(existsSync(tokenFile())).toBe(true);
    // With no share and no site name, the running own tunnel alone keeps the check.
    const t = mk({ protectionCheckMs: HOUR });
    protection = true;
    await t.setOn(true, "laptop");
    await t.start();
    expect(tunnel.connected()).toBe(true);
    protection = false;
    await advance(t, HOUR);
    expect(tunnel.connected()).toBe(false);
  });

  it("the own tunnel stops by itself: the shares and names stay; the row says it stopped; 'Connect again' starts it", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await s.share(a.id, { until: "24h", device: "laptop" });
    tunnel.own = false;
    await s.tunnelExited();
    expect(s.sharedCount()).toBe(1);
    expect(s.domainState()).toMatchObject({ token: true, tunnel: "stopped", error: "exit" });
    expect(await s.share(a.id, { until: "7d", device: "laptop" })).toMatchObject({ ok: false, refusal: "not-connected" });
    expect(await s.reconnect()).toEqual({ ok: true });
    expect(s.domainState()).toMatchObject({ tunnel: "connected" });
    expect(s.domainState().error).toBeUndefined();
  });

  it("Disconnect: every share and site name stops, the tunnel stops, the token file goes; the quick mode is back", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await siteName(s, "www.example.com", a.id);
    await s.share(a.id, { until: "24h", device: "laptop" });
    expect(await s.disconnect("phone")).toEqual({ ok: true });
    expect(existsSync(tokenFile())).toBe(false);
    expect(tunnel.connected()).toBe(false);
    expect(s.sharedCount()).toBe(0);
    expect(s.route("www.example.com")).toBeNull();
    expect(s.route(LINKS_HOST)).toBeNull();
    expect(tunnelLog().map((l) => l.event)).toEqual(["connected", "disconnected"]);
    expect(s.domainState()).toMatchObject({ token: false, tunnel: "off" });
    // A share is a test link again.
    const r = await s.share(a.id, { until: "24h", device: "laptop" });
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.link).toMatch(/trycloudflare\.com/);
  });

  it("a console start in the own mode: the shares keep their keys, the own tunnel starts; past end dates end", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept(), b = await kept();
    const ra = await s.share(a.id, { until: "30d", device: "laptop" });
    await s.share(b.id, { until: "24h", device: "laptop" });
    await siteName(s, "www.example.com", a.id, "24h");
    await siteName(s, "promo.example.com", b.id, "stop");
    s.close();
    tunnel = new FakeTunnel();
    vi.setSystemTime(T0 + 25 * HOUR);
    const n = mk();
    await n.start();
    expect(tunnel.ownTokens).toEqual([TOKEN]);
    expect(tunnel.addr).toBeNull();
    expect(n.linkOf(a.id)).toBe(ra.ok ? ra.link : "");
    expect(n.linkOf(b.id)).toBeNull();
    expect(n.route("www.example.com")).toBeNull();
    expect(n.route("promo.example.com")).toMatchObject({ kind: "site", siteId: b.id });
    expect(lines("ended")).toEqual(expect.arrayContaining([
      expect.objectContaining({ site: b.id, cause: "end date" }),
      expect.objectContaining({ site: a.id, cause: "end date", host: "www.example.com" }),
    ]));
  });

  it("a console start: a site name whose site is gone is dropped (it does not count toward the 5 names)", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept(), b = await kept();
    await siteName(s, "www.example.com", a.id);
    await siteName(s, "promo.example.com", b.id);
    s.close();
    await store.remove(b.id, "laptop");
    tunnel = new FakeTunnel();
    const n = mk();
    await n.start();
    expect(n.domainState().names.map((x) => x.host)).toEqual([LINKS_HOST, "www.example.com"]);
    expect(n.route("promo.example.com")).toBeNull();
    expect(readFileSync(join(root, "domain.json"), "utf8")).not.toContain("promo.example.com");
  });

  it("a console start after a Replace with warnings made with no Sharing: the site's name ends; a name added after with I checked stays", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept(), w = await kept({ "index.html": "v1" }, EMAIL);
    await siteName(s, "www.example.com", a.id);
    vi.setSystemTime(T0 + HOUR);
    expect(await siteName(s, "promo.example.com", w.id, "stop", { checked: true })).toMatchObject({ ok: true });
    s.close();
    // No Sharing runs (its listener did not start): the Replace goes to the store only.
    vi.setSystemTime(T0 + 2 * HOUR);
    const o = await offered(a.id, EMAIL);
    expect((await store.replace(o.id, a.id, "laptop")).ok).toBe(true);
    expect(readFileSync(join(root, "domain.json"), "utf8")).toContain("www.example.com");
    tunnel = new FakeTunnel();
    const n = mk();
    await n.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
    await n.start();
    expect(n.route("www.example.com")).toBeNull();
    expect(n.route("promo.example.com")).toMatchObject({ kind: "site", siteId: w.id });
    expect(n.domainState().names.map((x) => x.host)).toEqual([LINKS_HOST, "promo.example.com"]);
    expect(readFileSync(join(root, "domain.json"), "utf8")).not.toContain("www.example.com");
    expect(lines("ended")).toContainEqual(expect.objectContaining({ site: a.id, host: "www.example.com", cause: "a copy with warnings" }));
  });

  it("listen(): a token.new that a stop during Connect left goes; the saved token stays", async () => {
    const s = mk();
    await connected(s);
    s.close();
    writeFileSync(join(root, "tunnel", "token.new"), TOKEN2, { mode: 0o600 });
    tunnel = new FakeTunnel();
    const n = mk();
    await n.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    expect(readFileSync(join(root, "tunnel", "token"), "utf8")).toBe(TOKEN);
    expect(n.domainState().token).toBe(true);
  });

  it("Connect whose token file cannot take its name: the tunnel stops, token.new goes, no token is saved", async () => {
    const s = mk();
    await on(s);
    mkdirSync(join(root, "tunnel", "token", "x"), { recursive: true });
    await expect(s.connect(TOKEN, "laptop")).rejects.toThrow();
    expect(tunnel.own).toBe(false);
    expect(existsSync(join(root, "tunnel", "token.new"))).toBe(false);
    expect(s.domainState()).toMatchObject({ token: false, tunnel: "off" });
  });

  it("a console start whose own tunnel does not start: the shares and names stay, the row says it stopped", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await s.share(a.id, { until: "7d", device: "laptop" });
    s.close();
    tunnel = new FakeTunnel();
    tunnel.failOwn = "no-answer";
    const n = mk();
    await n.start();
    expect(n.sharedCount()).toBe(1);
    expect(n.domainState()).toMatchObject({ tunnel: "stopped", error: "no-answer" });
  });

  it("a console start with sharing off or no protection: the shares and site names end; the tunnel does not start", async () => {
    const s = mk();
    await withLinks(s);
    const a = await kept();
    await s.share(a.id, { until: "7d", device: "laptop" });
    await siteName(s, "www.example.com", a.id);
    s.close();
    tunnel = new FakeTunnel();
    protection = false;
    const n = mk();
    await n.start();
    expect(tunnel.ownTokens).toEqual([]);
    expect(n.sharedCount()).toBe(0);
    expect(n.route("www.example.com")).toBeNull();
    expect(lines("ended").map((l) => l.cause)).toEqual(["protection", "protection"]);
  });

  it("Check: one GET of https://<name>/.well-known/sites-check/<nonce>, no redirect; it passes only with the listener's answer", async () => {
    const asked: { url: string; redirect: string }[] = [];
    let answer: (url: string, s: Sharing) => Response = () => new Response("", { status: 404 });
    let sharing!: Sharing;
    const checkFetch = async (url: string, init: { redirect: "manual"; signal: AbortSignal }) => {
      asked.push({ url, redirect: init.redirect });
      return answer(url, sharing);
    };
    sharing = new Sharing({ store, tunnel, socket: sock, protectionOk: () => protection, now: () => Date.now(), warn: () => {}, checkFetch, protectionCheckMs: 20 * 24 * HOUR });
    made.push(sharing);
    const s = sharing;
    expect(await s.check(LINKS_HOST)).toMatchObject({ ok: false, refusal: "no-name" });
    await withLinks(s);
    expect(await s.check("other.example.com")).toMatchObject({ ok: false, refusal: "no-name" });
    expect(asked).toEqual([]);
    // The listener's answer (the lookup's check for the host and nonce).
    answer = (url, sh) => {
      const u = new URL(url);
      const a = sh.lookup().check(u.hostname, u.pathname.slice(CHECK_PREFIX.length));
      return new Response(a ?? "", { status: a ? 200 : 404 });
    };
    expect(await s.check(LINKS_HOST)).toEqual({ ok: true, reaches: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.url).toMatch(new RegExp(`^https://${LINKS_HOST.replace(/\./g, "\\.")}/\\.well-known/sites-check/[0-9a-f]{32}$`));
    expect(asked[0]!.redirect).toBe("manual");
    // After the check, its nonce is no longer answered.
    expect(s.lookup().check(LINKS_HOST, new URL(asked[0]!.url).pathname.slice(CHECK_PREFIX.length))).toBeNull();
    for (const other of [
      () => new Response("someone else", { status: 200 }),
      () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } }),
      () => new Response("x".repeat(1000), { status: 200 }),
      () => { throw new TypeError("fetch failed"); },
    ]) {
      answer = other;
      expect(await s.check(LINKS_HOST)).toEqual({ ok: true, reaches: false });
    }
    // Two presses at the same time: one GET, the same answer for both.
    answer = (url, sh) => {
      const u = new URL(url);
      const a = sh.lookup().check(u.hostname, u.pathname.slice(CHECK_PREFIX.length));
      return new Response(a ?? "", { status: a ? 200 : 404 });
    };
    const before = asked.length;
    expect(await Promise.all([s.check(LINKS_HOST), s.check(LINKS_HOST)])).toEqual([{ ok: true, reaches: true }, { ok: true, reaches: true }]);
    expect(asked).toHaveLength(before + 1);
    tunnel.own = false;
    expect(await s.check(LINKS_HOST)).toMatchObject({ ok: false, refusal: "not-connected" });
  });
});

describe("the Server page's warning", () => {
  it("one warning while the mark of lost protection is set; none else", () => {
    expect(sharingStoppedWarning({ protectionStopped: () => false })).toBeNull();
    const w = sharingStoppedWarning({ protectionStopped: () => true });
    expect(w).toMatchObject({ id: "sites-sharing-stopped", level: "warn", title: "Sharing stopped: strong protection is off." });
    expect(`${w!.title} ${w!.text} ${w!.todo}`).not.toMatch(/sandbox|container|isolated|encrypted|vault|\bsafe\b/i);
    expect(`${w!.text} ${w!.todo}`).not.toContain("http");
  });
});

it("a console start: the resumed share's new link opens the site; the old link is the same empty 404", async () => {
  vi.useRealTimers();
  const first = new Sharing({ store, tunnel, socket: sock, protectionOk: () => true, newKey: () => key(++keys), warn: () => {} });
  made.push(first);
  await on(first);
  const a = await kept({ "index.html": "<h1>Again</h1>" });
  const r = await first.share(a.id, { until: "24h", device: "laptop" });
  if (!r.ok) throw new Error(r.error);
  first.close();
  tunnel = new FakeTunnel();
  const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => true, newKey: () => key(++keys), warn: () => {} });
  made.push(s);
  const l = await s.listen();
  try {
    await s.start();
    const link = s.linkOf(a.id)!;
    expect(link).not.toBe(r.link);
    const get = (p: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ socketPath: l.socket, path: p, agent: false, headers: { host: new URL(link).host } }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => { body += c.toString(); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject).end();
    });
    expect(await get(new URL(link).pathname)).toEqual({ status: 200, body: "<h1>Again</h1>" });
    expect(await get(new URL(r.link).pathname)).toEqual({ status: 404, body: "" });
  } finally {
    await l.close();
  }
});

it("with the share listener (listen(), on its socket): the link opens the site; after the stop, the same empty 404", async () => {
  vi.useRealTimers();
  const s = new Sharing({ store, tunnel, socket: sock, protectionOk: () => true, warn: () => {} });
  made.push(s);
  const l = await s.listen();
  try {
    expect(l.socket).toBe(sock);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    await on(s);
    const a = await kept({ "index.html": "<h1>Shared</h1>" });
    const r = await s.share(a.id, { until: "24h", device: "laptop" });
    if (!r.ok) throw new Error(r.error);
    const path = new URL(r.link).pathname;
    const get = (p: string, host = new URL(r.link).host) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      request({ socketPath: l.socket, path: p, agent: false, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (c: Buffer) => { body += c.toString(); });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      }).on("error", reject).end();
    });
    expect(await get(path)).toEqual({ status: 200, body: "<h1>Shared</h1>" });
    // Another host (none, another quick tunnel's name, the console's address): the empty 404.
    for (const host of ["localhost", "127.0.0.1:3100", "words-9.trycloudflare.com", "sites.example.com"]) {
      expect(await get(path, host), host).toEqual({ status: 404, body: "" });
    }
    await s.stop(a.id, "laptop");
    expect(await get(path)).toEqual({ status: 404, body: "" });
  } finally {
    await l.close();
  }
});
