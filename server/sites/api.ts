// server/sites/api.ts — the kept sites over HTTP (spec item 4b): the list, one site, Remove; and
// sharing with a link (spec item 4d):
//
//   POST /api/sites/sharing       {on}: the person's switch; on gets the tunnel program (may take long)
//   POST /api/sites/:id/share     {until: "24h"|"7d"|"30d", checked}: {until, link} ("30d": own tunnel only)
//   POST /api/sites/:id/stop      the person's "Stop sharing"
//   POST /api/sites/stop-all      the person's "Stop all sharing"
//   GET  /api/sites               adds {sharing: {on, ready, error?, cause?}, domain} and, on each shared row, {share: {until, link}}
// and the own domain (spec item 5):
//   POST /api/sites/tunnel        {action: "connect"|"replace", token} | {action: "again"} | {action: "disconnect"}: {ok, domain}
//   POST /api/sites/names         {host, site: <site id>|"links", until?, index?, checked?}: {ok, host, until}
//   POST /api/sites/names/:host/remove   the person's stop of a name
//   POST /api/sites/names/:host/check    {ok, reaches, line}: one GET to the name (sharing.ts check)
// The token is in the body of Connect and Replace only: never in an answer, a log line or the list.
//
// The link is in the share answer and the person's list only: never in one site's answer, a log
// line (sharing.ts logs the tunnel's address on "shared", not the key), a ticket or an agent's answer.
//
// Every route is for the paired person only (gateUser): an agent never lists, reads or removes a
// site. An agent has `queue add` of kind site and the answer of its own ticket, nothing more. Keep,
// Replace and No are the answer of the site ticket (the queue's answer route, console tab only), so
// the agent gets its word; there is no route of its own for them. With strong protection the access
// list (server/chief/access.ts) names none of these routes, so an agent level is refused there too.
// Without the chief there is no paired device: every route answers 403 NEEDS_CHIEF.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { isSiteId } from "./id.js";
import { siteSummary } from "./check.js";
import { LINKS, TOKEN_MAX, headerHosts, hostOf } from "./domain.js";
import type { DomainState, ShareFailure, Sharing } from "./sharing.js";
import { NO_SITE, type SiteRecord, type SiteStore } from "./store.js";
import { SHARING_DID_NOT_START, TUNNEL_ERROR_LINES } from "./tunnel.js";

// One kept site on a row of Settings > Sites: the facts, not the file list.
export type SiteView = {
  id: string; title: string; agentId: string; agentName: string; created: number; keptAt: number | null;
  state: SiteRecord["state"]; files: number; bytes: number;
};
// One site: the row's facts with the file list and the warnings.
export type SiteDetail = SiteView & { fileList: SiteRecord["files"]; warnings: SiteRecord["warnings"] };
// A row of the person's list: a shared site has its end date and its link.
export type SiteListRow = SiteView & { share?: { until: number; link: string | null } };
// The person's switch, and strong protection now (protectionOk()). error and cause: sharing did not
// start at this console start (the two lines of the Sharing row, as the switch's refusal gives them).
export type SharingView = { on: boolean; ready: boolean; error?: string; cause?: string };
// The own domain (Settings > Sites): sharing.ts DomainState with the line of a stopped tunnel.
// Never the token.
export type DomainView = Omit<DomainState, "error"> & { error?: string };
// A name that opens this console (the host of the request that saves it): the console's port
// refuses a saved name, so the person would lose the console at that name.
export const CONSOLE_NAME = "This name opens this console.";
export const CHECK_LINES = Object.freeze({
  yes: "This name reaches your sites.",
  no: "This name does not reach your sites yet.",
});

// No store: this console keeps no sites (index.ts: the sites folder is in a folder that the agents
// reach, with strong protection). The routes then answer 503 SITES_OFF.
// No sharing (tests of 4b): the list has no sharing facts, Remove is the store's, and the sharing
// routes answer 503 SITES_OFF.
export type SitesApiDeps = {
  gate?: ChiefGate;
  sites?: Pick<SiteStore, "list" | "get" | "remove">;
  sharing?: Pick<Sharing, "setOn" | "share" | "stop" | "stopAll" | "remove" | "state" | "ready"
    | "domainState" | "connect" | "reconnect" | "disconnect" | "addName" | "removeName" | "check">;
};

const NOT_UNDERSTOOD = { error: "The request was not understood." };
export const SITES_OFF = { error: "Sites are not available on this console." };

// The bodies (unknown keys refused).
const switchBody = z.object({ on: z.boolean() }).strict();
const shareBody = z.object({ until: z.enum(["24h", "7d", "30d"]), checked: z.boolean() }).strict();
const emptyBody = z.object({}).strict();
// The token as pasted (it may be inside Cloudflare's install command: sharing.ts takes the last word).
const tunnelBody = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["connect", "replace"]), token: z.string().min(1).max(TOKEN_MAX * 2) }).strict(),
  z.object({ action: z.literal("again") }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
]);
const nameBody = z.object({
  host: z.string().min(1).max(300),
  site: z.string().min(1).max(64).refine((v) => v === LINKS || isSiteId(v)),
  until: z.enum(["24h", "7d", "30d", "stop"]).optional(),
  index: z.boolean().optional(),
  checked: z.boolean().optional(),
}).strict();
const hostParam = (v: string): boolean => v.length > 0 && v.length <= 300;

// A refusal of sharing.ts: the line to show. A tunnel error of the switch: the cause on its own line.
function refusalCode(f: ShareFailure): number {
  if (f.refusal === "no-site" || f.refusal === "no-name") return 404;
  if (f.refusal === "not-understood") return 400;
  if (f.refusal === "tunnel") return 502;
  return 409;
}

export function siteView(r: SiteRecord): SiteView {
  const s = siteSummary(r.files);
  return {
    id: r.id, title: r.title, agentId: r.agentId, agentName: r.agentName, created: r.created, keptAt: r.keptAt ?? null,
    state: r.state, files: s.files, bytes: s.bytes,
  };
}

// The own tunnel's program can stop long after its start: its own line for that.
export const OWN_TUNNEL_STOPPED = "The tunnel program stopped.";
export function domainView(s: DomainState): DomainView {
  const { error, ...rest } = s;
  return { ...rest, ...(error ? { error: error === "exit" ? OWN_TUNNEL_STOPPED : TUNNEL_ERROR_LINES[error] } : {}) };
}

export function registerSitesApi(app: FastifyInstance, d: SitesApiDeps): void {
  app.get("/api/sites", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    if (!d.sites) return reply.code(503).send(SITES_OFF);
    const rows = (await d.sites.list()).map(siteView);
    if (!d.sharing) return { sites: rows };
    const [state, ready] = await Promise.all([d.sharing.state(), d.sharing.ready()]);
    const shared = new Map(state.shared.map((s) => [s.siteId, s]));
    const sites: SiteListRow[] = rows.map((r) => {
      const s = shared.get(r.id);
      return s ? { ...r, share: { until: s.until, link: s.link } } : r;
    });
    const sharing: SharingView = {
      on: state.on, ready, ...(state.blocked ? { error: SHARING_DID_NOT_START, cause: TUNNEL_ERROR_LINES[state.blocked] } : {}),
    };
    return { sites, sharing, domain: domainView(d.sharing.domainState()) };
  });

  app.get<{ Params: { id: string } }>("/api/sites/:id", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    if (!(await gateUser(d.gate, req, reply))) return reply;
    if (!d.sites) return reply.code(503).send(SITES_OFF);
    if (!isSiteId(req.params.id)) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await d.sites.get(req.params.id);
    if (!r) return reply.code(404).send({ error: NO_SITE });
    const detail: SiteDetail = { ...siteView(r), fileList: r.files, warnings: r.warnings };
    return detail;
  });

  // The person's Remove of a kept site (Settings > Sites, after a confirm). An offered copy is not
  // removed here: it goes with the end of its ticket.
  app.post<{ Params: { id: string } }>("/api/sites/:id/remove", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    if (!d.sites) return reply.code(503).send(SITES_OFF);
    if (!isSiteId(req.params.id)) return reply.code(400).send(NOT_UNDERSTOOD);
    // A shared site: its share stops first (sharing.ts remove).
    const r = d.sharing ? await d.sharing.remove(req.params.id, caller.device ?? "") : await d.sites.remove(req.params.id, caller.device ?? "");
    if (!r) return reply.code(404).send({ error: NO_SITE });
    return { ok: true, id: r.id };
  });

  // The person, with sharing: the device that acts (for the log), or null when the reply is sent.
  const person = async (req: FastifyRequest, reply: FastifyReply): Promise<{ device: string; sharing: NonNullable<SitesApiDeps["sharing"]> } | null> => {
    if (!d.gate) { void reply.code(403).send(NEEDS_CHIEF); return null; }
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return null;
    if (!d.sites || !d.sharing) { void reply.code(503).send(SITES_OFF); return null; }
    return { device: caller.device ?? "", sharing: d.sharing };
  };

  app.post("/api/sites/sharing", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    const b = switchBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await p.sharing.setOn(b.data.on, p.device);
    if (r.ok) return { ok: true, on: r.on };
    if (r.refusal === "tunnel" && r.tunnel) return reply.code(502).send({ error: SHARING_DID_NOT_START, cause: TUNNEL_ERROR_LINES[r.tunnel] });
    return reply.code(refusalCode(r)).send({ error: r.error });
  });

  app.post<{ Params: { id: string } }>("/api/sites/:id/share", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    if (!isSiteId(req.params.id)) return reply.code(400).send(NOT_UNDERSTOOD);
    const b = shareBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await p.sharing.share(req.params.id, { until: b.data.until, checked: b.data.checked, device: p.device });
    if (!r.ok) return reply.code(refusalCode(r)).send({ error: r.error });
    return { until: r.until, link: r.link };
  });

  app.post<{ Params: { id: string } }>("/api/sites/:id/stop", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    if (!isSiteId(req.params.id)) return reply.code(400).send(NOT_UNDERSTOOD);
    if (!emptyBody.safeParse(req.body ?? {}).success) return reply.code(400).send(NOT_UNDERSTOOD);
    return { ok: true, stopped: await p.sharing.stop(req.params.id, p.device) };
  });

  app.post("/api/sites/stop-all", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    if (!emptyBody.safeParse(req.body ?? {}).success) return reply.code(400).send(NOT_UNDERSTOOD);
    return { ok: true, stopped: await p.sharing.stopAll(p.device) };
  });

  // The own tunnel: Connect or Replace with a token, "Connect again", Disconnect.
  app.post("/api/sites/tunnel", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    const b = tunnelBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = b.data.action === "again" ? await p.sharing.reconnect()
      : b.data.action === "disconnect" ? await p.sharing.disconnect(p.device)
        : await p.sharing.connect(b.data.token, p.device);
    if (!r.ok) return reply.code(refusalCode(r)).send({ error: r.error });
    return { ok: true, domain: domainView(p.sharing.domainState()) };
  });

  // A name: the name for links, or a name of one kept site.
  app.post("/api/sites/names", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    const b = nameBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const host = hostOf(b.data.host);
    if (host && headerHosts(req.headers).includes(host)) return reply.code(409).send({ error: CONSOLE_NAME });
    const r = await p.sharing.addName(b.data, p.device);
    if (!r.ok) return reply.code(refusalCode(r)).send({ error: r.error });
    return { ok: true, host: r.host, until: r.until };
  });

  app.post<{ Params: { host: string } }>("/api/sites/names/:host/remove", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    if (!hostParam(req.params.host)) return reply.code(400).send(NOT_UNDERSTOOD);
    if (!emptyBody.safeParse(req.body ?? {}).success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await p.sharing.removeName(req.params.host, p.device);
    if (!r.ok) return reply.code(refusalCode(r)).send({ error: r.error });
    return { ok: true };
  });

  app.post<{ Params: { host: string } }>("/api/sites/names/:host/check", async (req, reply) => {
    const p = await person(req, reply);
    if (!p) return reply;
    if (!hostParam(req.params.host)) return reply.code(400).send(NOT_UNDERSTOOD);
    if (!emptyBody.safeParse(req.body ?? {}).success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await p.sharing.check(req.params.host);
    if (!r.ok) return reply.code(refusalCode(r)).send({ error: r.error });
    return { ok: true, reaches: r.reaches, line: r.reaches ? CHECK_LINES.yes : CHECK_LINES.no };
  });
}
