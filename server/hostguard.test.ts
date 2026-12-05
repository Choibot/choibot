import { describe, it, expect, afterEach } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { createServer, request } from "node:http";
import { connect, createServer as createNetServer, type AddressInfo } from "node:net";
import { hostAllowed, listenHost, registerHostGuard } from "./hostguard.js";
import type { EditionEnv } from "./edition.js";

describe("hostAllowed", () => {
  const P = 3100;
  it("accepts the three loopback names with the console's port, in any case", () => {
    for (const h of ["localhost:3100", "127.0.0.1:3100", "[::1]:3100", "LOCALHOST:3100", "LocalHost:3100", "[::1]:3100"]) {
      expect(hostAllowed(h, P), h).toBe(true);
    }
  });
  it("refuses a missing or empty Host", () => {
    expect(hostAllowed(undefined, P)).toBe(false);
    expect(hostAllowed("", P)).toBe(false);
    expect(hostAllowed(" ", P)).toBe(false);
  });
  it("refuses a foreign name, also one that points at 127.0.0.1", () => {
    for (const h of [
      "evil.example:3100", "localhost.:3100", "sub.localhost:3100", "localhost.evil.example:3100",
      "127.0.0.2:3100", "0.0.0.0:3100", "127.1:3100", "2130706433:3100", "0x7f000001:3100",
      "console.example.ts.net", "evil.example", "localhost@evil.example:3100",
    ]) {
      expect(hostAllowed(h, P), h).toBe(false);
    }
  });
  it("refuses another port, a port with a leading zero, an empty port and no port", () => {
    for (const h of ["localhost:3000", "localhost:03100", "localhost:", "localhost", "127.0.0.1", "[::1]", "localhost:3100:3100", "localhost:+3100", "localhost: 3100"]) {
      expect(hostAllowed(h, P), h).toBe(false);
    }
  });
  it("refuses the other IPv6 forms of loopback", () => {
    for (const h of ["[::ffff:127.0.0.1]:3100", "[0:0:0:0:0:0:0:1]:3100", "[::1%lo]:3100", "[::1%25lo]:3100", "::1:3100", "[::01]:3100"]) {
      expect(hostAllowed(h, P), h).toBe(false);
    }
  });
  it("accepts a name with no port only when the port is 80", () => {
    expect(hostAllowed("localhost", 80)).toBe(true);
    expect(hostAllowed("[::1]", 80)).toBe(true);
    expect(hostAllowed("localhost:80", 80)).toBe(true);
    expect(hostAllowed("evil.example", 80)).toBe(false);
  });
});

describe("listenHost", () => {
  const mac = (HOST?: string) => ({ CHOIBOT_EDITION: "local-mac", ...(HOST === undefined ? {} : { HOST }) });
  it("a local edition listens on 127.0.0.1 with no HOST, and keeps a loopback HOST", () => {
    expect(listenHost(mac())).toEqual({ host: "127.0.0.1" });
    expect(listenHost(mac(""))).toEqual({ host: "127.0.0.1" });
    for (const h of ["127.0.0.1", "::1", "localhost"]) expect(listenHost(mac(h)), h).toEqual({ host: h });
    expect(listenHost({ CHOIBOT_EDITION: "local-windows", HOST: "::1" })).toEqual({ host: "::1" });
  });
  it("a local edition does not use any other HOST: 127.0.0.1 and one line that says so", () => {
    for (const h of ["0.0.0.0", "::", "192.168.64.2", "LOCALHOST", " 127.0.0.1", "127.0.0.2", "::ffff:127.0.0.1", "guest.example"]) {
      const r = listenHost(mac(h));
      expect(r.host, h).toBe("127.0.0.1");
      expect(r.note, h).toBe(`[edition] a local edition listens on loopback only: HOST=${h} is not used; the console listens on 127.0.0.1`);
    }
  });
  it("the server edition: HOST, else all addresses, as before", () => {
    expect(listenHost({})).toEqual({ host: "0.0.0.0" });
    expect(listenHost({ HOST: "0.0.0.0" })).toEqual({ host: "0.0.0.0" });
    expect(listenHost({ HOST: "10.0.0.5" })).toEqual({ host: "10.0.0.5" });
    expect(listenHost({ HOST: "" })).toEqual({ host: "" });
    expect(listenHost({ CHOIBOT_EDITION: "LOCAL-MAC", HOST: "0.0.0.0" })).toEqual({ host: "0.0.0.0" });
  });
});

// A real listener: the guard is on the HTTP server's own events, so app.inject (which does not
// pass them) cannot prove it.
describe("registerHostGuard", () => {
  let app: FastifyInstance;
  let port = 0;
  afterEach(async () => { await app.close(); });

  // A free port first: the guard is registered before the listen, as in index.ts (first hook).
  const freePort = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const s = createNetServer();
      s.on("error", reject);
      s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => resolve(p)); });
    });

  async function build(env: EditionEnv): Promise<boolean> {
    app = Fastify();
    port = await freePort();
    const on = registerHostGuard(app, { port, env });
    // A hook that would answer before any route: the guard must still come first.
    app.addHook("onRequest", async (req, reply) => {
      if (req.url === "/early") return reply.code(200).send("early");
    });
    await app.register(websocket);
    app.get("/api/x", async () => ({ ok: true }));
    app.post("/api/x", async () => ({ ok: true }));
    app.get("/api/events", (_req, reply) => {
      reply.raw.writeHead(200, { "content-type": "text/event-stream" });
      reply.raw.end("data: hi\n\n");
    });
    app.get("/api/sock", { websocket: true }, (socket) => { socket.send("hi"); });
    await app.listen({ port, host: "127.0.0.1" });
    return on;
  }

  const get = (path: string, host: string, method = "GET"): Promise<{ status: number; body: string }> =>
    new Promise((resolve, reject) => {
      const r = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      });
      r.on("error", reject);
      r.end();
    });

  // A WebSocket handshake by hand: 101 when it passes, else the status of the answer.
  const upgrade = (host: string): Promise<number> =>
    new Promise((resolve, reject) => {
      const r = request({
        host: "127.0.0.1", port, path: "/api/sock",
        headers: { host, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" },
      });
      r.on("upgrade", (res, socket) => { socket.destroy(); resolve(res.statusCode ?? 0); });
      r.on("response", (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      r.on("error", reject);
      r.end();
    });

  // Bytes on a plain socket: a request with no Host header at all (HTTP/1.0).
  const raw = (text: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const s = connect(port, "127.0.0.1", () => s.write(text));
      let out = "";
      s.on("data", (c) => { out += c; });
      s.on("end", () => resolve(out));
      s.on("close", () => resolve(out));
      s.on("error", reject);
    });

  it("in a local edition: refuses a foreign Host on a route, an early hook, the event stream and a write", async () => {
    expect(await build({ CHOIBOT_EDITION: "local-mac" })).toBe(true);
    for (const path of ["/api/x", "/early", "/api/events", "/nothing-here"]) {
      const r = await get(path, `evil.example:${port}`);
      expect(r.status, path).toBe(403);
      expect(r.body).toBe(`Open ChoiBot at http://localhost:${port}.\n`);
    }
    expect((await get("/api/x", `evil.example:${port}`, "POST")).status).toBe(403);
    expect((await get("/api/x", `localhost:${port + 1}`)).status).toBe(403);
  });

  it("in a local edition: passes the three loopback names", async () => {
    await build({ CHOIBOT_EDITION: "local-windows" });
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, `LOCALHOST:${port}`]) {
      expect((await get("/api/x", host)).status, host).toBe(200);
    }
    const ev = await get("/api/events", `localhost:${port}`);
    expect(ev.status).toBe(200);
    expect(ev.body).toBe("data: hi\n\n");
  });

  it("in a local edition: refuses a WebSocket upgrade with a foreign Host, passes one on localhost", async () => {
    await build({ CHOIBOT_EDITION: "local-mac" });
    expect(await upgrade(`evil.example:${port}`)).toBe(403);
    expect(await upgrade(`127.0.0.2:${port}`)).toBe(403);
    expect(await upgrade(`localhost:${port}`)).toBe(101);
  });

  it("in a local edition: refuses a request with no Host header", async () => {
    await build({ CHOIBOT_EDITION: "local-mac" });
    const out = await raw("GET /api/x HTTP/1.0\r\n\r\n");
    expect(out).toMatch(/^HTTP\/1\.[01] 403 /);
  });

  // Fastify's second server (HOST a name of two addresses) sends its requests to the app's
  // routing, not through the first server's events: the hook refuses them. app.inject passes.
  it("in a local edition: the hook refuses a foreign Host that came by a second server; an inject passes", async () => {
    await build({ CHOIBOT_EDITION: "local-mac" });
    const second = createServer((req, res) => app.routing(req, res));
    await new Promise<void>((r) => second.listen(0, "127.0.0.1", r));
    const firstPort = port;
    port = (second.address() as AddressInfo).port;
    try {
      const r = await get("/api/x", `evil.example:${firstPort}`);
      expect(r.status).toBe(403);
      expect(r.body).toBe(`Open ChoiBot at http://localhost:${firstPort}.\n`);
      expect((await get("/early", `evil.example:${firstPort}`)).status).toBe(403);
      expect((await get("/api/x", `localhost:${firstPort}`)).status).toBe(200);
    } finally {
      await new Promise<void>((r) => second.close(() => r()));
    }
    expect((await app.inject({ method: "GET", url: "/api/x" })).statusCode).toBe(200);
  });

  it("the server edition: no guard, a foreign Host passes as before", async () => {
    for (const env of [{}, { CHOIBOT_EDITION: "" }, { CHOIBOT_EDITION: "LOCAL-MAC" }]) {
      expect(await build(env)).toBe(false);
      expect((await get("/api/x", `evil.example:${port}`)).status).toBe(200);
      expect(await upgrade(`evil.example:${port}`)).toBe(101);
      await app.close();
    }
    app = Fastify(); // for afterEach
  });
});
