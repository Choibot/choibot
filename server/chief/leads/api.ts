// server/chief/leads/api.ts — the /api/leads routes (spec §13). Registered only
// when CHIEF_ENABLED=1; every route answers 503 while misconfigured.
//   POST /api/leads         USER: start an area's lead (the spec names no other path)
//   POST /api/leads/:area/avatar  USER: the avatar pick of an area's lead (a number, lib/leadAvatar)
//   POST /api/leads/report  LEAD only: write report.md and add a lead-report digest line
//                           (no line for a report marked `needs: "none"`, master/quiet.ts)
//   GET  /api/leads         any session: the areas with their lead (sessionId, cwd, host)
//   GET  /api/leads/:area   any session: repos, lead id and the last report
//   GET  /api/leads/:area/about  USER: the "About your work" text of a lead with a role
//   PUT  /api/leads/:area/about  USER: write that text (it holds from the lead's next start)
//   GET  /api/leads/:area/removal  USER: what a removal of the lead meets (remove.ts)
//   POST /api/leads/:area/remove   USER: remove the lead (409: a worker runs or a ticket is open)
//   POST /api/leads/:area/restore  USER: bring a removed lead back and start it
//   GET  /api/removed-leads        USER: the removed leads, with the time of their deletion
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { stoppedOf, type AgentRecord, type SessionStore } from "../../agents/store.js";
import type { EventQueue } from "../../master/events.js";
import { LEAD_REPORT_NEEDS, leadReportIsAlert } from "../../master/quiet.js";
import { atomicWrite, onChain, readText } from "../files.js";
import { AVATAR_VARIANTS } from "../../../src/lib/leadAvatar.js";
import { CHIEF_ERR, gateRoute, gateUser, type ChiefGate } from "../gate.js";
import { AREA_KIND_ERR, AREA_RE, leadId, LEFT_NAME_ERR, REMOVED_KEEP_MS, REMOVED_NAME_ERR, ROLE_REPOS_ERR, type AreaStore } from "./areas.js";
import { aboutError, readAbout, writeAbout } from "./charter.js";
import type { LeadRuntimes } from "./lead.js";
import { removalCounts, refusalLine, removeLead, restoreLead, type RemoveDeps } from "./remove.js";
import { ROLE_STRONG_ERR, roleById, ROLES, type RoleId } from "./roles.js";

export type LeadsApiDeps = {
  gate: ChiefGate;
  areas: Pick<AreaStore, "read" | "setRole" | "setRepos" | "setAvatar" | "nameError">;
  agents: Pick<SessionStore, "load">;
  // <chiefDir>/leads: <area>/report.md lives here, console-side.
  leadsDir: string;
  events: Pick<EventQueue, "addLead">;
  runtimes: Pick<LeadRuntimes, "ensure">;
  ensureLead: (area: string) => Promise<string>;
  // A make of a lead ended (also one that failed part way): the kept answer of the set-up list is
  // old. Called before the answer of the route, as the page reads that list right after it.
  changed?: () => void;
  log?: (s: string) => void;
  // True while that lead waits for the second sign-in (chief/chiefwait.ts): its row says so.
  waits?: (leadId: string) => boolean;
  // That wait is for a Claude login that was signed out on the page (agents/loginhold.ts).
  waitsLogin?: (leadId: string) => boolean;
  // Remove and restore (remove.ts). Absent: those four routes answer 503.
  removal?: RemoveDeps;
  // The item "Run with no terminal" of the lead's pane (agents/recovery.ts noTerminalOffer): null
  // is no item; `why` holds it. The page has no rule of its own for it.
  noTerminal?: (rec: AgentRecord) => { why?: string } | null;
  // The switch of the leads is on (agents/recovery.ts noTerminalLeadsOn): GET /api/leads says so
  // in the header x-leads-no-terminal: 1, so the page waits for a lead's row before its terminal.
  leadsOn?: () => boolean;
};

// `role` and `about`: a lead with a role (roles.ts, charter.ts); `about` only with a role.
const ROLE_IDS = ROLES.map((r) => r.id) as [RoleId, ...RoleId[]];
const startBody = z.object({
  area: z.string().regex(AREA_RE), repos: z.array(z.string().min(1).max(100)).max(50),
  role: z.enum(ROLE_IDS).optional(), about: z.string().optional(),
});
const aboutBody = z.object({ about: z.string() });
export { ROLE_STRONG_ERR };
// `needs`: what the report asks of the master. "none" is a pure status report
// (written, no digest line); absent counts as not known, so the line passes.
const reportBody = z.object({ text: z.string().min(1).max(1500), needs: z.enum(LEAD_REPORT_NEEDS).optional() });

const avatarBody = z.object({ variant: z.number().int().min(0).max(AVATAR_VARIANTS - 1) });

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function registerLeadsApi(app: FastifyInstance, d: LeadsApiDeps): void {
  const { gate } = d;
  const log = d.log ?? ((s: string) => console.warn(s));
  const reportPath = (area: string): string => join(d.leadsDir, area, "report.md");

  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      try {
        return await fn(req, reply);
      } catch (e) {
        log(`[chief] leads ${req.method} ${req.routeOptions.url} failed: ${errText(e)}`);
        return reply.code(500).send({ error: "internal error" });
      }
    };

  const reportAt = async (area: string): Promise<number | null> => {
    try { return (await stat(reportPath(area))).mtimeMs; } catch { return null; }
  };

  app.post("/api/leads", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const b = startBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "invalid body" });
    const { area, repos, role, about } = b.data;
    // A removed lead keeps its name until it is deleted: the user brings it back instead.
    const taken = await d.areas.nameError(area);
    if (taken) return reply.code(409).send({ error: taken });
    if (role) {
      if (repos.length) return reply.code(400).send({ error: ROLE_REPOS_ERR });
      const bad = about === undefined ? null : aboutError(about);
      if (bad) return reply.code(400).send({ error: bad });
      if (gate.strong) return reply.code(409).send({ error: ROLE_STRONG_ERR });
      try {
        await d.areas.setRole(area, role);
      } catch (e) {
        if (errText(e) === AREA_KIND_ERR) return reply.code(409).send({ error: AREA_KIND_ERR });
        if (errText(e) === REMOVED_NAME_ERR || errText(e) === LEFT_NAME_ERR) return reply.code(409).send({ error: errText(e) });
        throw e;
      }
      // No about text: the one the lead has stays.
      if (about !== undefined) await writeAbout(join(d.leadsDir, area), about);
    } else {
      if (about !== undefined) return reply.code(400).send({ error: "about is only for a lead with a role" });
      try {
        await d.areas.setRepos(area, repos);
      } catch (e) {
        if (errText(e) === ROLE_REPOS_ERR) return reply.code(400).send({ error: ROLE_REPOS_ERR });
        if (errText(e) === REMOVED_NAME_ERR || errText(e) === LEFT_NAME_ERR) return reply.code(409).send({ error: errText(e) });
        throw e;
      }
    }
    // The runtime first, so the lead's inbox exists before its first event.
    d.runtimes.ensure(leadId(area), { starting: true, recordExists: true });
    try { return { id: await d.ensureLead(area) }; } finally { d.changed?.(); }
  }));

  // Only how the lead looks in the console: no lead is started and no repo changes.
  app.post("/api/leads/:area/avatar", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const b = avatarBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: `variant must be a whole number from 0 to ${AVATAR_VARIANTS - 1}` });
    const area = (req.params as { area: string }).area;
    if (!(await d.areas.setAvatar(area, b.data.variant))) return reply.code(404).send({ error: "unknown area" });
    return { area, avatar: b.data.variant };
  }));

  // The about text of an area with a role; null for any other name (404).
  const roleArea = async (req: FastifyRequest): Promise<string | null> => {
    const area = (req.params as { area: string }).area;
    if (!AREA_RE.test(area)) return null;
    const areas = await d.areas.read();
    return Object.hasOwn(areas, area) && roleById(areas[area].role) ? area : null;
  };

  app.get("/api/leads/:area/about", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const area = await roleArea(req);
    if (!area) return reply.code(404).send({ error: "no lead with a role has this name" });
    return { about: await readAbout(join(d.leadsDir, area)) };
  }));

  // Only the text: the lead reads it at its next start (charter.ts), so nothing is started here.
  app.put("/api/leads/:area/about", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const area = await roleArea(req);
    if (!area) return reply.code(404).send({ error: "no lead with a role has this name" });
    const b = aboutBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "about must be a text" });
    const bad = aboutError(b.data.about);
    if (bad) return reply.code(400).send({ error: bad });
    await writeAbout(join(d.leadsDir, area), b.data.about);
    return { about: b.data.about };
  }));

  // Remove and restore (remove.ts): the user alone. No list of access.ts names these routes.
  const removal = async (req: FastifyRequest, reply: FastifyReply): Promise<RemoveDeps | null> => {
    if (!(await gateUser(gate, req, reply))) return null;
    if (!d.removal) { reply.code(503).send({ error: CHIEF_ERR.misconfigured }); return null; }
    return d.removal;
  };
  const areaParam = (req: FastifyRequest): string => (req.params as { area: string }).area;

  app.get("/api/leads/:area/removal", guard(async (req, reply) => {
    const r = await removal(req, reply);
    if (!r) return reply;
    const c = await removalCounts(r, areaParam(req));
    if (!c) return reply.code(404).send({ error: "unknown area" });
    return { ...c, refusal: refusalLine(c) };
  }));

  app.post("/api/leads/:area/remove", guard(async (req, reply) => {
    const r = await removal(req, reply);
    if (!r) return reply;
    const out = await removeLead(r, areaParam(req));
    if (!out.ok) return reply.code(out.code).send({ error: out.error });
    // left: the workers that a lead in a turn started meanwhile and that did not close.
    return out.left.length > 0 ? { ok: true, left: out.left } : { ok: true };
  }));

  app.post("/api/leads/:area/restore", guard(async (req, reply) => {
    const r = await removal(req, reply);
    if (!r) return reply;
    const out = await restoreLead(r, areaParam(req));
    if (!out.ok) return reply.code(out.code).send({ error: out.error });
    return { id: out.id };
  }));

  app.get("/api/removed-leads", guard(async (req, reply) => {
    const r = await removal(req, reply);
    if (!r) return reply;
    // The role as GET /api/leads gives it (its id and name).
    return (await r.areas.removed()).map((a) => {
      const role = roleById(a.role);
      return {
        area: a.area, repos: a.repos,
        ...(a.avatar !== undefined ? { avatar: a.avatar } : {}),
        ...(role ? { role: { id: role.id, name: role.name } } : {}),
        removedAt: a.removedAt, deleteAt: a.removedAt + REMOVED_KEEP_MS, deleteFailed: a.deleteFailedAt !== undefined,
        folderLeft: a.homeLeftAt !== undefined,
      };
    });
  }));

  app.post("/api/leads/report", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    const rec = caller.level === "lead" && caller.agentId ? await d.agents.load(caller.agentId) : null;
    if (!rec || rec.kind !== "lead" || !rec.area || !AREA_RE.test(rec.area)) return reply.code(403).send({ error: "leads only" });
    const b = reportBody.safeParse(req.body ?? {});
    if (!b.success) {
      const needs = b.error.issues.some((i) => i.path[0] === "needs");
      return reply.code(400).send({ error: needs ? `needs must be one of ${LEAD_REPORT_NEEDS.join(", ")}` : "text must be 1 to 1500 characters" });
    }
    const path = reportPath(rec.area);
    await onChain(path, () => atomicWrite(path, b.data.text));
    if (leadReportIsAlert(b.data.needs)) d.events.addLead("lead-report", rec.area, rec.id);
    return { ok: true };
  }));

  app.get("/api/leads", guard(async (_req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const rows = [];
    for (const [area, e] of Object.entries(await d.areas.read())) {
      const rec = e.leadId ? await d.agents.load(e.leadId) : null;
      // The model the lead runs on (its last start), for the quiet tag of the list; its login
      // (absent = the default one), for the hover text and the pane's header.
      const model = rec?.runModel ?? rec?.model;
      const account = rec?.account;
      const role = roleById(e.role);
      const offer = rec && d.noTerminal ? d.noTerminal(rec) : null;
      rows.push({
        area, repos: e.repos, leadId: e.leadId ?? null, status: rec?.status ?? null, avatar: e.avatar ?? 0,
        reportAt: await reportAt(area), sessionId: rec?.sessionId ?? null, cwd: rec?.cwd ?? null,
        ...(model ? { model } : {}),
        ...(account ? { account } : {}),
        // The background work of the lead, for its word on the row (the page reads src/lib/bgWork.ts).
        ...(rec?.bg ? { bg: rec.bg } : {}),
        ...(role ? { role: { id: role.id, name: role.name } } : {}),
        ...(e.leadId && d.waits?.(e.leadId) ? { waits: true, ...(d.waitsLogin?.(e.leadId) ? { waitsLogin: true } : {}) } : {}),
        // host: the lead runs with no terminal; terminal: the user's choice of a terminal.
        ...(rec?.host === "headless" ? { host: "headless" as const } : {}),
        ...(rec?.terminal === true ? { terminal: true as const } : {}),
        ...(offer ? { noTerminal: offer } : {}),
        // Its program with no terminal stopped (agents/store.ts stoppedOf); null: not stopped.
        stopped: stoppedOf(rec),
      });
    }
    if (d.leadsOn?.()) reply.header("x-leads-no-terminal", "1");
    return rows;
  }));

  app.get("/api/leads/:area", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const area = (req.params as { area: string }).area;
    const areas = await d.areas.read();
    const e = AREA_RE.test(area) && Object.hasOwn(areas, area) ? areas[area] : undefined;
    if (!e) return reply.code(404).send({ error: "unknown area" });
    return { area, repos: e.repos, leadId: e.leadId ?? null, report: await readText(reportPath(area)) };
  }));
}
