// server/sites/listener.test.ts — the share listener: the files of a live link with the headers,
// the same empty 404 for every miss, the request cap, its socket file (no TCP port), no route of
// the console.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownSiteHeaders, siteHeaders } from "./serve.js";
import { createSitesListener, LISTENER_CAPS, listenerSocket, type HostRoute, type SharedLink, type SitesListener } from "./listener.js";

const KEY = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
let dir: string, sock: string, clock: number, listener: SitesListener | null, ended: string[];
let links: SharedLink[];
// The host of the links (the quick tunnel's name), a name of one site, the checks under way.
const LINKS_HOST = "words-1.trycloudflare.com";
let routes: Map<string, HostRoute>, checks: Map<string, { nonce: string; answer: string }>, siteAsked: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sites-listener-"));
  sock = listenerSocket(join(dir, "data"));
  mkdirSync(join(dir, "css"));
  writeFileSync(join(dir, "index.html"), "<h1>Hi</h1>");
  writeFileSync(join(dir, "css", "a.css"), "p{}");
  writeFileSync(join(dir, "secret.txt"), "not listed");
  clock = 1_000;
  ended = [];
  links = [{ key: KEY, siteId: "s00000001", until: 10_000 }, { key: OTHER, siteId: "s00000002", until: 500 }];
  routes = new Map<string, HostRoute>([[LINKS_HOST, { kind: "links" }]]);
  checks = new Map();
  siteAsked = [];
  listener = null;
});
afterEach(async () => {
  await listener?.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = async (rate?: { burst: number; perSecond: number }) => {
  listener = await createSitesListener({
    socket: sock, now: () => clock, onEnded: (id) => ended.push(id), ...(rate ? { rate } : {}),
    lookup: {
      links: () => links,
      files: async (l) => (l.siteId === "s00000001" ? { dir, files: new Map([["index.html", 11], ["css/a.css", 3]]) } : { dir, files: new Map([["index.html", 11]]) }),
      route: (h) => routes.get(h) ?? null,
      siteFiles: async (siteId, h) => {
        siteAsked.push(`${siteId} ${h}`);
        return siteId === "s00000003" ? { dir, files: new Map([["index.html", 11], ["css/a.css", 3]]) } : null;
      },
      check: (h, nonce) => (checks.get(h)?.nonce === nonce ? checks.get(h)!.answer : null),
    },
  });
  return listener;
};

type Answer = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
// A raw request on the socket: the path is sent as given (no dot-segment clean-up as fetch() does).
// The Host: the links' name unless the test gives one ("" sends none).
function send(socketPath: string, method: string, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const h: Record<string, string> = { host: LINKS_HOST, ...headers };
    const req = request({ socketPath, method, path, headers: h, agent: false, setHost: h.host !== "" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => { body += c; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(method === "POST" ? "x=1" : undefined);
  });
}

// The headers that each answer carries, without the ones that Node adds (date, connection).
const own = (h: Answer["headers"]) => Object.fromEntries(Object.entries(h).filter(([k]) => !["date", "connection", "keep-alive"].includes(k)));

describe("the share listener", () => {
  it("a listed file: 200, the content type, the headers of the preview, X-Robots-Tag; no cookie", async () => {
    const { socket } = await start();
    const a = await send(socket, "GET", `/${KEY}/css/a.css`, { cookie: "session=abc" });
    expect(a.status).toBe(200);
    expect(a.body).toBe("p{}");
    expect(own(a.headers)).toEqual({ ...siteHeaders("text/css; charset=utf-8"), "content-length": "3" });
    expect(a.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(a.headers["set-cookie"]).toBeUndefined();
    const i = await send(socket, "GET", `/${KEY}/`);
    expect(i).toMatchObject({ status: 200, body: "<h1>Hi</h1>" });
    expect(i.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect((await send(socket, "GET", `/${KEY}/index.html?v=2`)).status).toBe(200);
  });

  it("a listed file of another size than the record: the empty 404 (also after a change in place)", async () => {
    const { socket } = await start();
    expect((await send(socket, "GET", `/${KEY}/css/a.css`)).status).toBe(200);
    writeFileSync(join(dir, "css", "a.css"), "p{color:red}");
    const a = await send(socket, "GET", `/${KEY}/css/a.css`);
    expect(a).toMatchObject({ status: 404, body: "" });
    writeFileSync(join(dir, "css", "a.css"), "");
    expect((await send(socket, "GET", `/${KEY}/css/a.css`)).status).toBe(404);
    expect((await send(socket, "HEAD", `/${KEY}/css/a.css`)).status).toBe(404);
  });

  it("HEAD: the headers and the length, no body", async () => {
    const { socket } = await start();
    const a = await send(socket, "HEAD", `/${KEY}/index.html`);
    expect(a.status).toBe(200);
    expect(a.body).toBe("");
    expect(own(a.headers)).toEqual({ ...siteHeaders("text/html; charset=utf-8"), "content-length": "11" });
  });

  it("every miss: the same empty 404 with the same headers", async () => {
    const { socket } = await start();
    const misses: [string, string][] = [
      ["GET", `/${"0".repeat(32)}/index.html`],          // an unknown key
      ["GET", `/${KEY.toUpperCase()}/index.html`],        // a key of another form
      ["GET", `/${KEY.slice(0, 31)}/index.html`],
      ["GET", `/${OTHER}/index.html`],                    // a link past its end date
      ["GET", `/${KEY}/missing.html`],                    // not on the list
      ["GET", `/${KEY}/secret.txt`],                      // on the disk, not on the list
      ["GET", `/${KEY}/../${KEY}/index.html`],
      ["GET", `/${KEY}/%2e%2e/index.html`],
      ["GET", `/${KEY}/css/..%2fsecret.txt`],
      ["GET", `/${KEY}/./index.html`],
      ["GET", `/${KEY}`],                                 // no slash after the key
      ["POST", `/${KEY}/index.html`],
      ["PUT", `/${KEY}/index.html`],
      ["DELETE", `/${KEY}/index.html`],
      ["OPTIONS", `/${KEY}/index.html`],
      ["GET", "/"],
      ["GET", "/api/sites"],
      ["GET", "/api/chief/queue"],
      ["GET", "/api/health"],
      ["GET", "/site-preview/x/index.html"],
      ["GET", `http://127.0.0.1/${KEY}/index.html`],      // an absolute-form address
    ];
    const first = await send(socket, "GET", "/nothing");
    expect(first.status).toBe(404);
    expect(first.body).toBe("");
    expect(own(first.headers)).toEqual({ ...siteHeaders(), "content-length": "0" });
    for (const [method, path] of misses) {
      const a = await send(socket, method, path);
      expect({ method, path, status: a.status, body: a.body, headers: own(a.headers) }).toEqual({ method, path, status: 404, body: "", headers: own(first.headers) });
    }
  });

  it("the answer rules of the preview: a folder with no last slash is a miss; no Range, no 304, no ETag, no Last-Modified", async () => {
    const { socket } = await start();
    const miss = await send(socket, "GET", "/nothing");
    // A folder path with no last slash: the empty 404, never a redirect.
    for (const path of [`/${KEY}/css`, `/${KEY}/css?x=1`]) {
      const a = await send(socket, "GET", path);
      expect({ path, status: a.status, body: a.body, headers: own(a.headers) }).toEqual({ path, status: 404, body: "", headers: own(miss.headers) });
      expect(a.headers.location).toBeUndefined();
    }
    // A range, a check of a copy that the browser has: 200 with the full body.
    const asks: Record<string, string>[] = [
      { range: "bytes=0-3" },
      { "if-none-match": "*" },
      { "if-modified-since": new Date(Date.now() + 60_000).toUTCString() },
      { "if-range": "x", range: "bytes=2-" },
    ];
    for (const headers of asks) {
      const a = await send(socket, "GET", `/${KEY}/index.html`, headers);
      expect({ headers, status: a.status, body: a.body }).toEqual({ headers, status: 200, body: "<h1>Hi</h1>" });
      expect(a.headers["content-length"]).toBe("11");
      expect(a.headers["content-range"]).toBeUndefined();
    }
    for (const path of [`/${KEY}/`, `/${KEY}/index.html`, `/${KEY}/css/a.css`]) {
      const a = await send(socket, "GET", path);
      expect(a.status, path).toBe(200);
      expect(a.headers.etag, path).toBeUndefined();
      expect(a.headers["last-modified"], path).toBeUndefined();
      expect(a.headers["accept-ranges"], path).toBeUndefined();
    }
    // A page's type, exactly.
    for (const path of [`/${KEY}/`, `/${KEY}/index.html`]) {
      expect((await send(socket, "GET", path)).headers["content-type"], path).toBe("text/html; charset=utf-8");
      expect((await send(socket, "HEAD", path)).headers["content-type"], path).toBe("text/html; charset=utf-8");
    }
  });

  it("a link past its end date calls onEnded; a live one does not", async () => {
    const { socket } = await start();
    await send(socket, "GET", `/${KEY}/index.html`);
    expect(ended).toEqual([]);
    await send(socket, "GET", `/${OTHER}/`);
    expect(ended).toEqual(["s00000002"]);
    clock = 10_000; // the end date itself is past
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(404);
    expect(ended).toEqual(["s00000002", "s00000001"]);
  });

  it("a link that the lookup no longer gives: 404 (the files are read at each request)", async () => {
    const { socket } = await start();
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(200);
    links = [];
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(404);
  });

  it("over the cap of a link: an empty 429 with the same headers; another link has its own cap", async () => {
    const { socket } = await start({ burst: 2, perSecond: 1 });
    links = [{ key: KEY, siteId: "s00000001", until: 10_000 }, { key: OTHER, siteId: "s00000002", until: 10_000 }];
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(200);
    expect((await send(socket, "GET", `/${KEY}/missing.html`)).status).toBe(404);
    const over = await send(socket, "GET", `/${KEY}/index.html`);
    expect(over.status).toBe(429);
    expect(over.body).toBe("");
    expect(own(over.headers)).toEqual({ ...siteHeaders(), "content-length": "0" });
    expect((await send(socket, "GET", `/${OTHER}/`)).status).toBe(200);
    clock += 1_000;
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(200);
  });

  it("a file that became a link on the disk is not followed", async () => {
    const { socket } = await start();
    rmSync(join(dir, "index.html"));
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(dir, "secret.txt"), join(dir, "index.html"));
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(404);
  });

  it("listens on its socket file only (0600, in a 0700 folder made when missing), with the caps", async () => {
    expect(sock).toBe(join(dir, "data", "tunnel", "listener.sock"));
    const l = await start();
    expect(l.socket).toBe(sock);
    expect(l.server.address()).toBe(sock);
    expect(lstatSync(sock).isSocket()).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "data", "tunnel")).mode & 0o777).toBe(0o700);
    expect(l.server.maxConnections).toBe(64);
    expect(l.server.headersTimeout).toBe(LISTENER_CAPS.headersTimeoutMs);
    expect(l.server.requestTimeout).toBe(LISTENER_CAPS.requestTimeoutMs);
    expect(l.server.keepAliveTimeout).toBe(LISTENER_CAPS.keepAliveTimeoutMs);
  });

  it("a folder that is there with another mode: 0700", async () => {
    mkdirSync(join(dir, "data", "tunnel"), { recursive: true });
    chmodSync(join(dir, "data", "tunnel"), 0o755);
    await start();
    expect(statSync(join(dir, "data", "tunnel")).mode & 0o777).toBe(0o700);
  });

  it("a socket file left by an earlier listener is replaced", async () => {
    mkdirSync(join(dir, "data", "tunnel"), { recursive: true, mode: 0o700 });
    // A process that listens on the path and is killed: its socket file stays.
    const r = spawnSync(process.execPath, ["-e", `require("node:net").createServer().listen(${JSON.stringify(sock)}, () => process.kill(process.pid, "SIGKILL"))`]);
    expect(r.signal).toBe("SIGKILL");
    expect(lstatSync(sock).isSocket()).toBe(true);
    const { socket } = await start();
    expect((await send(socket, "GET", `/${KEY}/index.html`)).status).toBe(200);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
  });

  it("anything else at the path is refused and kept: a file, a folder, a link", async () => {
    mkdirSync(join(dir, "data", "tunnel"), { recursive: true, mode: 0o700 });
    writeFileSync(sock, "not a socket");
    await expect(start()).rejects.toThrow(/not a socket/);
    expect(readFileSync(sock, "utf8")).toBe("not a socket");
    rmSync(sock);
    mkdirSync(sock);
    await expect(start()).rejects.toThrow(/not a socket/);
    expect(statSync(sock).isDirectory()).toBe(true);
    rmSync(sock, { recursive: true });
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(dir, "index.html"), sock);
    await expect(start()).rejects.toThrow(/not a socket/);
    expect(lstatSync(sock).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("<h1>Hi</h1>");
  });

  it("a folder of the socket that is a link: refused", async () => {
    mkdirSync(join(dir, "data"), { recursive: true });
    mkdirSync(join(dir, "elsewhere"));
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(dir, "elsewhere"), join(dir, "data", "tunnel"));
    await expect(start()).rejects.toThrow(/not a folder/);
    expect(existsSync(join(dir, "elsewhere", "listener.sock"))).toBe(false);
  });

  it("a socket path that is not printable ASCII (or not absolute) is refused before any folder is made", async () => {
    for (const name of ["a b", "a\u0085b", "a\nb", "a\tb", "a\u007fb", "é"]) {
      sock = join(dir, name, "tunnel", "listener.sock");
      await expect(start(), JSON.stringify(name)).rejects.toThrow(/the socket/);
      expect(existsSync(join(dir, name)), JSON.stringify(name)).toBe(false);
    }
    sock = "data/tunnel/listener.sock";
    await expect(start()).rejects.toThrow(/the socket/);
  });

  it("close() removes the socket file", async () => {
    const l = await start();
    await l.close();
    listener = null;
    expect(existsSync(sock)).toBe(false);
  });
});

describe("the answer by host name", () => {
  const SITE_HOST = "www.example.com";
  const NONCE = "0".repeat(31) + "1";
  const miss = { ...siteHeaders(), "content-length": "0" };

  it("no Host, an IP address, localhost, a name with no route: the same empty 404 (also with a live key)", async () => {
    const { socket } = await start();
    for (const host of ["", "127.0.0.1", "127.0.0.1:3100", "localhost", "[::1]", "other.example.com", "words-2.trycloudflare.com", "x y", "words-1.trycloudflare.com:abc"]) {
      const a = await send(socket, "GET", `/${KEY}/index.html`, { host });
      expect(a.status, host).toBe(404);
      expect(a.body).toBe("");
      expect(own(a.headers), host).toEqual(miss);
    }
  });

  it("the links' name in any case, with a port or a last dot: the link", async () => {
    const { socket } = await start();
    for (const host of ["WORDS-1.trycloudflare.com", "words-1.trycloudflare.com:443", "words-1.trycloudflare.com."]) {
      expect((await send(socket, "GET", `/${KEY}/index.html`, { host })).status, host).toBe(200);
    }
  });

  it("a name of one site: its files at /, its own origin (no sandbox, no ACAO), noindex unless asked; no link key there", async () => {
    routes.set(SITE_HOST, { kind: "site", siteId: "s00000003", index: false });
    const { socket } = await start();
    const a = await send(socket, "GET", "/", { host: SITE_HOST });
    expect(a).toMatchObject({ status: 200, body: "<h1>Hi</h1>" });
    expect(own(a.headers)).toEqual({ ...ownSiteHeaders("text/html; charset=utf-8", false), "content-length": "11" });
    expect(String(a.headers["content-security-policy"])).not.toContain("sandbox");
    expect(a.headers["access-control-allow-origin"]).toBeUndefined();
    expect(a.headers["x-robots-tag"]).toBe("noindex, nofollow");
    expect(a.headers["set-cookie"]).toBeUndefined();
    expect((await send(socket, "GET", "/css/a.css?v=1", { host: SITE_HOST })).body).toBe("p{}");
    expect(siteAsked.at(-1)).toBe(`s00000003 ${SITE_HOST}`);
    // The key of a link is not a path of the site; a link's address on the site's name is a miss.
    for (const path of [`/${KEY}/index.html`, `/${KEY}/`, "/secret.txt", "/../secret.txt", "/%2e%2e/secret.txt", "/missing.html"]) {
      const m = await send(socket, "GET", path, { host: SITE_HOST });
      expect(m.status, path).toBe(404);
      expect(own(m.headers), path).toEqual(miss);
    }
    // A site's path on the links' name is a miss.
    expect((await send(socket, "GET", "/index.html")).status).toBe(404);
    expect((await send(socket, "POST", "/", { host: SITE_HOST })).status).toBe(404);
    routes.set(SITE_HOST, { kind: "site", siteId: "s00000003", index: true });
    const i = await send(socket, "HEAD", "/", { host: SITE_HOST });
    expect(i.status).toBe(200);
    expect(i.headers["x-robots-tag"]).toBeUndefined();
  });

  it("a fetch with a Service-Worker header: the same empty 404 on each route (no worker on a site's name)", async () => {
    routes.set(SITE_HOST, { kind: "site", siteId: "s00000003", index: false });
    const { socket } = await start();
    const sw = { "service-worker": "script" };
    for (const [host, path] of [[SITE_HOST, "/"], [SITE_HOST, "/css/a.css"], ["words-1.trycloudflare.com", `/${KEY}/index.html`]] as const) {
      expect((await send(socket, "GET", path, { host })).status, path).toBe(200);
      const a = await send(socket, "GET", path, { host, ...sw });
      expect(a.status, `${host}${path}`).toBe(404);
      expect(a.body).toBe("");
      expect(own(a.headers)).toEqual(miss);
    }
    expect((await send(socket, "HEAD", "/", { host: SITE_HOST, "service-worker": "" })).status).toBe(404);
  });

  it("a name whose site the lookup no longer gives: 404; a file of another size: 404", async () => {
    routes.set(SITE_HOST, { kind: "site", siteId: "s00000009", index: false });
    routes.set("promo.example.com", { kind: "site", siteId: "s00000003", index: false });
    const { socket } = await start();
    expect((await send(socket, "GET", "/", { host: SITE_HOST })).status).toBe(404);
    writeFileSync(join(dir, "index.html"), "<h1>Changed</h1>");
    expect((await send(socket, "GET", "/", { host: "promo.example.com" })).status).toBe(404);
  });

  it("over the cap of a name: 429; the links have their own cap", async () => {
    routes.set(SITE_HOST, { kind: "site", siteId: "s00000003", index: false });
    const { socket } = await start({ burst: 2, perSecond: 1 });
    expect((await send(socket, "GET", "/", { host: SITE_HOST })).status).toBe(200);
    expect((await send(socket, "GET", "/", { host: SITE_HOST })).status).toBe(200);
    const c = await send(socket, "GET", "/", { host: SITE_HOST });
    expect(c).toMatchObject({ status: 429, body: "" });
    expect((await send(socket, "GET", `/${KEY}/`)).status).toBe(200);
  });

  it("the check path: the answer only for the nonce of a check under way on that name", async () => {
    checks.set(SITE_HOST, { nonce: NONCE, answer: "a1b2" });
    const { socket } = await start();
    const a = await send(socket, "GET", `/.well-known/sites-check/${NONCE}`, { host: SITE_HOST });
    expect(a).toMatchObject({ status: 200, body: "a1b2" });
    expect(a.headers["content-type"]).toBe("text/plain; charset=utf-8");
    for (const [host, path] of [
      [SITE_HOST, `/.well-known/sites-check/${"0".repeat(32)}`],
      [SITE_HOST, `/.well-known/sites-check/${NONCE}x`],
      [SITE_HOST, `/.well-known/sites-check/${NONCE.toUpperCase()}A`],
      ["other.example.com", `/.well-known/sites-check/${NONCE}`],
      [LINKS_HOST, `/.well-known/sites-check/${NONCE}`],
      ["127.0.0.1", `/.well-known/sites-check/${NONCE}`],
    ] as const) {
      const m = await send(socket, "GET", path, { host });
      expect(m.status, `${host} ${path}`).toBe(404);
      expect(own(m.headers)).toEqual(miss);
    }
  });
});
