// server/sites/listener.ts — the share listener (spec item 4d): a second HTTP listener that serves
// the files of the shared sites to people with a link, and nothing else.
//
// It listens on a socket file, not on a TCP port: <sites data>/tunnel/listener.sock (listenerSocket),
// 0600, in a 0700 folder of the console's account. No other account can open it or put a file of
// its own at its path. At each listen a socket file left there is replaced; anything else at the
// path is refused and kept. close() removes the file.
//
// It is node:http, not the console's Fastify app: no cookie parser, no route of the console, no
// code path to them. The tunnel program (tunnel.ts) passes the requests of the links to it.
// The answer comes from the Host of the request (lower case, no port: domain.ts requestHost) and
// the lookup's route for it (sharing.ts route):
//   the links (the quick tunnel's own name in the quick mode, the name for links in the own mode):
//     GET and HEAD of /<link key>/<path>. The link key: 32 lower-case hex (16 random bytes), found
//     in constant time among the live links (serve.ts findKey). The headers of the preview
//     (serve.ts siteHeaders, with X-Robots-Tag).
//   a name of one site: GET and HEAD of /<path> of that site only, with serve.ts ownSiteHeaders
//     (its own origin; X-Robots-Tag unless the person let search engines list it).
//   /.well-known/sites-check/<32 hex> on a saved name: the answer of a check under way (Check).
//   The path: as serve.ts resolveSitePath reads it (only an exact entry of the site's file list,
//   of the listed size).
// Any other host (none, an IP address, a name that is not saved), any other request, an unknown
// key, a link past its end date, a missing file: the same empty 404 with the same headers. Over the
// request cap of a link or a name: an empty 429. No answer sets a cookie; the request's Cookie is
// not read.
// A link past its end date also calls onEnded (the end-date timer of sharing.ts is the main end:
// this is the check at each request).
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { siteContentType } from "./check.js";
import { CHECK_PREFIX, requestHost } from "./domain.js";
import { RateCap, SITE_RATE, findKey, ownSiteHeaders, resolveSitePath, siteHeaders } from "./serve.js";

export const LINK_KEY_HEX = 32;
// The caps of the listener (the rate cap is serve.ts SITE_RATE, per link key).
export const LISTENER_CAPS = {
  maxConnections: 64, headersTimeoutMs: 10_000, requestTimeoutMs: 15_000, keepAliveTimeoutMs: 5_000,
  // A connection with no byte in either way this long is closed (a reader that stopped).
  idleMs: 30_000,
} as const;

// The socket file of the listener of a sites data folder (the tunnel's config file names it).
export function listenerSocket(sitesDir: string): string {
  return join(resolve(sitesDir), "tunnel", "listener.sock");
}

// A socket path that the listener and the tunnel's config file take: absolute, and printable ASCII
// only (0x20 to 0x7e: no line break of any kind, no other control or non-ASCII character).
export function socketPathOk(socket: string): boolean {
  return isAbsolute(socket) && /^[\x20-\x7e]+$/.test(socket);
}

// One live link: its key, its site, its end date (ms).
export type SharedLink = { key: string; siteId: string; until: number };
// The files of a shared site: the folder and the exact file list, each path with its size (a file of
// another size is not the listed one: the copy never changes after its ticket).
export type SharedFiles = { dir: string; files: ReadonlyMap<string, number> };
// What a host name shows: the links, or one site at the top of the name.
export type HostRoute = { kind: "links" } | { kind: "site"; siteId: string; index: boolean };
export type SitesLookup = {
  links(): Iterable<SharedLink>;
  // The files of the site of a link, read at each request (a Replace keeps the key: the link then
  // opens the new copy). Null: the link is no longer live.
  files(link: SharedLink): Promise<SharedFiles | null>;
  // The route of a request's host. Null: nothing (the empty 404).
  route(host: string): HostRoute | null;
  // The files of the site at a name, read at each request. Null: the name no longer shows it.
  siteFiles(siteId: string, host: string): Promise<SharedFiles | null>;
  // The answer of a check under way for this name and nonce, or null.
  check(host: string, nonce: string): string | null;
};

export type SitesListenerOpts = {
  // The socket file: an absolute path (listenerSocket).
  socket: string;
  lookup: SitesLookup;
  now?: () => number;
  onEnded?: (siteId: string) => void;
  rate?: { burst: number; perSecond: number };
};

export type SitesListener = { server: Server; socket: string; close(): Promise<void> };

const code = (err: unknown): string => (err as NodeJS.ErrnoException | undefined)?.code ?? "error";

// Before the listen: the socket's folder (made 0700 when missing) is a folder of this account, not
// a link, 0700. A socket file at the path (an earlier listener that stopped with no close) is
// removed; anything else there is refused and kept.
async function socketReady(socket: string): Promise<void> {
  if (!socketPathOk(socket)) throw new Error("the socket: an absolute path of printable ASCII");
  const dir = dirname(socket);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory()) throw new Error(`${dir}: not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`${dir}: not a folder of this account`);
  await chmod(dir, 0o700);
  const old = await lstat(socket).catch((err: unknown) => {
    if (code(err) === "ENOENT") return null;
    throw err;
  });
  if (!old) return;
  if (!old.isSocket()) throw new Error(`${socket}: not a socket; it is kept`);
  await unlink(socket);
}

// The socket file is removed when it is still a socket.
async function removeSocket(socket: string): Promise<void> {
  try {
    if ((await lstat(socket)).isSocket()) await unlink(socket);
  } catch { /* gone */ }
}

const emptyAnswer = (res: ServerResponse, status: 404 | 429): void => {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { ...siteHeaders(), "content-length": "0" });
  res.end();
};

// The listener, listening on its socket file.
export async function createSitesListener(o: SitesListenerOpts): Promise<SitesListener> {
  const now = o.now ?? Date.now;
  const cap = new RateCap({ ...(o.rate ?? SITE_RATE), now });

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    req.resume(); // a body is never read
    if (req.method !== "GET" && req.method !== "HEAD") return emptyAnswer(res, 404);
    // A browser's fetch of a service worker script (each route): a site at a name is its own
    // origin, and a worker installed there would keep the site and run its script after the stop.
    // Page script cannot remove this header.
    if (req.headers["service-worker"] !== undefined) return emptyAnswer(res, 404);
    const host = requestHost(req.headers.host);
    if (!host) return emptyAnswer(res, 404);
    const url = req.url ?? "";
    if (url.startsWith(CHECK_PREFIX)) return checkAnswer(res, host, url.slice(CHECK_PREFIX.length));
    const route = o.lookup.route(host);
    if (!route) return emptyAnswer(res, 404);
    if (route.kind === "site") {
      const m = /^\/([^#]*)$/.exec(url);
      if (!m) return emptyAnswer(res, 404);
      if (!cap.take(`name:${host}`)) return emptyAnswer(res, 429);
      const site = await o.lookup.siteFiles(route.siteId, host);
      if (!site) return emptyAnswer(res, 404);
      return sendFile(req, res, site, m[1]!, (type) => ownSiteHeaders(type, route.index));
    }
    const m = /^\/([^/?#]*)\/([^#]*)$/.exec(url);
    if (!m) return emptyAnswer(res, 404);
    const link = findKey(m[1]!, o.lookup.links(), LINK_KEY_HEX);
    if (!link) return emptyAnswer(res, 404);
    if (link.until <= now()) {
      o.onEnded?.(link.siteId);
      return emptyAnswer(res, 404);
    }
    if (!cap.take(link.key)) return emptyAnswer(res, 429);
    const site = await o.lookup.files(link);
    if (!site) return emptyAnswer(res, 404);
    return sendFile(req, res, site, m[2]!, (type) => siteHeaders(type));
  };

  // The check of a name: 200 with the answer only for the nonce of a check under way.
  const checkAnswer = (res: ServerResponse, host: string, nonce: string): void => {
    const answer = /^[0-9a-f]{32}$/.test(nonce) ? o.lookup.check(host, nonce) : null;
    if (answer === null) return emptyAnswer(res, 404);
    if (!cap.take(`check:${host}`)) return emptyAnswer(res, 429);
    res.writeHead(200, { ...siteHeaders("text/plain; charset=utf-8"), "content-length": String(Buffer.byteLength(answer)) });
    res.end(answer);
  };

  // A file of a site's list (the path as resolveSitePath reads it), of the listed size.
  const sendFile = async (req: IncomingMessage, res: ServerResponse, site: SharedFiles, rest: string, headers: (type: string) => Record<string, string>): Promise<void> => {
    const path = resolveSitePath(rest, site.files);
    const type = path === null ? null : siteContentType(path);
    if (path === null || type === null) return emptyAnswer(res, 404);
    let fh: FileHandle;
    try {
      fh = await open(join(site.dir, path), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return emptyAnswer(res, 404);
    }
    let streaming = false;
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size !== site.files.get(path)) return emptyAnswer(res, 404);
      res.writeHead(200, { ...headers(type), "content-length": String(st.size) });
      if (req.method === "HEAD") { res.end(); return; }
      streaming = true;
      const stream = fh.createReadStream({ autoClose: true });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      stream.pipe(res);
    } finally {
      if (!streaming) await fh.close().catch(() => {});
    }
  };

  const server = createServer({
    headersTimeout: LISTENER_CAPS.headersTimeoutMs,
    requestTimeout: LISTENER_CAPS.requestTimeoutMs,
    keepAliveTimeout: LISTENER_CAPS.keepAliveTimeoutMs,
    // The time caps are checked each second (Node's default: 30 s).
    connectionsCheckingInterval: 1_000,
  }, (req, res) => {
    handle(req, res).catch(() => emptyAnswer(res, 404));
  });
  server.maxConnections = LISTENER_CAPS.maxConnections;
  server.keepAliveTimeout = LISTENER_CAPS.keepAliveTimeoutMs;
  server.setTimeout(LISTENER_CAPS.idleMs, (socket) => socket.destroy());

  const close = async (): Promise<void> => {
    await new Promise<void>((done) => {
      if (!server.listening) { done(); return; }
      server.close(() => done());
      server.closeAllConnections();
    });
    await removeSocket(o.socket);
  };
  await socketReady(o.socket);
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen({ path: o.socket }, () => {
      server.off("error", reject);
      done();
    });
  });
  try {
    await chmod(o.socket, 0o600);
  } catch (err) {
    await close();
    throw err;
  }
  return { server, socket: o.socket, close };
}
