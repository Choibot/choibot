// server/sites/previewRoutes.ts — "Look at it" over HTTP (spec 4c).
//
//   POST /api/sites/:id/preview   the person only (gateUser): a preview key for an offered site (its
//                                 ticket is open) or a kept one. The answer: {url: "/site-preview/<key>/"}.
//   POST /api/sites/:id/tab       the person only (gateUser): a tab key (preview.ts) for "Open in a
//                                 new tab". The same answer; the address is short-lived, its pages
//                                 open one time, and its files carry serve.ts SITE_TAB_CSP.
//   GET|HEAD /site-preview/:key/* a file of the copy, with no cookie and no device token: the key
//                                 is the check (preview.ts). Only an exact entry of the site's file
//                                 list is served (serve.ts resolveSitePath); never a folder list.
//
// Every answer under /site-preview/ is one of three: the file (200), the empty 429 of the cap, or
// the empty 404. The 404 is the same for every miss: a key of another form, a wrong or ended key, a
// removed site, a file that is not on the list, another method, a refusal of a gate, an error. The
// onSend hook of registerSitePreviewGuards sets the headers of all three (serve.ts siteHeaders), so
// no answer under the prefix leaves without them and none sets a cookie. The hook also makes every
// other status the empty 404: never a redirect (a folder with no last slash is a miss), a 304 or a
// 206. The file is streamed here in full (no static plugin): no ETag, no Last-Modified, no Range.
//
// The hosted door marks a caller with no door session (DOOR_SESSION_HEADER "none"). Such a request
// reaches only the files route: the first onRequest hook of the app answers every other request
// with the empty 404, before any gate that could take it for the person. A request for a test
// link's host (testLinkHost) or for a saved name of the own domain (ownNameHost, spec item 5) gets
// that 404 on every path: those names point at the share listener, never at the console's port.
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { SITES_OFF } from "./api.js";
import { headerHosts } from "./domain.js";
import { siteContentType } from "./check.js";
import { isSiteId } from "./id.js";
import { isSitePreviewRequest, previewKeys, SITE_PREVIEW_PREFIX, SITE_PREVIEW_ROUTE, type PreviewKeys } from "./preview.js";
import { RateCap, resolveSitePath, SITE_RATE, siteHeaders, siteTabHeaders } from "./serve.js";
import { NO_SITE, type SiteStore } from "./store.js";

export const SITE_PREVIEW_KEY_ROUTE = "/api/sites/:id/preview";
export const SITE_TAB_KEY_ROUTE = "/api/sites/:id/tab";
// Every other method and address under the prefix: the empty 404.
const SITE_PREVIEW_ANY_ROUTE = "/site-preview/*";
export const DOOR_SESSION_HEADER = "x-console-door-session";

const NOT_UNDERSTOOD = { error: "The request was not understood." };
// The key and the rest of the address (the file and an optional query), from the address as it came.
const PREVIEW_URL = /^\/site-preview\/([0-9a-f]{64})\/(.*)$/s;

// What the files route decided for a request: the onSend hook reads it. A request with no entry
// gets the empty 404.
// `tab`: the file of a tab key (its headers are serve.ts siteTabHeaders).
type Outcome = { kind: "file"; type: string; size: number; tab: boolean } | { kind: "capped" };
const outcomes = new WeakMap<IncomingMessage, Outcome>();

// "none" in the door's header (also once among several values).
function noDoorSession(v: string | string[] | undefined): boolean {
  if (v === undefined) return false;
  return (Array.isArray(v) ? v : [v]).some((one) => one.split(",").some((p) => p.trim().toLowerCase() === "none"));
}

// A test link's host (the tunnel of sharing, tunnel.ts): "<words>.trycloudflare.com", any case,
// with a port or a last dot. The link points at the share listener (listener.ts), never at the
// console's port: such a request on the console's port came through a tunnel.
const TEST_LINK_DOMAIN = "trycloudflare.com";
const HOST_HEADERS = ["host", ":authority", "x-forwarded-host"] as const;

function testLinkName(raw: string): boolean {
  let name = raw.trim().toLowerCase();
  if (name.startsWith("[")) return false;
  const colon = name.lastIndexOf(":");
  if (colon >= 0) name = name.slice(0, colon);
  name = name.replace(/\.+$/, "");
  return name === TEST_LINK_DOMAIN || name.endsWith(`.${TEST_LINK_DOMAIN}`);
}

// The saved names of the own domain (sharing.ts ownHosts). index.ts gives them once sharing runs.
export type OwnNames = () => Iterable<string>;

// A request that names a saved name of the own domain (any host header, any case, a port, a last dot).
export function ownNameHost(headers: Record<string, string | string[] | undefined>, ownNames?: OwnNames): boolean {
  if (!ownNames) return false;
  const asked = headerHosts(headers);
  if (asked.length === 0) return false;
  const saved = new Set(ownNames());
  return asked.some((h) => saved.has(h));
}

const tunnelHost = (headers: Record<string, string | string[] | undefined>, ownNames?: OwnNames): boolean =>
  testLinkHost(headers) || ownNameHost(headers, ownNames);

export function testLinkHost(headers: Record<string, string | string[] | undefined>): boolean {
  return HOST_HEADERS.some((h) => {
    const v = headers[h];
    if (v === undefined) return false;
    return (Array.isArray(v) ? v : [v]).some((one) => one.split(",").some(testLinkName));
  });
}

const underPreview = (req: FastifyRequest): boolean =>
  (req.raw.url ?? "").startsWith(SITE_PREVIEW_PREFIX) || req.routeOptions.url === SITE_PREVIEW_ROUTE || req.routeOptions.url === SITE_PREVIEW_ANY_ROUTE;

// The first hooks of the app (server/index.ts registers this before every other hook).
//   onRequest: a request for a test link's host gets the empty 404 (every path, every mode); a
//   request with no door session gets the files route only.
//   onSend: every answer under /site-preview/ gets the headers of serve.ts, and its body and status
//   are the file's, the cap's or the empty 404's.
export function registerSitePreviewGuards(app: FastifyInstance, ownNames?: OwnNames): void {
  app.addHook("onRequest", async (req, reply) => {
    if (tunnelHost(req.headers, ownNames)) return reply.code(404).headers(siteHeaders()).send();
    if (!noDoorSession(req.headers[DOOR_SESSION_HEADER])) return undefined;
    if (isSitePreviewRequest(req.method, req.raw.url ?? "") && req.routeOptions.url === SITE_PREVIEW_ROUTE) return undefined;
    return reply.code(404).headers(siteHeaders()).send();
  });

  app.addHook("onSend", async (req, reply, payload) => {
    if (!underPreview(req)) return payload;
    const out = outcomes.get(req.raw);
    for (const name of Object.keys(reply.getHeaders())) reply.removeHeader(name);
    if (out?.kind === "file" && reply.statusCode === 200) {
      reply.headers({ ...(out.tab ? siteTabHeaders(out.type) : siteHeaders(out.type)), "content-length": String(out.size) });
      return payload;
    }
    reply.headers(siteHeaders());
    reply.code(out?.kind === "capped" && reply.statusCode === 429 ? 429 : 404);
    // An empty string, not null: Fastify's HEAD step reads the payload.
    return "";
  });
}

// Fastify's answer to an address it cannot decode (the app's frameworkErrors, server/index.ts): under
// /site-preview/, with no door session and for a test link's host or a saved name the empty 404 of
// a miss; else Fastify's own 400.
export function previewFrameworkErrorsFor(ownNames?: OwnNames): (err: FastifyError, req: FastifyRequest, reply: FastifyReply) => void {
  return (err, req, reply) => {
    if ((req.raw.url ?? "").startsWith(SITE_PREVIEW_PREFIX) || noDoorSession(req.raw.headers[DOOR_SESSION_HEADER]) || tunnelHost(req.raw.headers, ownNames)) {
      // No hook runs here: the headers of the empty 404 are set in full.
      void reply.code(404).headers({ ...siteHeaders(), "content-length": "0" }).send();
      return;
    }
    void reply.code(err.statusCode ?? 400).send(err);
  };
}
export const previewFrameworkErrors = previewFrameworkErrorsFor();

export type SitePreviewDeps = {
  gate?: ChiefGate;
  sites?: Pick<SiteStore, "get" | "filesDir">;
  // The tests give their own; the console uses one store and one cap.
  keys?: PreviewKeys;
  cap?: RateCap;
};

const miss = (reply: FastifyReply): FastifyReply => reply.code(404).send();

export function registerSitePreview(app: FastifyInstance, d: SitePreviewDeps): void {
  const keys = d.keys ?? previewKeys;
  const cap = d.cap ?? new RateCap(SITE_RATE);

  // Each route has its own app.post line with its constant: the route walk of server/chief/access.test.ts
  // reads them from this file.
  const makeKey = (tab: boolean) => async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    if (!d.sites) return reply.code(503).send(SITES_OFF);
    if (!isSiteId(req.params.id)) return reply.code(400).send(NOT_UNDERSTOOD);
    const site = await d.sites.get(req.params.id);
    if (!site) return reply.code(404).send({ error: NO_SITE });
    return { url: `${SITE_PREVIEW_PREFIX}${keys.mint(site.id, { tab })}/` };
  };
  app.post<{ Params: { id: string } }>(SITE_PREVIEW_KEY_ROUTE, makeKey(false));
  app.post<{ Params: { id: string } }>(SITE_TAB_KEY_ROUTE, makeKey(true));

  // Any error on these routes (a hook's too): the empty 404 (the onSend hook sets its headers).
  const errorHandler = (_err: FastifyError, _req: FastifyRequest, reply: FastifyReply) => { void miss(reply); };

  app.get(SITE_PREVIEW_ROUTE, { errorHandler }, async (req, reply) => {
    // The address as it came: Fastify's decoded parameters are not used.
    const m = PREVIEW_URL.exec(req.raw.url ?? "");
    if (!m) return miss(reply);
    const entry = keys.find(m[1]!);
    if (!entry) return miss(reply);
    if (!cap.take(entry.key)) {
      outcomes.set(req.raw, { kind: "capped" });
      return reply.code(429).send();
    }
    const site = d.sites ? await d.sites.get(entry.siteId).catch(() => null) : null;
    if (!site) return miss(reply);
    const path = resolveSitePath(m[2]!, new Set(site.files.map((f) => f.path)));
    const listed = path === null ? undefined : site.files.find((f) => f.path === path);
    const type = path === null ? null : siteContentType(path);
    if (path === null || !listed || type === null) return miss(reply);
    // A tab key's page opens one time (a GET; a HEAD leaves it). A page: an HTML file, or any file
    // the browser opens as the page of a tab (an SVG can run script there). The check and the mark
    // are one step with no await between them: two requests at once never both get the page.
    const dest = req.headers["sec-fetch-dest"];
    const page = type.startsWith("text/html") || req.headers["sec-fetch-mode"] === "navigate" || dest === "document";
    if (entry.tab && page) {
      if (entry.tab.opened) return miss(reply);
      if (req.method === "GET") entry.tab.opened = true;
    }
    let fh: FileHandle;
    try {
      fh = await open(join(d.sites!.filesDir(site), path), constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return miss(reply);
    }
    let streaming = false;
    try {
      const st = await fh.stat();
      // The copy never changes after its ticket: a file of another size is not the listed one.
      if (!st.isFile() || st.size !== listed.size) return miss(reply);
      outcomes.set(req.raw, { kind: "file", type, size: st.size, tab: entry.tab !== undefined });
      reply.code(200);
      if (req.method === "HEAD" || st.size === 0) return reply.send(Readable.from([]));
      streaming = true;
      return reply.send(fh.createReadStream({ start: 0, end: st.size - 1, autoClose: true }));
    } finally {
      if (!streaming) await fh.close().catch(() => {});
    }
  });

  app.all(SITE_PREVIEW_ANY_ROUTE, { errorHandler }, async (_req, reply) => miss(reply));
}
