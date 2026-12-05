// server/sites/api.test.ts — the routes of the kept sites: for the paired person only; the list
// shows kept sites; Remove takes only a kept site and logs the device. The sharing routes (4d): the
// switch, a share, a stop, stop all, each refusal, the link only to the person. Made-up folders and
// a made-up tunnel only.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { CHECK_LINES, CONSOLE_NAME, OWN_TUNNEL_STOPPED, registerSitesApi, SITES_OFF } from "./api.js";
import { SHARE_LINES, Sharing, UNTIL_MS, type TunnelLike } from "./sharing.js";
import { NO_SITE, SiteStore, type SiteRecord } from "./store.js";
import { TUNNEL_ERROR_LINES, TunnelError, type TunnelErrorKind } from "./tunnel.js";

let base: string;
let app: FastifyInstance;
let sites: SiteStore;
let user: Record<string, string>;
let clock: number;

const worker = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" };
const lead = { [AGENT_HEADER]: "lead-app", [AGENT_TOKEN_HEADER]: "tok-lead" };
const master = { [AGENT_HEADER]: "fleet-master", [AGENT_TOKEN_HEADER]: "tok-master" };

function rec(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return { id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, cwd: base, ...over };
}

async function offer(title = "Landing page"): Promise<SiteRecord> {
  const d = await sites.begin();
  await d.add("index.html", Buffer.from("<h1>Hi</h1>"));
  await d.add("img/a.png", Buffer.alloc(2048));
  return d.finish({ title, agentId: "a1", agentName: "Shop front", warnings: [{ file: "index.html", kind: "email" }] });
}
async function kept(title?: string): Promise<SiteRecord> {
  const r = await offer(title);
  await sites.keep(r.id, "laptop");
  return r;
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "sites-api-"));
  clock = 1_000;
  sites = new SiteStore(join(base, "sites"), { now: () => clock });
  const agents = new SessionStore(join(base, "agents"));
  const devices = new DeviceStore(join(base, "devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } });
  await agents.save(rec("a1", { label: "Shop front" }));
  await agents.save(rec("lead-app", { kind: "lead", hookToken: "tok-lead" }));
  await agents.save(rec("fleet-master", { kind: "fleet-master", hookToken: "tok-master" }));
  app = Fastify();
  registerSitesApi(app, { gate, sites });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  rmSync(base, { recursive: true, force: true });
});

const call = (method: "GET" | "POST", url: string, headers: Record<string, string>) => app.inject({ method, url, headers });

describe("the sites routes", () => {
  it("each route is for the paired person only: an agent, a lead and the master are refused, nothing changes", async () => {
    const site = await kept();
    const routes: ["GET" | "POST", string][] = [["GET", "/api/sites"], ["GET", `/api/sites/${site.id}`], ["POST", `/api/sites/${site.id}/remove`]];
    for (const [method, url] of routes) {
      for (const headers of [{}, worker, lead, master, { ...user, ...worker }, { ...user, ...lead }, { ...user, ...master }]) {
        expect((await call(method, url, headers)).statusCode, `${method} ${url} ${Object.keys(headers).join(",")}`).toBe(403);
      }
    }
    expect(await sites.get(site.id)).toMatchObject({ state: "kept" });
    for (const [method, url] of routes) expect((await call(method, url, user)).statusCode, `${method} ${url}`).toBe(200);
  });

  it("with no gate every route answers 403", async () => {
    const off = Fastify();
    registerSitesApi(off, { sites });
    await off.ready();
    for (const [method, url] of [["GET", "/api/sites"], ["GET", "/api/sites/s00000001"], ["POST", "/api/sites/s00000001/remove"]] as const) {
      const res = await off.inject({ method, url, headers: user });
      expect([res.statusCode, res.json()]).toEqual([403, NEEDS_CHIEF]);
    }
    await off.close();
  });

  it("with no store (Sites off on this console) every route answers 503 to the person, 403 to others", async () => {
    const off = Fastify();
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices: new DeviceStore(join(base, "devices.json")), agents: new SessionStore(join(base, "agents")) } });
    registerSitesApi(off, { gate });
    await off.ready();
    for (const [method, url] of [["GET", "/api/sites"], ["GET", "/api/sites/s00000001"], ["POST", "/api/sites/s00000001/remove"]] as const) {
      const res = await off.inject({ method, url, headers: user });
      expect([res.statusCode, res.json()]).toEqual([503, SITES_OFF]);
      expect((await off.inject({ method, url, headers: worker })).statusCode).toBe(403);
    }
    await off.close();
  });

  it("GET list: the kept sites only, the last kept first, with the counts", async () => {
    const a = await kept("First");
    clock = 2_000;
    const b = await kept("Second");
    await offer("Offered");
    const res = await call("GET", "/api/sites", user);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sites: [
      { id: b.id, title: "Second", agentId: "a1", agentName: "Shop front", created: 2_000, keptAt: 2_000, state: "kept", files: 2, bytes: 11 + 2048 },
      { id: a.id, title: "First", agentId: "a1", agentName: "Shop front", created: 1_000, keptAt: 1_000, state: "kept", files: 2, bytes: 11 + 2048 },
    ] });
  });

  it("GET one: the file list and the warnings; a bad id 400, a missing site 404", async () => {
    const site = await kept();
    const res = await call("GET", `/api/sites/${site.id}`, user);
    expect(res.json()).toMatchObject({ id: site.id, files: 2, fileList: site.files, warnings: [{ file: "index.html", kind: "email" }] });
    for (const bad of ["S00000001", "s0000000", "s00000001x", "%2e%2e%2fx", "s0000000%2F"]) {
      expect((await call("GET", `/api/sites/${bad}`, user)).statusCode, bad).toBe(400);
    }
    const missing = await call("GET", "/api/sites/s99999999", user);
    expect([missing.statusCode, missing.json()]).toEqual([404, { error: NO_SITE }]);
  });

  it("Remove: a kept site goes, the log names the device; an offered copy or a missing site is 404", async () => {
    const site = await kept();
    const offered = await offer();
    expect((await call("POST", `/api/sites/${offered.id}/remove`, user)).statusCode).toBe(404);
    expect(await sites.get(offered.id)).toMatchObject({ state: "offered" });
    clock = 9_000;
    const res = await call("POST", `/api/sites/${site.id}/remove`, user);
    expect([res.statusCode, res.json()]).toEqual([200, { ok: true, id: site.id }]);
    expect(existsSync(join(sites.root, site.id))).toBe(false);
    const last = readFileSync(join(sites.root, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
    expect(last).toEqual({ at: 9_000, site: site.id, event: "removed", device: "laptop" });
    expect((await call("POST", `/api/sites/${site.id}/remove`, user)).statusCode).toBe(404);
    expect((await call("POST", "/api/sites/bad/remove", user)).statusCode).toBe(400);
  });

  it("there is no route to keep or replace: those are the answer of the site ticket", async () => {
    const site = await offer();
    for (const verb of ["keep", "replace"]) expect((await call("POST", `/api/sites/${site.id}/${verb}`, user)).statusCode).toBe(404);
    expect(await sites.get(site.id)).toMatchObject({ state: "offered" });
  });
});

// ------------------------------------------------------------- sharing (spec 4d)

class FakeTunnel implements TunnelLike {
  addr: string | null = null;
  starts = 0;
  failEnsure: TunnelErrorKind | null = null;
  failStart: TunnelErrorKind | null = null;
  async ensureProgram(): Promise<string> {
    if (this.failEnsure) throw new TunnelError(this.failEnsure);
    return "/made/up/program";
  }
  async start(): Promise<string> {
    this.starts += 1;
    if (this.failStart) throw new TunnelError(this.failStart);
    this.addr = `https://words-${this.starts}.trycloudflare.com`;
    return this.addr;
  }
  gone = true;
  async stop(): Promise<boolean> { this.addr = null; this.own = false; return this.gone; }
  address(): string | null { return this.addr; }
  own = false;
  failOwn: TunnelErrorKind | null = null;
  async startOwn(): Promise<void> {
    if (this.failOwn) throw new TunnelError(this.failOwn);
    this.own = true;
  }
  connected(): boolean { return this.own; }
}

describe("the sharing routes", () => {
  let shareApp: FastifyInstance;
  let sharing: Sharing;
  let tunnel: FakeTunnel;
  let protection: boolean;
  let checkAsked: string[];
  const LINK = /^https:\/\/words-\d+\.trycloudflare\.com\/[0-9a-f]{32}\/$/;
  const ROUTES: [string, Record<string, unknown>][] = [
    ["/api/sites/sharing", { on: true }],
    ["/api/sites/s00000001/share", { until: "24h", checked: true }],
    ["/api/sites/s00000001/stop", {}],
    ["/api/sites/stop-all", {}],
  ];
  const post = (url: string, payload: unknown, headers: Record<string, string> = user) =>
    shareApp.inject({ method: "POST", url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  const list = async () => (await shareApp.inject({ method: "GET", url: "/api/sites", headers: user })).json() as {
    sites: { id: string; share?: { until: number; link: string | null } }[]; sharing: { on: boolean; ready: boolean };
  };
  const turnOn = async () => expect((await post("/api/sites/sharing", { on: true })).json()).toEqual({ ok: true, on: true });
  const logText = () => { try { return readFileSync(join(sites.root, "log.jsonl"), "utf8"); } catch { return ""; } };

  beforeEach(async () => {
    tunnel = new FakeTunnel();
    protection = true;
    checkAsked = [];
    sharing = new Sharing({
      store: sites, tunnel, socket: join(base, "sites", "tunnel", "listener.sock"), protectionOk: () => protection, now: () => clock, warn: () => {},
      checkFetch: async (url) => { checkAsked.push(url); return new Response("", { status: 404 }); },
    });
    const agents = new SessionStore(join(base, "agents"));
    const devices = new DeviceStore(join(base, "devices.json"));
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } });
    shareApp = Fastify();
    registerSitesApi(shareApp, { gate, sites, sharing });
    await shareApp.ready();
  });
  afterEach(async () => {
    sharing.close();
    await shareApp.close();
  });

  it("each route is for the paired person only: no credential, an agent, a lead and the master get 403; nothing changes", async () => {
    await turnOn();
    const site = await kept();
    expect((await post(`/api/sites/${site.id}/share`, { until: "24h", checked: true })).statusCode).toBe(200);
    const routes: [string, Record<string, unknown>][] = [
      ["/api/sites/sharing", { on: false }], [`/api/sites/${site.id}/share`, { until: "7d", checked: true }], [`/api/sites/${site.id}/stop`, {}], ["/api/sites/stop-all", {}],
    ];
    for (const [url, body] of routes) {
      for (const headers of [{}, worker, lead, master, { ...user, ...worker }, { ...user, ...lead }, { ...user, ...master }]) {
        const r = await post(url, body, headers);
        expect(r.statusCode, `${url} ${Object.keys(headers).join(",")}`).toBe(403);
        expect(r.body).not.toContain("trycloudflare");
      }
    }
    for (const headers of [worker, lead, master]) {
      const r = await shareApp.inject({ method: "GET", url: "/api/sites", headers });
      expect(r.statusCode).toBe(403);
      expect(r.body).not.toContain("trycloudflare");
    }
    expect(sharing.sharedCount()).toBe(1);
    expect((await sharing.state()).on).toBe(true);
  });

  it("with no gate: 403 NEEDS_CHIEF; with no store: 503 SITES_OFF to the person, 403 to an agent", async () => {
    const noGate = Fastify();
    registerSitesApi(noGate, { sites, sharing });
    const noStore = Fastify();
    const gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices: new DeviceStore(join(base, "devices.json")), agents: new SessionStore(join(base, "agents")) } });
    registerSitesApi(noStore, { gate });
    await noGate.ready();
    await noStore.ready();
    for (const [url, payload] of ROUTES) {
      const a = await noGate.inject({ method: "POST", url, headers: user, payload });
      expect([url, a.statusCode, a.json()]).toEqual([url, 403, NEEDS_CHIEF]);
      const b = await noStore.inject({ method: "POST", url, headers: user, payload });
      expect([url, b.statusCode, b.json()]).toEqual([url, 503, SITES_OFF]);
      expect((await noStore.inject({ method: "POST", url, headers: worker, payload })).statusCode, url).toBe(403);
    }
    await noGate.close();
    await noStore.close();
  });

  it("a bad body or a bad id: 400, nothing changes (unknown keys are refused)", async () => {
    await turnOn();
    const site = await kept();
    const bad: [string, unknown][] = [
      ["/api/sites/sharing", {}], ["/api/sites/sharing", { on: "yes" }], ["/api/sites/sharing", { on: true, x: 1 }], ["/api/sites/sharing", []], ["/api/sites/sharing", undefined],
      [`/api/sites/${site.id}/share`, { until: "30d", checked: true }], [`/api/sites/${site.id}/share`, { until: "24h" }],
      [`/api/sites/${site.id}/share`, { until: "24h", checked: "yes" }], [`/api/sites/${site.id}/share`, { until: "24h", checked: true, link: "x" }],
      [`/api/sites/${site.id}/share`, undefined], ["/api/sites/S00000001/share", { until: "24h", checked: true }], ["/api/sites/s0000000/share", { until: "24h", checked: true }],
      [`/api/sites/${site.id}/stop`, { x: 1 }], ["/api/sites/bad/stop", {}], ["/api/sites/stop-all", { all: true }],
    ];
    for (const [url, body] of bad) {
      const r = await post(url, body);
      expect([url, JSON.stringify(body), r.statusCode, r.json()]).toEqual([url, JSON.stringify(body), 400, { error: "The request was not understood." }]);
    }
    expect(sharing.sharedCount()).toBe(0);
    expect(tunnel.starts).toBe(0);
  });

  it("the switch: on gets the program; no strong protection: one line; a tunnel error: the cause on its own line; off", async () => {
    protection = false;
    const refused = await post("/api/sites/sharing", { on: true });
    expect([refused.statusCode, refused.json()]).toEqual([409, { error: SHARE_LINES.protection }]);
    protection = true;
    for (const kind of ["download", "check", "arch"] as TunnelErrorKind[]) {
      tunnel.failEnsure = kind;
      const r = await post("/api/sites/sharing", { on: true });
      expect([kind, r.statusCode, r.json()]).toEqual([kind, 502, { error: "Sharing did not start.", cause: TUNNEL_ERROR_LINES[kind] }]);
    }
    expect((await list()).sharing).toEqual({ on: false, ready: true });
    tunnel.failEnsure = null;
    await turnOn();
    expect((await list()).sharing).toEqual({ on: true, ready: true });
    protection = false;
    expect((await list()).sharing).toEqual({ on: true, ready: false });
    protection = true;
    const off = await post("/api/sites/sharing", { on: false });
    expect([off.statusCode, off.json()]).toEqual([200, { ok: true, on: false }]);
    expect((await list()).sharing).toEqual({ on: false, ready: true });
  });

  it("an old tunnel unit that did not stop at the console start: the list's cause; the switch and Share refuse with it", async () => {
    tunnel.gone = false;
    await sharing.listen(async (o) => ({ server: null as never, socket: o.socket, close: async () => {} }));
    const cause = TUNNEL_ERROR_LINES["old-unit"];
    expect((await list()).sharing).toEqual({ on: false, ready: true, error: "Sharing did not start.", cause });
    const r = await post("/api/sites/sharing", { on: true });
    expect([r.statusCode, r.json()]).toEqual([502, { error: "Sharing did not start.", cause }]);
    const site = await kept();
    const sh = await post(`/api/sites/${site.id}/share`, { until: "24h", checked: true });
    expect([sh.statusCode, sh.json()]).toEqual([502, { error: `Sharing did not start. ${cause}` }]);
    expect(tunnel.starts).toBe(0);
    expect(cause).toBe("The old tunnel did not stop.");
  });

  it("share: the end date and the link; each refusal is one short line", async () => {
    const site = await kept();
    const share = (id: string, body: Record<string, unknown> = { until: "24h", checked: true }) => post(`/api/sites/${id}/share`, body);
    const refusal = async (id: string, status: number, error: string, body?: Record<string, unknown>) => {
      const r = await share(id, body);
      expect([id, r.statusCode, r.json()]).toEqual([id, status, { error }]);
    };
    await refusal(site.id, 409, SHARE_LINES.off);
    await turnOn();
    protection = false;
    await refusal(site.id, 409, SHARE_LINES.protection);
    protection = true;
    await refusal(site.id, 409, SHARE_LINES["not-checked"], { until: "24h", checked: false });
    await refusal("s99999999", 404, NO_SITE);
    const offered = await offer();
    await refusal(offered.id, 404, NO_SITE);
    tunnel.failStart = "timeout";
    await refusal(site.id, 502, `Sharing did not start. ${TUNNEL_ERROR_LINES.timeout}`);
    tunnel.failStart = null;
    clock = 5_000;
    const ok = await share(site.id, { until: "7d", checked: true });
    expect(ok.statusCode).toBe(200);
    const body = ok.json() as { until: number; link: string };
    expect(Object.keys(body).sort()).toEqual(["link", "until"]);
    expect(body.until).toBe(5_000 + UNTIL_MS["7d"]);
    expect(body.link).toMatch(LINK);
    // Ten shared sites at most.
    for (let i = 0; i < 9; i += 1) expect((await share((await kept(`Site ${i}`)).id)).statusCode).toBe(200);
    await refusal((await kept("Eleventh")).id, 409, SHARE_LINES.full);
    for (const line of [...Object.values(SHARE_LINES), ...Object.values(TUNNEL_ERROR_LINES)]) {
      expect(line.length, line).toBeLessThan(70);
      expect(line).not.toMatch(/sandbox|container|isolated|encrypted|vault|\bsafe\b/i);
    }
  });

  it("the link: only in the share answer and the person's list; never in one site's answer, a stop, the log", async () => {
    await turnOn();
    const site = await kept(), other = await kept("Other");
    const { link, until } = (await post(`/api/sites/${site.id}/share`, { until: "24h", checked: true })).json() as { link: string; until: number };
    const key = link.split("/").at(-2)!;
    const rows = await list();
    expect(rows.sites.find((r) => r.id === site.id)!.share).toEqual({ until, link });
    expect(rows.sites.find((r) => r.id === other.id)!.share).toBeUndefined();
    const one = await call("GET", `/api/sites/${site.id}`, user);
    expect(one.body).not.toContain(key);
    expect(one.body).not.toContain("trycloudflare");
    expect(logText()).not.toContain(key);
    expect(logText().split("\n").filter((l) => l.includes("trycloudflare")).map((l) => JSON.parse(l).event)).toEqual(["shared"]);
    const stop = await post(`/api/sites/${site.id}/stop`, {});
    expect([stop.statusCode, stop.json()]).toEqual([200, { ok: true, stopped: true }]);
    expect((await post(`/api/sites/${site.id}/stop`, undefined)).json()).toEqual({ ok: true, stopped: false });
    expect((await list()).sites.every((r) => r.share === undefined)).toBe(true);
    expect(logText()).not.toContain(key);
  });

  it("stop all: every share stops; Remove of a shared site stops its share first", async () => {
    await turnOn();
    const a = await kept(), b = await kept(), c = await kept();
    for (const s of [a, b, c]) expect((await post(`/api/sites/${s.id}/share`, { until: "24h", checked: true })).statusCode).toBe(200);
    const removed = await post(`/api/sites/${c.id}/remove`, undefined);
    expect([removed.statusCode, removed.json()]).toEqual([200, { ok: true, id: c.id }]);
    const events = logText().trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.site === c.id).map((l) => l.event);
    expect(events.slice(-3)).toEqual(["shared", "stopped", "removed"]);
    expect(sharing.sharedCount()).toBe(2);
    const all = await post("/api/sites/stop-all", {});
    expect([all.statusCode, all.json()]).toEqual([200, { ok: true, stopped: 2 }]);
    expect((await post("/api/sites/stop-all", undefined)).json()).toEqual({ ok: true, stopped: 0 });
    expect(sharing.sharedCount()).toBe(0);
    expect(tunnel.addr).toBeNull();
  });

  // --------------------------------------------------------------- the own domain (spec 5)

  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
  const TOKEN = b64({ a: "0123456789abcdef0123456789abcdef", t: "00000000-0000-0000-0000-000000000001", s: "c2VjcmV0LW9uZQ==" });
  const SOCK = () => join(base, "sites", "tunnel", "listener.sock");
  const tunnelPost = (body: unknown, headers?: Record<string, string>) => post("/api/sites/tunnel", body, headers);
  const fullList = async () => (await shareApp.inject({ method: "GET", url: "/api/sites", headers: user })).json() as { domain: Record<string, unknown> };

  it("the own-domain routes are for the paired person only: an agent, a lead and the master get 403; nothing changes", async () => {
    await turnOn();
    expect((await tunnelPost({ action: "connect", token: TOKEN })).statusCode).toBe(200);
    expect((await post("/api/sites/names", { host: "sites.example.com", site: "links" })).statusCode).toBe(200);
    const site = await kept();
    const routes: [string, unknown][] = [
      ["/api/sites/tunnel", { action: "disconnect" }], ["/api/sites/tunnel", { action: "replace", token: TOKEN }], ["/api/sites/tunnel", { action: "again" }],
      ["/api/sites/names", { host: "www.example.com", site: site.id, until: "stop" }], ["/api/sites/names/sites.example.com/remove", {}],
      ["/api/sites/names/sites.example.com/check", {}],
    ];
    for (const [url, body] of routes) {
      for (const headers of [{}, worker, lead, master, { ...user, ...worker }, { ...user, ...lead }, { ...user, ...master }]) {
        const r = await post(url, body, headers);
        expect(r.statusCode, `${url} ${Object.keys(headers).join(",")}`).toBe(403);
        expect(r.body).not.toContain("example.com");
      }
    }
    for (const headers of [worker, lead, master]) {
      const r = await shareApp.inject({ method: "GET", url: "/api/sites", headers });
      expect(r.statusCode).toBe(403);
      expect(r.body).not.toContain("listener.sock");
    }
    expect(sharing.domainState()).toMatchObject({ token: true, tunnel: "connected", names: [{ host: "sites.example.com" }] });
    expect(checkAsked).toEqual([]);
  });

  it("Connect, Replace, Connect again, Disconnect: the domain in the answer and the list; never the token", async () => {
    const bad: unknown[] = [
      {}, { action: "connect" }, { action: "connect", token: "" }, { action: "connect", token: 5 }, { action: "connect", token: "x".repeat(9000) },
      { action: "again", token: TOKEN }, { action: "disconnect", x: 1 }, { action: "start" }, { action: "connect", token: TOKEN, device: "x" }, undefined, [],
    ];
    for (const body of bad) {
      const r = await tunnelPost(body);
      expect([JSON.stringify(body)?.slice(0, 40), r.statusCode, r.json()]).toEqual([JSON.stringify(body)?.slice(0, 40), 400, { error: "The request was not understood." }]);
    }
    const off = await tunnelPost({ action: "connect", token: TOKEN });
    expect([off.statusCode, off.json()]).toEqual([409, { error: SHARE_LINES.off }]);
    await turnOn();
    const notToken = await tunnelPost({ action: "connect", token: "hello" });
    expect([notToken.statusCode, notToken.json()]).toEqual([409, { error: SHARE_LINES["not-token"] }]);
    tunnel.failOwn = "token";
    const refused = await tunnelPost({ action: "connect", token: TOKEN });
    expect([refused.statusCode, refused.json()]).toEqual([502, { error: TUNNEL_ERROR_LINES.token }]);
    tunnel.failOwn = null;
    const ok = await tunnelPost({ action: "connect", token: `cloudflared service install ${TOKEN}` });
    expect([ok.statusCode, ok.json()]).toEqual([200, { ok: true, domain: { token: true, tunnel: "connected", address: `unix:${SOCK()}`, names: [] } }]);
    expect((await fullList()).domain).toEqual({ token: true, tunnel: "connected", address: `unix:${SOCK()}`, names: [] });
    // The program stops by itself: the row's line; Connect again.
    tunnel.own = false;
    await sharing.tunnelExited();
    expect((await fullList()).domain).toMatchObject({ tunnel: "stopped", error: OWN_TUNNEL_STOPPED });
    expect((await tunnelPost({ action: "again" })).json()).toMatchObject({ ok: true, domain: { tunnel: "connected" } });
    expect((await tunnelPost({ action: "replace", token: TOKEN })).statusCode).toBe(200);
    const gone = await tunnelPost({ action: "disconnect" });
    expect([gone.statusCode, gone.json()]).toEqual([200, { ok: true, domain: { token: false, tunnel: "off", address: `unix:${SOCK()}`, names: [] } }]);
    const files = [join(sites.root, "domain.jsonl"), join(sites.root, "log.jsonl"), join(sites.root, "sharing.json")].filter(existsSync).map((f) => readFileSync(f, "utf8")).join("\n");
    expect(files).not.toContain(TOKEN);
    expect(files).not.toContain("c2VjcmV0");
  });

  it("names: the name for links, a name of one site, remove; 30 days for a share only on the own tunnel", async () => {
    await turnOn();
    const site = await kept();
    const quick30 = await post(`/api/sites/${site.id}/share`, { until: "30d", checked: true });
    expect([quick30.statusCode, quick30.json()]).toEqual([400, { error: "The request was not understood." }]);
    const notConnected = await post("/api/sites/names", { host: "sites.example.com", site: "links" });
    expect([notConnected.statusCode, notConnected.json()]).toEqual([409, { error: SHARE_LINES["not-connected"] }]);
    await tunnelPost({ action: "connect", token: TOKEN });
    for (const body of [
      {}, { host: "sites.example.com" }, { host: "sites.example.com", site: "../x" }, { host: "sites.example.com", site: "links", until: "1y" },
      { host: "sites.example.com", site: "links", index: "yes" }, { host: "sites.example.com", site: "links", extra: 1 }, { host: "x".repeat(400), site: "links" },
    ]) expect((await post("/api/sites/names", body)).statusCode, JSON.stringify(body).slice(0, 50)).toBe(400);
    for (const headers of [{ host: "console.example.com" }, { host: "127.0.0.1:3100", "x-forwarded-host": "Console.Example.com:443" }] as Record<string, string>[]) {
      const mine = await post("/api/sites/names", { host: "console.example.com", site: "links" }, { ...user, ...headers });
      expect([mine.statusCode, mine.json()]).toEqual([409, { error: CONSOLE_NAME }]);
    }
    const badName = await post("/api/sites/names", { host: "127.0.0.1", site: "links" });
    expect([badName.statusCode, badName.json()]).toEqual([409, { error: SHARE_LINES["bad-name"] }]);
    const noLinks = await post(`/api/sites/${site.id}/share`, { until: "30d", checked: true });
    expect([noLinks.statusCode, noLinks.json()]).toEqual([409, { error: SHARE_LINES["no-links-name"] }]);
    expect((await post("/api/sites/names", { host: "Sites.Example.com", site: "links" })).json()).toEqual({ ok: true, host: "sites.example.com", until: null });
    const share = await post(`/api/sites/${site.id}/share`, { until: "30d", checked: true });
    expect([share.statusCode, share.json()]).toEqual([200, { until: clock + UNTIL_MS["30d"], link: expect.stringMatching(/^https:\/\/sites\.example\.com\/[0-9a-f]{32}\/$/) }]);
    const notChecked = await post("/api/sites/names", { host: "www.example.com", site: site.id, until: "stop" });
    expect([notChecked.statusCode, notChecked.json()]).toEqual([409, { error: SHARE_LINES["not-checked"] }]);
    const pub = await post("/api/sites/names", { host: "www.example.com", site: site.id, until: "stop", index: true, checked: true });
    expect([pub.statusCode, pub.json()]).toEqual([200, { ok: true, host: "www.example.com", until: null }]);
    const noSite = await post("/api/sites/names", { host: "b.example.com", site: "s99999999", until: "24h", checked: true });
    expect([noSite.statusCode, noSite.json()]).toEqual([404, { error: NO_SITE }]);
    expect((await fullList()).domain.names).toEqual([
      { host: "sites.example.com", site: "links", until: null, index: false },
      { host: "www.example.com", site: site.id, until: null, index: true },
    ]);
    const missing = await post("/api/sites/names/other.example.com/remove", {});
    expect([missing.statusCode, missing.json()]).toEqual([404, { error: SHARE_LINES["no-name"] }]);
    expect((await post("/api/sites/names/www.example.com/remove", { x: 1 })).statusCode).toBe(400);
    expect((await post("/api/sites/names/www.example.com/remove", undefined)).json()).toEqual({ ok: true });
    expect((await post("/api/sites/names/sites.example.com/remove", {})).json()).toEqual({ ok: true });
    expect(sharing.sharedCount()).toBe(0);
    expect((await fullList()).domain.names).toEqual([]);
  });

  it("Check: one line for each answer; a name that is not saved: 404 and no GET", async () => {
    await turnOn();
    await tunnelPost({ action: "connect", token: TOKEN });
    const missing = await post("/api/sites/names/sites.example.com/check", {});
    expect([missing.statusCode, missing.json()]).toEqual([404, { error: SHARE_LINES["no-name"] }]);
    expect(checkAsked).toEqual([]);
    await post("/api/sites/names", { host: "sites.example.com", site: "links" });
    const r = await post("/api/sites/names/sites.example.com/check", undefined);
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true, reaches: false, line: CHECK_LINES.no }]);
    expect(checkAsked).toEqual([expect.stringMatching(/^https:\/\/sites\.example\.com\/\.well-known\/sites-check\/[0-9a-f]{32}$/)]);
    expect((await post("/api/sites/names/sites.example.com/check", { x: 1 })).statusCode).toBe(400);
    for (const line of [...Object.values(CHECK_LINES), OWN_TUNNEL_STOPPED, CONSOLE_NAME]) {
      expect(line.length).toBeLessThan(70);
      expect(line).not.toMatch(/sandbox|container|isolated|encrypted|vault|\bsafe\b/i);
    }
  });
});
