// server/hostguard.ts — a local edition (server/edition.ts) answers only a request whose Host
// header names this computer's loopback with the console's port. Why: the console listens on the
// guest's 127.0.0.1 and the engine forwards it to the computer's localhost, so any web page in
// the computer's browser can point a name of its own at 127.0.0.1 (DNS rebinding). For the
// browser that page is then same-origin, so the Origin guard (server/origin.ts) lets it write;
// its Host header still carries its own name. This guard refuses that name.
//
// It sits on the HTTP server's own events (as the front proxy's gate, server/frontproxy.ts), so it
// runs before every Fastify hook and route, every WebSocket upgrade (ours, the editor's, Next's),
// the event stream, and the 400 of an address that Fastify cannot decode. app.inject passes no
// server event: the console's own in-process calls are not touched.
//
// A second layer, the first onRequest hook: with a HOST that is a name of two addresses
// ("localhost"), Fastify listens with a second server whose requests do not pass the first
// server's events (its upgrades do: Fastify sends them to the first server). The hook checks each
// request that came on a real socket and that the events did not check.
//
// The server edition installs nothing: a console with no mark answers as before.
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DISPLAY_NAME } from "./brand.js";
import { isLocal, type EditionEnv } from "./edition.js";

// The only names that pass. A browser sends an IPv6 address in its short form ("[::1]").
const NAMES = ["localhost", "127.0.0.1", "[::1]"];

// The exact rule: the Host header, lower-cased, is one of NAMES, a colon and the port in plain
// digits. A browser leaves the port out only for port 80 (the default of http), so a name with
// no port passes only then. Nothing is trimmed or decoded: any other form is refused. A missing
// Host is refused (every browser sends one). X-Forwarded-Host is not read: a page can set it.
export function hostAllowed(host: string | undefined, port: number): boolean {
  if (typeof host !== "string" || host === "") return false;
  const h = host.toLowerCase();
  for (const name of NAMES) {
    if (h === `${name}:${port}`) return true;
    if (port === 80 && h === name) return true;
  }
  return false;
}

// The events of an HTTP server that carry a request (same sets as server/frontproxy.ts).
const REQUEST_EVENTS = new Set<string | symbol>(["request", "checkContinue", "checkExpectation"]);
const SOCKET_EVENTS = new Set<string | symbol>(["upgrade", "connect"]);

export function refusalText(port: number): string {
  return `Open ${DISPLAY_NAME} at http://localhost:${port}.\n`;
}

// The requests that the server's events checked (the hook does not check them again).
const checked = new WeakSet<IncomingMessage>();

// Always installs (the caller decides on the edition). An emit wrap installed later runs first,
// so call it after every other wrap of the same server.
export function installHostGuard(server: HttpServer, port: number): void {
  const text = refusalText(port);
  const length = String(Buffer.byteLength(text));
  const emit = server.emit.bind(server) as (event: string | symbol, ...args: unknown[]) => boolean;
  server.emit = ((event: string | symbol, ...args: unknown[]): boolean => {
    const onRequest = REQUEST_EVENTS.has(event);
    if (onRequest || SOCKET_EVENTS.has(event)) {
      const req = args[0] as IncomingMessage;
      if (hostAllowed(req.headers.host, port)) checked.add(req);
      else {
        if (onRequest) {
          const res = args[1] as ServerResponse;
          res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "content-length": length, connection: "close" });
          res.end(text);
        } else {
          const socket = args[1] as Socket;
          // A peer that goes away first: no error event with no listener (that would stop the
          // process).
          socket.on("error", () => socket.destroy());
          socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${length}\r\nconnection: close\r\n\r\n${text}`);
        }
        return true;
      }
    }
    return emit(event, ...args);
  }) as typeof server.emit;
}

// The second layer (see the top). A request of app.inject has no real socket: it passes.
export function hostHook(port: number) {
  const text = refusalText(port);
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (checked.has(req.raw) || !(req.raw.socket instanceof Socket)) return;
    if (hostAllowed(req.headers.host, port)) return;
    await reply.code(403).header("connection", "close").type("text/plain; charset=utf-8").send(text);
  };
}

// The address to listen on. A local edition listens on loopback only, by the code and not only by
// the guest set-up's HOST: with a guest address that the network reaches (a mirrored or bridged
// mode), a client that is not a browser could send "Host: localhost:<port>" and pass the check
// above. So a HOST that is not 127.0.0.1, ::1 or localhost is not used (exact values), and `note`
// is the one log line that says so. The server edition: HOST, else all addresses, as before.
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

export function listenHost(env: EditionEnv = process.env): { host: string; note?: string } {
  const host = env.HOST;
  if (!isLocal(env)) return { host: host ?? "0.0.0.0" };
  if (host === undefined || host === "") return { host: "127.0.0.1" };
  if (LOOPBACK_HOSTS.has(host)) return { host };
  return { host: "127.0.0.1", note: `[edition] a local edition listens on loopback only: HOST=${host} is not used; the console listens on 127.0.0.1` };
}

// In index.ts, before the first hook of the app and after the front proxy's gate. True when the
// guard is on (a local edition).
export function registerHostGuard(app: FastifyInstance, opts: { port: number; env?: EditionEnv }): boolean {
  if (!isLocal(opts.env ?? process.env)) return false;
  installHostGuard(app.server, opts.port);
  app.addHook("onRequest", hostHook(opts.port));
  return true;
}
