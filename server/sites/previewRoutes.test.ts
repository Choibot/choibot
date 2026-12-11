// server/sites/previewRoutes.test.ts — "Look at it" over HTTP (spec 4c): the press (person only),
// the files route with no cookie and no device token, the one empty 404 of every miss, the headers
// of serve.ts on every answer under /site-preview/, the cap, and the request with no door session.
// The app is built as server/index.ts builds it. Made-up folders and keys only.
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from "fastify";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeProxyTls } from "../../bin/lib/firststart.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import { registerAuth } from "../auth.js";
import { registerStrongAccess } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../chief/auth.js";
import { makeGate, type ChiefGate } from "../chief/gate.js";
import { wsUserOk } from "../chief/wsgate.js";
import { installProxyGate, listenProxy, PROXY_TOKEN_HEADER, registerDeviceGate, registerProxyHeaderStrip, type ProxyListener } from "../frontproxy.js";
import { registerOriginGuard } from "../origin.js";
import { registerVersionHeader } from "../release.js";
import { makeSessionValue } from "../session.js";
import { registerSitesApi } from "./api.js";
import { siteContentType } from "./check.js";
import { PREVIEW_TTL_MS, PreviewKeys, SITE_TAB_TTL_MS } from "./preview.js";
import {
  DOOR_SESSION_HEADER, ownNameHost, previewFrameworkErrors, previewFrameworkErrorsFor, registerSitePreview, registerSitePreviewGuards, testLinkHost,
} from "./previewRoutes.js";
import { RateCap, SITE_CSP, SITE_TAB_CSP, siteHeaders, siteTabHeaders } from "./serve.js";
import { SiteStore, type SiteRecord } from "./store.js";

const STRONG_ENV = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
const TOKEN = "t".repeat(43);
const HASH = createHash("sha256").update(TOKEN, "utf8").digest("hex");
const REMOTE = "203.0.113.7";
const PAGE_ROUTE = "/*";

let base: string;
let tlsDir: string;
let sites: SiteStore;
let devices: DeviceStore;
let agents: SessionStore;
let gate: ChiefGate;
let user: Record<string, string>;
let clock: number;
let keys: PreviewKeys;
const apps: FastifyInstance[] = [];
const closers: (() => Promise<unknown>)[] = [];
// Requests that reached a route of the person (the door rule: none may).
let reached: string[];
// The request headers of each request under /site-preview/.
let heard: string[][];

beforeAll(() => {
  process.env.CONSOLE_COOKIE_SECRET = "x".repeat(32);
  tlsDir = mkdtempSync(join(tmpdir(), "preview-tls-"));
  const made = makeProxyTls(join(tlsDir, "tls"));
  if (!made.ok) throw new Error(`openssl: ${made.why}`);
});
afterAll(() => rmSync(tlsDir, { recursive: true, force: true }));

function rec(id: string, over: Partial<AgentRecord> = {}): AgentRecord {
  return { id, label: id, repo: "", worktree: base, branch: "", baseBranch: "", sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, cwd: base, ...over };
}
const worker = { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "tok-a1" };

const FILES: Record<string, string | Buffer> = {
  "index.html": "<h1>Hi</h1>",
  "style.css": "h1{color:red}",
  "app.js": "console.log(1)",
  "data.json": '{"a":1}',
  "img/a_b-1.png": Buffer.alloc(300, 7),
  "docs/guide.html": "<p>guide</p>",
  "shop/index.html": "<p>shop</p>",
  "x_y-z.v2.css": "p{}",
  "empty.txt": "",
};

async function offer(files: Record<string, string | Buffer> = FILES): Promise<SiteRecord> {
  const d = await sites.begin();
  for (const [p, v] of Object.entries(files)) await d.add(p, typeof v === "string" ? Buffer.from(v) : v);
  return d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings: [] });
}

// The app as server/index.ts builds it: the preview's guards first, then the proxy gate, the
// version header, the origin hook, the device gate, the outer gate, strong protection (optional),
// the routes and the page catch-all.
async function build(o: { strong?: boolean; cap?: RateCap; store?: Parameters<typeof registerSitePreview>[1]["sites"]; listen?: boolean; ownNames?: () => Iterable<string> } = {}): Promise<FastifyInstance> {
  const app = Fastify({ frameworkErrors: o.ownNames ? previewFrameworkErrorsFor(o.ownNames) : previewFrameworkErrors });
  apps.push(app);
  registerSitePreviewGuards(app, o.ownNames);
  installProxyGate(app.server, HASH);
  registerProxyHeaderStrip(app);
  registerVersionHeader(app, { version: 900, commit: "c".repeat(40) }, () => null);
  await app.register(websocket);
  registerOriginGuard(app);
  registerDeviceGate(app, {
    kinds: new Set(["proxy"]), pageRoute: PAGE_ROUTE,
    proof: { request: async (req) => (await gate.caller(req)).level === "user", upgrade: (req) => wsUserOk(req, async (t) => (await devices.verify(t)) !== null) },
  });
  registerAuth(app);
  if (o.strong) expect(registerStrongAccess(app, { gate, agents, queue: { get: async () => null }, pageRoute: PAGE_ROUTE, env: STRONG_ENV })).toBe(true);
  // Test-only hooks: one throws (the error of a hook, under the prefix); one answers with another
  // status and the headers of a plugin that sends a redirect, a "not modified" or a part of a file.
  app.addHook("preHandler", async (req) => { if (req.headers["x-test-throw"] === "1") throw new Error("boom"); });
  app.addHook("preHandler", async (req, reply) => {
    const code = Number(req.headers["x-test-status"]);
    if (!code) return undefined;
    return reply.code(code).headers({ location: "/elsewhere", etag: '"1"', "last-modified": new Date(0).toUTCString(), "accept-ranges": "bytes", "content-range": "bytes 0-1/2" }).send("ab");
  });
  // The request headers that reached the files route (the door's set test).
  app.addHook("onRequest", async (req) => { if ((req.raw.url ?? "").startsWith("/site-preview/")) heard.push(Object.keys(req.headers)); });
  registerSitesApi(app, { gate, sites });
  registerSitePreview(app, { gate, sites: o.store ?? sites, keys, ...(o.cap ? { cap: o.cap } : {}) });
  app.get("/api/chief/probe", async (req) => { reached.push(req.url); return { ok: true }; });
  app.post("/api/chief/probe", async (req) => { reached.push(req.url); return { ok: true }; });
  app.get(PAGE_ROUTE, async (req) => { reached.push(req.url); return "page"; });
  if (o.listen) await app.listen({ host: "127.0.0.1", port: 0 });
  else await app.ready();
  return app;
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "preview-routes-"));
  clock = 1_000_000;
  keys = new PreviewKeys({ now: () => clock });
  reached = [];
  heard = [];
  sites = new SiteStore(join(base, "sites"), { now: () => clock });
  agents = new SessionStore(join(base, "agents"));
  devices = new DeviceStore(join(base, "devices.json"));
  user = { [USER_HEADER]: await devices.add("laptop") };
  gate = makeGate({ misconfigured: null, userAuth: "log", deps: { devices, agents } });
  await agents.save(rec("a1", { label: "Shop front" }));
});
afterEach(async () => {
  for (const c of closers.splice(0).reverse()) await c();
  for (const a of apps.splice(0)) await a.close();
  rmSync(base, { recursive: true, force: true });
});

const get = (app: FastifyInstance, url: string, o: { method?: string; headers?: Record<string, string>; remote?: string } = {}) =>
  app.inject({ method: (o.method ?? "GET") as "GET", url, headers: o.headers ?? {}, remoteAddress: o.remote ?? REMOTE });
const cookie = (app: FastifyInstance) => ({ cookie: `session=${app.signCookie(makeSessionValue(60_000))}` });

// The headers of every answer under /site-preview/: serve.ts's, and no cookie.
function expectSiteHeaders(r: LightMyRequestResponse | { headers: Record<string, unknown> }, type?: string): void {
  for (const [k, v] of Object.entries(siteHeaders(type))) expect(r.headers[k], k).toBe(v);
  expect(r.headers["content-security-policy"]).toBe(SITE_CSP);
  expect(String(r.headers["content-security-policy"])).toMatch(/^sandbox allow-scripts;/);
  expect(String(r.headers["content-security-policy"])).not.toContain("allow-same-origin");
  expect(r.headers["set-cookie"]).toBeUndefined();
  if (type === undefined) expect(r.headers["content-type"]).toBeUndefined();
}
// The one answer of a miss: 404, empty body, the same headers.
function expectMiss(r: LightMyRequestResponse, what: string): void {
  expect(r.statusCode, what).toBe(404);
  expect(r.body, what).toBe("");
  expectSiteHeaders(r);
  expect(r.headers["content-length"], what).toBe("0");
}
// A miss, for the "same answer" check (the date left out).
const shape = (r: LightMyRequestResponse) => {
  const { date: _date, ...headers } = r.headers;
  return { status: r.statusCode, body: r.body, headers };
};

async function pressed(app: FastifyInstance, site: SiteRecord): Promise<string> {
  const r = await get(app, `/api/sites/${site.id}/preview`, { method: "POST", headers: { ...user, ...cookie(app) } });
  expect(r.statusCode).toBe(200);
  const { url } = r.json() as { url: string };
  expect(url).toMatch(/^\/site-preview\/[0-9a-f]{64}\/$/);
  return url;
}

describe("the press: POST /api/sites/:id/preview", () => {
  it("the person gets a key for an offered site and for a kept site; the key is in no other answer", async () => {
    const app = await build();
    const offered = await offer();
    const url = await pressed(app, offered);
    const kept = await offer();
    await sites.keep(kept.id, "laptop");
    const url2 = await pressed(app, kept);
    expect(url2).not.toBe(url);
    const list = await get(app, "/api/sites", { headers: { ...user, ...cookie(app) } });
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(url.split("/")[2]);
    expect(list.body).not.toContain(url2.split("/")[2]);
    const one = await get(app, `/api/sites/${kept.id}`, { headers: { ...user, ...cookie(app) } });
    expect(one.body).not.toContain(url2.split("/")[2]);
  });

  it("no cookie from another computer: 401; a session with no device: refused; an unknown site: 404", async () => {
    const app = await build();
    const site = await offer();
    expect((await get(app, `/api/sites/${site.id}/preview`, { method: "POST" })).statusCode).toBe(401);
    expect((await get(app, `/api/sites/${site.id}/preview`, { method: "POST", headers: cookie(app) })).statusCode).toBe(403);
    expect((await get(app, `/api/sites/${site.id}/preview`, { method: "POST", headers: { ...cookie(app), ...worker } })).statusCode).toBe(403);
    expect((await get(app, "/api/sites/s99999999/preview", { method: "POST", headers: { ...user, ...cookie(app) } })).statusCode).toBe(404);
    expect((await get(app, "/api/sites/..%2f/preview", { method: "POST", headers: { ...user, ...cookie(app) } })).statusCode).toBe(400);
    expect(keys.size()).toBe(0);
  });

  it("strong protection: an agent's token is refused, from loopback too; the person gets the key", async () => {
    const app = await build({ strong: true });
    const site = await offer();
    for (const remote of [REMOTE, "127.0.0.1"]) {
      const r = await get(app, `/api/sites/${site.id}/preview`, { method: "POST", headers: worker, remote });
      expect(r.statusCode, remote).toBe(403);
      expect(r.body).not.toMatch(/site-preview/);
      expect((await get(app, `/api/sites/${site.id}/preview`, { method: "POST", remote })).statusCode, remote).toBe(401);
    }
    expect(keys.size()).toBe(0);
    await pressed(app, site);
    expect(keys.size()).toBe(1);
  });
});

describe("the files: GET and HEAD /site-preview/<key>/<path>, with no cookie and no device token", () => {
  it("a listed file: 200 with the headers of serve.ts and its content type, no cookie", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    for (const [path, type, body] of [
      ["index.html", "text/html; charset=utf-8", "<h1>Hi</h1>"],
      ["", "text/html; charset=utf-8", "<h1>Hi</h1>"],
      ["style.css", "text/css; charset=utf-8", "h1{color:red}"],
      ["app.js", "text/javascript; charset=utf-8", "console.log(1)"],
      ["data.json?v=2", "application/json", '{"a":1}'],
      ["shop/", "text/html; charset=utf-8", "<p>shop</p>"],
      ["docs/guide.html", "text/html; charset=utf-8", "<p>guide</p>"],
      ["x_y-z.v2.css", "text/css; charset=utf-8", "p{}"],
      ["empty.txt", "text/plain; charset=utf-8", ""],
    ] as const) {
      const r = await get(app, `${url}${path}`);
      expect(r.statusCode, path).toBe(200);
      expect(r.body, path).toBe(body);
      expectSiteHeaders(r, type);
      expect(r.headers["content-length"], path).toBe(String(Buffer.byteLength(body)));
      expect(r.headers["x-robots-tag"]).toBe("noindex, nofollow");
    }
    const png = await get(app, `${url}img/a%5fb-1.png`);
    expect(png.statusCode).toBe(200);
    expect(png.rawPayload).toEqual(Buffer.alloc(300, 7));
    expectSiteHeaders(png, "image/png");
    expect(reached).toEqual([]);
  });

  it("HEAD: the same headers and no body", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    const g = await get(app, `${url}style.css`);
    const h = await get(app, `${url}style.css`, { method: "HEAD" });
    expect(h.statusCode).toBe(200);
    expect(h.body).toBe("");
    expectSiteHeaders(h, "text/css; charset=utf-8");
    expect(h.headers["content-length"]).toBe(g.headers["content-length"]);
    expect(h.headers).toEqual(g.headers);
  });

  it("every miss gets the same empty 404: wrong key, ended key, unknown file, dots, a folder with no index.html, a removed site", async () => {
    const app = await build();
    const site = await offer();
    const url = await pressed(app, site);
    const key = url.split("/")[2]!;
    const other = "0".repeat(64);
    const misses = [
      `/site-preview/${other}/index.html`,
      `/site-preview/${key.toUpperCase()}/index.html`,
      `/site-preview/${key.slice(1)}/index.html`,
      `/site-preview/${key}`,
      `/site-preview/${key}/nothing.html`,
      `/site-preview/${key}/../index.html`,
      `/site-preview/${key}/%2e%2e/index.html`,
      `/site-preview/${key}/docs/%2e%2e%2findex.html`,
      `/site-preview/${key}/%2findex.html`,
      `/site-preview/${key}/.hidden`,
      `/site-preview/${key}/docs/`,
      `/site-preview/${key}/docs`,
      `/site-preview/${key}/img/`,
      `/site-preview/${key}/index.html%00`,
      `/site-preview/${key}/INDEX.HTML`,
      `/site-preview/${key}/img/a%20b-1.png`,
      `/site-preview/${key}/%zz`,
      `/%73ite-preview/${key}/index.html`,
      `/site-preview/`,
    ];
    const first = await get(app, misses[0]!);
    expectMiss(first, misses[0]!);
    for (const u of misses) {
      const r = await get(app, u);
      expectMiss(r, u);
      if (!u.startsWith("/%73")) expect(shape(r), u).toEqual(shape(first));
      const h = await get(app, u, { method: "HEAD" });
      expectMiss(h, `HEAD ${u}`);
    }
    // The key still works; then it ends after one hour.
    expect((await get(app, `${url}index.html`)).statusCode).toBe(200);
    clock += PREVIEW_TTL_MS;
    expect(shape(await get(app, `${url}index.html`))).toEqual(shape(first));
    // A removed site.
    const url2 = await pressed(app, site);
    await sites.keep(site.id, "laptop");
    expect((await get(app, `${url2}index.html`)).statusCode).toBe(200);
    expect((await get(app, `/api/sites/${site.id}/remove`, { method: "POST", headers: { ...user, ...cookie(app) } })).statusCode).toBe(200);
    expect(shape(await get(app, `${url2}index.html`))).toEqual(shape(first));
    expect(reached).toEqual([]);
  });

  it("a file that is not the listed one: missing on disk, of another size, a link: the same 404", async () => {
    const app = await build();
    const site = await offer();
    const url = await pressed(app, site);
    const dir = sites.filesDir(site);
    rmSync(join(dir, "app.js"));
    writeFileSync(join(dir, "style.css"), "h1{color:blue;font-size:2em}");
    rmSync(join(dir, "data.json"));
    writeFileSync(join(base, "outside.json"), '{"b":2}');
    symlinkSync(join(base, "outside.json"), join(dir, "data.json"));
    for (const p of ["app.js", "style.css", "data.json"]) expectMiss(await get(app, `${url}${p}`), p);
  });

  it("other methods under /site-preview/: the same empty 404 (also with a cookie and the person's device)", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      for (const headers of [{}, { ...user, ...cookie(app) }, { "content-type": "application/json" }, { "content-type": "text/x-weird" }]) {
        const r = await app.inject({ method: method as "POST", url: `${url}index.html`, headers, remoteAddress: REMOTE, ...(method === "OPTIONS" ? {} : { payload: "{}" }) });
        expectMiss(r, `${method} ${JSON.stringify(headers)}`);
      }
    }
  });

  it("an error of the route or of a hook: the same empty 404 with the headers", async () => {
    const broken = { get: async (id: string) => ({ id, files: null }) as unknown as SiteRecord, filesDir: () => base };
    const app = await build({ store: broken });
    const key = keys.mint("s00000001");
    expectMiss(await get(app, `/site-preview/${key}/index.html`), "a bad record");
    const throwing = { get: async () => { throw new Error("read error"); }, filesDir: () => base };
    const app2 = await build({ store: throwing });
    expectMiss(await get(app2, `/site-preview/${key}/index.html`), "a read error");
    const app3 = await build();
    const url = await pressed(app3, await offer());
    expectMiss(await get(app3, `${url}index.html`, { headers: { "x-test-throw": "1" } }), "a hook's error");
    expectMiss(await get(app3, `${url}index.html`, { method: "HEAD", headers: { "x-test-throw": "1" } }), "a hook's error, HEAD");
  });

  it("over the cap of a key: an empty 429 with the headers; another key is not capped", async () => {
    const app = await build({ cap: new RateCap({ burst: 3, perSecond: 0 }) });
    const site = await offer();
    const url = await pressed(app, site);
    for (let i = 0; i < 3; i++) expect((await get(app, `${url}index.html`)).statusCode).toBe(200);
    const r = await get(app, `${url}index.html`);
    expect(r.statusCode).toBe(429);
    expect(r.body).toBe("");
    expectSiteHeaders(r);
    const h = await get(app, `${url}index.html`, { method: "HEAD" });
    expect(h.statusCode).toBe(429);
    expectSiteHeaders(h);
    expect((await get(app, `${await pressed(app, site)}index.html`)).statusCode).toBe(200);
    // A wrong key takes nothing from the cap and stays a 404.
    expectMiss(await get(app, `/site-preview/${"1".repeat(64)}/index.html`), "wrong key");
  });

  it("Origin: null on a read is not refused", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    for (const method of ["GET", "HEAD"]) {
      const r = await get(app, `${url}data.json`, { method, headers: { origin: "null" } });
      expect(r.statusCode, method).toBe(200);
      expectSiteHeaders(r, "application/json");
    }
  });

  it("strong protection: a caller with no credential reads the files; an agent's token reads nothing more", async () => {
    const app = await build({ strong: true });
    const url = await pressed(app, await offer());
    for (const remote of [REMOTE, "127.0.0.1"]) {
      const r = await get(app, `${url}index.html`, { remote });
      expect(r.statusCode, remote).toBe(200);
      expectSiteHeaders(r, "text/html; charset=utf-8");
      expectMiss(await get(app, `${url}index.html`, { method: "POST", remote }), `POST ${remote}`);
      expectMiss(await get(app, `/site-preview/${"2".repeat(64)}/index.html`, { remote }), `wrong key ${remote}`);
    }
    // The open list is the GET/HEAD of the files route only.
    expect((await get(app, "/api/sites")).statusCode).toBe(401);
  });
});

// "Open in a new tab": the copy in a tab of its own keeps the frame's limits and adds no fetch and no
// outside file.
describe("the tab key: POST /api/sites/:id/tab, then the copy in a tab of its own", () => {
  const tabbed = async (app: FastifyInstance, site: SiteRecord): Promise<string> => {
    const r = await get(app, `/api/sites/${site.id}/tab`, { method: "POST", headers: { ...user, ...cookie(app) } });
    expect(r.statusCode).toBe(200);
    const { url } = r.json() as { url: string };
    expect(url).toMatch(/^\/site-preview\/[0-9a-f]{64}\/$/);
    return url;
  };
  // The headers of a tab key's file: the tab policy, and no cookie.
  const expectTabHeaders = (r: LightMyRequestResponse, type: string): void => {
    for (const [k, v] of Object.entries(siteTabHeaders(type))) expect(r.headers[k], k).toBe(v);
    expect(r.headers["set-cookie"]).toBeUndefined();
  };

  it("the policy: the frame's sandbox (opaque origin, script runs) and no fetch, no outside file, no frame, no form", () => {
    const parts = SITE_TAB_CSP.split("; ");
    expect(parts[0]).toBe("sandbox allow-scripts");
    expect(SITE_TAB_CSP).not.toContain("allow-same-origin");
    expect(SITE_TAB_CSP).not.toContain("allow-top-navigation");
    expect(SITE_TAB_CSP).not.toContain("allow-popups");
    expect(SITE_TAB_CSP).not.toContain("allow-forms");
    for (const d of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'none'", "base-uri 'none'"]) expect(parts, d).toContain(d);
    // The files come from the console's own host and data: only: no other host, no scheme, no "*".
    for (const p of parts.slice(1)) expect(p, p).toMatch(/^[a-z-]+( ('none'|'self'|'unsafe-inline'|data:))+$/);
    expect(siteTabHeaders()["x-frame-options"]).toBe("DENY");
    expect(siteTabHeaders()["referrer-policy"]).toBe("no-referrer");
    expect(siteTabHeaders()["cache-control"]).toBe("no-store");
    expect(siteTabHeaders()["x-dns-prefetch-control"]).toBe("off");
  });

  it("the person only: no cookie 401; a session with no device, an agent: 403; strong protection: an agent from loopback too", async () => {
    const app = await build();
    const site = await offer();
    expect((await get(app, `/api/sites/${site.id}/tab`, { method: "POST" })).statusCode).toBe(401);
    expect((await get(app, `/api/sites/${site.id}/tab`, { method: "POST", headers: cookie(app) })).statusCode).toBe(403);
    expect((await get(app, `/api/sites/${site.id}/tab`, { method: "POST", headers: { ...cookie(app), ...worker } })).statusCode).toBe(403);
    expect((await get(app, "/api/sites/s99999999/tab", { method: "POST", headers: { ...user, ...cookie(app) } })).statusCode).toBe(404);
    expect((await get(app, "/api/sites/..%2f/tab", { method: "POST", headers: { ...user, ...cookie(app) } })).statusCode).toBe(400);
    expect(keys.size()).toBe(0);
    const strong = await build({ strong: true });
    for (const remote of [REMOTE, "127.0.0.1"]) {
      const r = await get(strong, `/api/sites/${site.id}/tab`, { method: "POST", headers: worker, remote });
      expect(r.statusCode, remote).toBe(403);
      expect(r.body).not.toMatch(/site-preview/);
    }
    expect(keys.size()).toBe(0);
  });

  it("each file of a tab key carries the tab policy; a preview key keeps the frame's policy", async () => {
    const app = await build();
    const site = await offer();
    const tab = await tabbed(app, site);
    for (const [path, type] of [["index.html", "text/html; charset=utf-8"], ["style.css", "text/css; charset=utf-8"], ["app.js", "text/javascript; charset=utf-8"], ["img/a_b-1.png", "image/png"]] as const) {
      const r = await get(app, `${tab}${path}`);
      expect(r.statusCode, path).toBe(200);
      expectTabHeaders(r, type);
      expect(r.headers["content-security-policy"], path).toBe(SITE_TAB_CSP);
    }
    const preview = await pressed(app, site);
    const r = await get(app, `${preview}index.html`);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-security-policy"]).toBe(SITE_CSP);
    expect(reached).toEqual([]);
  });

  it("a page opens one time: then every page of the key is the empty 404; a HEAD leaves it; the other files still load", async () => {
    const app = await build();
    const tab = await tabbed(app, await offer());
    const head = await get(app, tab, { method: "HEAD" });
    expect(head.statusCode).toBe(200);
    expectTabHeaders(head, "text/html; charset=utf-8");
    expect((await get(app, tab)).body).toBe("<h1>Hi</h1>");
    for (const path of ["", "index.html", "docs/guide.html", "shop/"]) expectMiss(await get(app, `${tab}${path}`), path);
    expectMiss(await get(app, `${tab}index.html`, { method: "HEAD" }), "HEAD after the open");
    for (let n = 0; n < 2; n++) expect((await get(app, `${tab}style.css`)).statusCode).toBe(200);
  });

  it("any file the browser opens as the page of the tab opens one time; as a picture or a style it loads many times", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>';
    const NAV = { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const AS_IMAGE = { "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };
    for (const page of [NAV, { "sec-fetch-mode": "navigate" }, { "sec-fetch-dest": "document" }] as Record<string, string>[]) {
      const app = await build();
      const tab = await tabbed(app, await offer({ ...FILES, "img/logo.svg": svg }));
      for (let n = 0; n < 2; n++) expect((await get(app, `${tab}img/logo.svg`, { headers: AS_IMAGE })).statusCode).toBe(200);
      const opened = await get(app, `${tab}img/logo.svg`, { headers: page });
      expect(opened.statusCode).toBe(200);
      expectTabHeaders(opened, "image/svg+xml");
      // Then no page of the key opens again: the same file, another one, the HTML page.
      for (const path of ["img/logo.svg", "style.css", "", "index.html"]) expectMiss(await get(app, `${tab}${path}`, { headers: page }), `${JSON.stringify(page)} ${path}`);
      expectMiss(await get(app, tab), "the HTML page");
      // As a picture of a page, it still loads.
      expect((await get(app, `${tab}img/logo.svg`, { headers: AS_IMAGE })).statusCode).toBe(200);
      expect((await get(app, `${tab}style.css`, { headers: { "sec-fetch-dest": "style" } })).statusCode).toBe(200);
    }
  });

  it("two requests for the page at once: one gets it", async () => {
    const app = await build();
    const tab = await tabbed(app, await offer());
    const codes = (await Promise.all([get(app, tab), get(app, tab), get(app, `${tab}index.html`)])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 404, 404]);
  });

  it("the key ends after 5 minutes: then each file is the empty 404", async () => {
    const app = await build();
    const tab = await tabbed(app, await offer());
    expect(SITE_TAB_TTL_MS).toBe(5 * 60 * 1000);
    clock += SITE_TAB_TTL_MS - 1;
    expect((await get(app, `${tab}style.css`)).statusCode).toBe(200);
    clock += 1;
    expectMiss(await get(app, `${tab}style.css`), "ended");
    expectMiss(await get(app, tab), "ended page");
  });
});

describe("a request with no door session (x-console-door-session: none)", () => {
  const NONE = { [DOOR_SESSION_HEADER]: "none" };

  it("reaches the files route only: every other path or method is the empty 404, before any gate", async () => {
    for (const strong of [false, true]) {
      const app = await build({ strong });
      const site = await offer();
      const url = await pressed(app, site);
      const live = keys.size();
      const ok = await get(app, `${url}index.html`, { headers: NONE });
      expect(ok.statusCode).toBe(200);
      expectSiteHeaders(ok, "text/html; charset=utf-8");
      expect((await get(app, `${url}index.html`, { method: "HEAD", headers: NONE })).statusCode).toBe(200);
      const all = [{}, cookie(app), { ...user, ...cookie(app) }, user, worker];
      for (const extra of all) {
        for (const [method, u] of [
          ["GET", "/api/sites"], ["GET", "/"], ["GET", "/api/chief/probe"], ["POST", "/api/chief/probe"], ["POST", `/api/sites/${site.id}/preview`],
          ["POST", `${url}index.html`], ["PUT", `${url}index.html`], ["GET", "/api/version"], ["GET", "/_next/static/x.js"],
        ] as const) {
          for (const remote of [REMOTE, "127.0.0.1"]) {
            const r = await get(app, u, { method, headers: { ...NONE, ...extra }, remote });
            expectMiss(r, `${strong} ${method} ${u} ${Object.keys(extra).join(",")} ${remote}`);
          }
        }
      }
      // The same word in other forms, and a bad address.
      for (const v of ["None", " none ", "x, none", "NONE"]) expectMiss(await get(app, "/", { headers: { [DOOR_SESSION_HEADER]: v } }), v);
      expectMiss(await get(app, "/%zz", { headers: NONE }), "bad address");
      expect(reached).toEqual([]);
      expect(keys.size()).toBe(live);
    }
  });

  it("with no such header, or another value, the console answers as before", async () => {
    const app = await build();
    expect((await get(app, "/", { remote: "127.0.0.1" })).statusCode).toBe(200);
    expect((await get(app, "/", { remote: "127.0.0.1", headers: { [DOOR_SESSION_HEADER]: "yes" } })).statusCode).toBe(200);
    expect((await get(app, "/%zz", { remote: "127.0.0.1" })).statusCode).toBe(400);
    expect(reached).toEqual(["/", "/"]);
  });
});

// A test link points at the share listener (listener.ts), never at the console's port. A request
// that names a test link's host on the console's port came through a tunnel: the empty 404 before
// any other check.
describe("a request for a test link's host (*.trycloudflare.com)", () => {
  it("the names: case, a port, a last dot, a list, each host header; no other name", () => {
    for (const host of ["x.trycloudflare.com", "X.TryCloudflare.COM", "x.trycloudflare.com.", "x.trycloudflare.com:443", "x.trycloudflare.com.:8443", " a-b.c.trycloudflare.com ", "trycloudflare.com"]) {
      expect(testLinkHost({ host }), host).toBe(true);
      expect(testLinkHost({ ":authority": host }), `:authority ${host}`).toBe(true);
      expect(testLinkHost({ host: "127.0.0.1:3100", "x-forwarded-host": host }), `x-forwarded-host ${host}`).toBe(true);
    }
    expect(testLinkHost({ "x-forwarded-host": "console.example, x.trycloudflare.com" })).toBe(true);
    expect(testLinkHost({ "x-forwarded-host": ["console.example", "x.trycloudflare.com"] })).toBe(true);
    for (const host of ["127.0.0.1:3100", "localhost", "console.example", "xtrycloudflare.com", "trycloudflare.com.example", "x.trycloudflare.com.example", "x.trycloudflare.co", "[::1]:3100", ""]) {
      expect(testLinkHost({ host, "x-forwarded-host": host }), host).toBe(false);
    }
    expect(testLinkHost({})).toBe(false);
    expect(testLinkHost({ host: "console.example", "x-forwarded-for": "x.trycloudflare.com", referer: "https://x.trycloudflare.com/" })).toBe(false);
  });

  it("the empty 404 on every path, in basic and strong mode, also with a session and a device", async () => {
    for (const strong of [false, true]) {
      const app = await build({ strong });
      const site = await offer();
      const url = await pressed(app, site);
      const live = keys.size();
      const TUNNEL = { host: "x.trycloudflare.com" };
      const all = [{}, cookie(app), { ...user, ...cookie(app) }, user, worker];
      for (const extra of all) {
        for (const [method, u] of [
          ["GET", "/"], ["GET", "/api/sites"], ["GET", `${url}index.html`], ["HEAD", `${url}index.html`], ["GET", "/api/chief/probe"],
          ["POST", "/api/chief/probe"], ["POST", `/api/sites/${site.id}/preview`], ["GET", "/api/version"], ["GET", "/_next/static/x.js"],
        ] as const) {
          for (const remote of [REMOTE, "127.0.0.1"]) {
            const r = await get(app, u, { method, headers: { ...TUNNEL, ...extra }, remote });
            expectMiss(r, `${strong} ${method} ${u} ${Object.keys(extra).join(",")} ${remote}`);
          }
        }
      }
      for (const host of ["X.TRYCLOUDFLARE.COM", "x.trycloudflare.com.", "x.trycloudflare.com:443"]) {
        for (const headers of [{ host }, { host: "127.0.0.1:3100", "x-forwarded-host": host }] as Record<string, string>[]) {
          for (const u of ["/", `${url}index.html`, "/api/chief/probe"]) {
            expectMiss(await get(app, u, { headers: { ...headers, ...user, ...cookie(app) }, remote: "127.0.0.1" }), `${JSON.stringify(headers)} ${u}`);
          }
        }
      }
      expectMiss(await get(app, "/%zz", { headers: TUNNEL }), "bad address");
      expect(reached).toEqual([]);
      expect(keys.size()).toBe(live);
      // The same file with the console's own host.
      expect((await get(app, `${url}index.html`, { headers: { host: "127.0.0.1:3100" } })).statusCode).toBe(200);
    }
  });

  it("another host: the console answers as before", async () => {
    const app = await build();
    for (const host of ["127.0.0.1:3100", "trycloudflare.com.example", "xtrycloudflare.com"]) {
      expect((await get(app, "/", { remote: "127.0.0.1", headers: { host } })).statusCode, host).toBe(200);
    }
    expect(reached).toEqual(["/", "/", "/"]);
  });
});

// A saved name of the own domain (spec item 5) points at the share listener, never at the console's
// port: a request for one on the console's port gets the same empty 404.
describe("a request for a saved name of the own domain", () => {
  it("the names: case, a port, a last dot, a list, each host header; an IP address or another name does not match", () => {
    const saved = () => ["sites.example.com", "www.example.com"];
    for (const host of ["sites.example.com", "Sites.Example.COM", "sites.example.com.", "sites.example.com:443", " www.example.com:8443 "]) {
      expect(ownNameHost({ host }, saved), host).toBe(true);
      expect(ownNameHost({ ":authority": host }, saved), `:authority ${host}`).toBe(true);
      expect(ownNameHost({ host: "127.0.0.1:3100", "x-forwarded-host": host }, saved), `x-forwarded-host ${host}`).toBe(true);
    }
    expect(ownNameHost({ "x-forwarded-host": "console.example, sites.example.com" }, saved)).toBe(true);
    expect(ownNameHost({ "x-forwarded-host": ["console.example", "www.example.com"] }, saved)).toBe(true);
    for (const host of ["127.0.0.1:3100", "localhost", "example.com", "a.sites.example.com", "sites.example.com.evil", "[::1]:3100", ""]) {
      expect(ownNameHost({ host, "x-forwarded-host": host }, saved), host).toBe(false);
    }
    expect(ownNameHost({ host: "sites.example.com" })).toBe(false);
    expect(ownNameHost({ host: "sites.example.com" }, () => [])).toBe(false);
  });

  it("the empty 404 on every path for a saved name (read at each request); the console's own host answers as before", async () => {
    let names: string[] = [];
    const app = await build({ strong: true, ownNames: () => names });
    const site = await offer();
    const url = await pressed(app, site);
    expect((await get(app, "/", { remote: "127.0.0.1", headers: { host: "sites.example.com" } })).statusCode).toBe(200);
    names = ["sites.example.com"];
    for (const headers of [{ host: "sites.example.com" }, { host: "SITES.example.com.:443" }, { host: "127.0.0.1:3100", "x-forwarded-host": "sites.example.com" }] as Record<string, string>[]) {
      for (const [method, u] of [["GET", "/"], ["GET", "/api/sites"], ["GET", `${url}index.html`], ["POST", "/api/chief/probe"], ["GET", "/api/version"]] as const) {
        for (const extra of [{}, user, { ...user, ...cookie(app) }]) {
          expectMiss(await get(app, u, { method, headers: { ...headers, ...extra }, remote: "127.0.0.1" }), `${JSON.stringify(headers)} ${method} ${u}`);
        }
      }
    }
    expectMiss(await get(app, "/%zz", { headers: { host: "sites.example.com" } }), "bad address");
    expect((await get(app, `${url}index.html`, { headers: { host: "127.0.0.1:3100" } })).statusCode).toBe(200);
    expect((await get(app, "/", { remote: "127.0.0.1", headers: { host: "other.example.com" } })).statusCode).toBe(200);
  });
});

// The private listener of a hosted console: the door's token on every request.
describe("over the front proxy's listener (a hosted console)", () => {
  const ADDRESS = "127.0.0.3";
  const FROM = "127.0.0.2";
  type Answer = { status: number; body: string; headers: Record<string, string | string[] | undefined> };
  function call(proxy: ProxyListener, path: string, o: { method?: string; headers?: Record<string, string> } = {}): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const headers = { host: "s1.example", [PROXY_TOKEN_HEADER]: TOKEN, ...(o.headers ?? {}) };
      const req = httpsRequest({ host: ADDRESS, port: proxy.port, localAddress: FROM, path, method: o.method ?? "GET", headers, rejectUnauthorized: false, agent: false }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const missOver = (a: Answer, what: string) => {
    expect(a.status, what).toBe(404);
    expect(a.body, what).toBe("");
    expectSiteHeaders(a);
  };

  it("the frame's first page opens with no device; the door's 'none' gets the files only, also with the door token and a session", async () => {
    for (const strong of [false, true]) {
      const app = await build({ strong, listen: true });
      const proxy = await listenProxy({ http: app.server, address: ADDRESS, from: FROM, port: 0, tlsDir: join(tlsDir, "tls") });
      closers.push(() => new Promise((r) => proxy.server.close(r)));
      const url = await pressed(app, await offer());
      const NONE = { [DOOR_SESSION_HEADER]: "none" };
      for (const headers of [{}, NONE]) {
        const r = await call(proxy, `${url}index.html`, { headers });
        expect(r.status, `${strong}`).toBe(200);
        expect(r.body).toBe("<h1>Hi</h1>");
        expectSiteHeaders(r, "text/html; charset=utf-8");
        missOver(await call(proxy, `/site-preview/${"3".repeat(64)}/index.html`, { headers }), "wrong key");
        missOver(await call(proxy, `${url}index.html`, { method: "DELETE", headers }), "DELETE");
      }
      // Without the header the device gate answers as before.
      expect((await call(proxy, "/api/sites")).status).toBe(401);
      for (const extra of [{}, cookie(app), user, { ...user, ...cookie(app) }]) {
        for (const [method, u] of [["GET", "/api/sites"], ["GET", "/"], ["GET", "/api/chief/probe"], ["POST", `${url}index.html`]] as const) {
          missOver(await call(proxy, u, { method, headers: { ...NONE, ...extra } }), `${strong} ${method} ${u} ${Object.keys(extra).join(",")}`);
        }
      }
      expect(reached).toEqual([]);
    }
  });
});

// The rules of the hosted console's door for /site-preview/.
describe("the hosted door's rules", () => {
  const NONE = { [DOOR_SESSION_HEADER]: "none" };
  const FULL = "<h1>Hi</h1>";

  // One answer of each kind under the prefix: the file, HEAD, every miss, the cap, an error of the
  // route, of a hook and of the address, the door's 404, and another status from a hook.
  async function everyKind(): Promise<{ what: string; r: LightMyRequestResponse }[]> {
    const app = await build({ cap: new RateCap({ burst: 4, perSecond: 0 }) });
    const url = await pressed(app, await offer());
    const out: { what: string; r: LightMyRequestResponse }[] = [];
    const add = async (what: string, u: string, o: Parameters<typeof get>[2] = {}) => out.push({ what, r: await get(app, u, o) });
    await add("GET 200", `${url}index.html`);
    await add("HEAD 200", `${url}index.html`, { method: "HEAD" });
    await add("folder with a last slash", `${url}shop/`);
    await add("404", `${url}nothing.html`);
    await add("HEAD 404", `${url}nothing.html`, { method: "HEAD" });
    await add("folder with no last slash", `${url}shop`);
    await add("POST", `${url}index.html`, { method: "POST" });
    await add("a hook's error", `${url}index.html`, { headers: { "x-test-throw": "1" } });
    await add("a bad address", `${url}%zz`);
    await add("the door's 404", "/", { headers: NONE });
    for (const code of [301, 302, 303, 307, 308, 304, 206]) await add(`a hook's ${code}`, `${url}index.html`, { headers: { "x-test-status": String(code) } });
    await add("429", `${url}index.html`);
    await add("HEAD 429", `${url}index.html`, { method: "HEAD" });
    expect(out.find((o) => o.what === "429")!.r.statusCode).toBe(429);
    return out;
  }

  it("1. every answer has the CSP with sandbox and no allow-same-origin: 200, HEAD, 404, 429, errors", async () => {
    for (const { what, r } of await everyKind()) {
      const csp = String(r.headers["content-security-policy"]);
      expect(csp, what).toBe(SITE_CSP);
      expect(csp.split(";")[0]!.trim().split(/\s+/)[0], what).toBe("sandbox");
      expect(csp, what).not.toContain("allow-same-origin");
    }
  });

  it("2. a page's Content-Type is exactly text/html; charset=utf-8", async () => {
    expect(siteContentType("index.html")).toBe("text/html; charset=utf-8");
    expect(siteContentType("docs/guide.html")).toBe("text/html; charset=utf-8");
    expect(siteContentType("old.htm")).toBe("text/html; charset=utf-8");
    const app = await build();
    const url = await pressed(app, await offer());
    for (const path of ["index.html", "", "shop/", "shop/index.html", "docs/guide.html"]) {
      for (const method of ["GET", "HEAD"]) {
        const r = await get(app, `${url}${path}`, { method });
        expect(r.statusCode, path).toBe(200);
        expect(r.headers["content-type"], `${method} ${path}`).toBe("text/html; charset=utf-8");
      }
    }
  });

  it("3. no redirect: a folder with a last slash gets its index.html, with no last slash the empty 404; no 3xx, no Location", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    const page = await get(app, `${url}shop/`);
    expect(page.statusCode).toBe(200);
    expect(page.body).toBe("<p>shop</p>");
    expectMiss(await get(app, `${url}shop`), "shop with no last slash");
    expectMiss(await get(app, `${url}shop`, { method: "HEAD" }), "HEAD shop with no last slash");
    expectMiss(await get(app, `${url.slice(0, -1)}`), "the key with no last slash");
    for (const { what, r } of await everyKind()) {
      expect(r.statusCode >= 300 && r.statusCode < 400, what).toBe(false);
      expect(r.headers.location, what).toBeUndefined();
    }
    // No option of the app adds a redirect or changes the address: server/index.ts builds it with
    // frameworkErrors only, and Fastify's defaults stay.
    const src = readFileSync(new URL("../index.ts", import.meta.url), "utf8");
    expect([...src.matchAll(/\bFastify\(([^)]*)\)/g)].map((m) => m[1]!.trim())).toEqual(["{ frameworkErrors }"]);
    expect(src).toMatch(/const frameworkErrors = previewFrameworkErrorsFor\(\(\) => ownNames\(\)\);/);
    expect(src).not.toMatch(/@fastify\/static|sendFile|rewriteUrl|ignoreTrailingSlash/);
    expect(app.initialConfig.ignoreTrailingSlash).toBe(false);
    expect(app.initialConfig.ignoreDuplicateSlashes).toBe(false);
    expect((app.initialConfig as Record<string, unknown>).rewriteUrl).toBeUndefined();
  });

  it("4. only 200 and 400-599: Range and conditional headers get the full file; no ETag, no Last-Modified", async () => {
    const app = await build();
    const url = await pressed(app, await offer());
    const png = Buffer.alloc(300, 7);
    const asks: Record<string, string>[] = [
      { range: "bytes=0-3" },
      { range: "bytes=-1" },
      { "if-none-match": "*" },
      { "if-none-match": '"1"' },
      { "if-modified-since": new Date(Date.now() + 86_400_000).toUTCString() },
      { "if-range": new Date(0).toUTCString(), range: "bytes=0-3" },
      { "if-match": '"x"' },
      { "if-unmodified-since": new Date(0).toUTCString() },
    ];
    for (const headers of asks) {
      const what = JSON.stringify(headers);
      const r = await get(app, `${url}index.html`, { headers });
      expect(r.statusCode, what).toBe(200);
      expect(r.body, what).toBe(FULL);
      expect(r.headers["content-length"], what).toBe(String(FULL.length));
      const p = await get(app, `${url}img/a_b-1.png`, { headers });
      expect(p.statusCode, what).toBe(200);
      expect(p.rawPayload, what).toEqual(png);
      for (const one of [r, p]) {
        for (const h of ["etag", "last-modified", "accept-ranges", "content-range"]) expect(one.headers[h], `${h} ${what}`).toBeUndefined();
        expect(one.headers["cache-control"]).toBe("no-store");
        expect(one.headers["x-content-type-options"]).toBe("nosniff");
      }
    }
    for (const { what, r } of await everyKind()) {
      expect(r.statusCode === 200 || (r.statusCode >= 400 && r.statusCode <= 599), what).toBe(true);
      for (const h of ["etag", "last-modified", "accept-ranges", "content-range"]) expect(r.headers[h], `${h} ${what}`).toBeUndefined();
    }
  });

  it("5. the door's header set only (Accept, Accept-Encoding, Sec-Fetch-*, the host, the token, 'none'): 200 for index.html", async () => {
    const ADDRESS = "127.0.0.3";
    const FROM = "127.0.0.2";
    for (const strong of [false, true]) {
      const app = await build({ strong, listen: true });
      const proxy = await listenProxy({ http: app.server, address: ADDRESS, from: FROM, port: 0, tlsDir: join(tlsDir, "tls") });
      closers.push(() => new Promise((r) => proxy.server.close(r)));
      const url = await pressed(app, await offer());
      heard = [];
      // Exactly these lines are written to the socket: no Cookie, Origin, Referer, User-Agent or Connection.
      const raw = (path: string, dest: string, mode: string, site: string) => [
        `GET ${path} HTTP/1.1`,
        "Host: s1.example",
        "Accept: text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Encoding: gzip, deflate, br, zstd",
        `Sec-Fetch-Dest: ${dest}`,
        `Sec-Fetch-Mode: ${mode}`,
        `Sec-Fetch-Site: ${site}`,
        `${PROXY_TOKEN_HEADER}: ${TOKEN}`,
        `${DOOR_SESSION_HEADER}: none`,
        "", "",
      ].join("\r\n");
      const page = await rawTls(ADDRESS, FROM, proxy.port, raw(`${url}index.html`, "iframe", "navigate", "same-origin"));
      expect(page.status, `${strong}`).toBe(200);
      expect(page.body).toBe(FULL);
      expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(page.headers["content-encoding"]).toBeUndefined();
      expectSiteHeaders(page, "text/html; charset=utf-8");
      // A part of the page from the frame (its origin is opaque: the site is "cross-site").
      const script = await rawTls(ADDRESS, FROM, proxy.port, raw(`${url}app.js`, "script", "cors", "cross-site"));
      expect(script.status).toBe(200);
      expect(script.body).toBe("console.log(1)");
      const want = new Set(["host", "accept", "accept-encoding", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", PROXY_TOKEN_HEADER, DOOR_SESSION_HEADER]);
      expect(heard.length).toBe(2);
      for (const names of heard) for (const n of names) expect(want.has(n), n).toBe(true);
      expect(reached).toEqual([]);
    }
  });
});

// One HTTP/1.1 request over TLS, written as given; the answer is read up to its Content-Length.
function rawTls(host: string, from: string, port: number, text: string): Promise<{ status: number; headers: Record<string, string>; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = tlsConnect({ socket: netConnect({ host, port, localAddress: from }), rejectUnauthorized: false });
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error("no answer")); }, 5000);
    sock.on("secureConnect", () => sock.write(text));
    sock.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      const [first, ...lines] = buf.subarray(0, end).toString("latin1").split("\r\n");
      const headers: Record<string, string> = {};
      for (const l of lines) { const i = l.indexOf(":"); headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
      const body = buf.subarray(end + 4);
      if (body.length < Number(headers["content-length"] ?? 0)) return;
      clearTimeout(timer);
      sock.destroy();
      resolve({ status: Number(first!.split(" ")[1]), headers, body: body.toString("utf8") });
    });
    sock.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}
