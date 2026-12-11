// server/widgets/api.ts — HTTP routes for agent widgets (spec "HTTP API").
// Unknown agents, malformed ids and master agents are 404. POST/PUT accept
// JSON only (415 otherwise): together with the global origin guard
// (server/origin.ts) no frame or foreign page can reach them. Agent-mode
// text is typed only with `confirmed: true`, which only the console's own
// buttons and confirm bar send. An action of a parts widget runs only when parts.json declares it, the
// call is confirmed and its args check out (partsAction.ts); an html widget's action route is as before.
//
// A widget with "service" in its meta.json (server/svc): its refresh gives the service's snapshot to
// the script on stdin, or makes it the data.json when the widget has no script (store.ts). Its
// choibot.service("restart") reaches the service route: with no `confirmed` the answer is 428 with the
// text "Restart <name>?" and the name from the console's record of the service, never from the widget;
// only the console's confirm bar sends `confirmed: true` with that name. The restart itself is the
// manager's one check (restartNotByPerson): a try-restart of a running service only.
//
// A widget pinned as a page (server/pages) outlives its agent: with no agent record file its routes
// still answer ("kept"), a script runs in the workspace folder, and nothing is typed (409). A record
// file that is there but cannot be read is not a deleted agent: its widgets are not kept, and their
// routes answer 404, as for an unknown agent. A pinned widget is not removed from the strip: the
// person unpins the page first (409).
import { statSync } from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPersistentKind, type AgentRecord, type SessionStore } from "../agents/store.js";
import type { PinStore } from "../pages/store.js";
import { askMessage, refreshMessage, type AgentTyper } from "./agent.js";
import { WidgetError } from "./errors.js";
import { cleanFaults } from "./faults.js";
import { uiFromObject } from "./meta.js";
import { checkPartsAction, WIDGET_CHANGED } from "./partsAction.js";
import { isAgentId, isWidgetId } from "./paths.js";
import { NO_SERVICES, type WidgetInfo, type WidgetServices, type WidgetStore } from "./store.js";
import { SvcError } from "../svc/store.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { RESTART_ERR, restartReply, type SvcView } from "../svc/manager.js";

export type WidgetsApiDeps = {
  agents: Pick<SessionStore, "load" | "exists">;
  widgets: WidgetStore;
  typer: AgentTyper;
  workspaceDir: string;
  pages?: Pick<PinStore, "isPinned">;
  // The pages are on (the console has the chief). Off: the widgets of a deleted agent answer 404
  // and run no script, as for any widget of a deleted agent; the pin list still keeps their folders.
  pagesOn?: boolean;
  // The services of the console (a getter: the console makes them after the widgets). undefined: none.
  services?: () => WidgetServices | undefined;
  // The gate of the person's presses (chief/gate.ts). The confirmed restart is the person's press;
  // undefined: no chief, so no services either.
  gate?: ChiefGate;
};

const NOT_FOUND = { error: "not found" };
const FAULT_BODY = 16 * 1024;
export const AGENT_GONE = "The agent of this page is deleted.";
export const UNPIN_FIRST = "Unpin this page first.";
export const SERVICE_ERR = {
  verb: "a widget asks only for a restart",
  none: "this widget names no service",
  read: "the state of the service could not be read",
} as const;
type Params = { id: string; wid?: string };
type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

async function requireJson(req: FastifyRequest, reply: FastifyReply) {
  const ct = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") return reply.code(415).send({ error: "content type must be application/json" });
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

// WidgetError → its status and message; anything else stays a 500.
const guard = (fn: Handler): Handler => async (req, reply) => {
  try {
    return await fn(req, reply);
  } catch (e) {
    if (e instanceof WidgetError) return reply.code(e.code).send({ error: e.message });
    throw e;
  }
};

export function registerWidgetsApi(app: FastifyInstance, deps: WidgetsApiDeps): void {
  const { agents, widgets, typer } = deps;
  const json = { preHandler: requireJson };
  // Same rule as recovery.ts: the record's spawn dir, else worktree/workspace. A kept widget (no
  // record) runs in the workspace folder, and so does a widget whose record is there but whose
  // folder is gone (its agent's own folder may be removed).
  // Gone = no such folder. Another error (a folder that this user cannot read) keeps the folder:
  // the script may run as another user.
  const isGone = (p: string): boolean => {
    try { return !statSync(p).isDirectory(); } catch (e) { const c = (e as NodeJS.ErrnoException).code; return c === "ENOENT" || c === "ENOTDIR"; }
  };
  const cwdOf = (rec: AgentRecord | null): string => {
    const own = rec ? rec.cwd ?? (rec.repo ? rec.worktree : null) : null;
    return own !== null && !isGone(own) ? own : deps.workspaceDir;
  };
  const pinned = (id: string, wid: string): Promise<boolean> => deps.pages?.isPinned(id, wid) ?? Promise.resolve(false);

  // A worker's live record; "persistent" for a lead, the fleet master or the Coordinator; null for
  // an unknown id, a deleted record or a record that cannot be read.
  async function liveAgent(id: string): Promise<AgentRecord | null | "persistent"> {
    if (!isAgentId(id)) return null;
    const rec = await agents.load(id);
    if (!rec) return null;
    return isPersistentKind(rec.kind) ? "persistent" : rec;
  }

  // Deleted: no record file. A record that cannot be read has its file (SessionStore.exists).
  // With the pages off, no agent counts as deleted here: no kept widget answers.
  const deleted = async (id: string): Promise<boolean> => deps.pagesOn === true && !(await agents.exists(id));

  // The widget a route acts on: the agent's own (rec), or a kept one (rec null) when the record
  // is deleted and the widget is pinned as a page.
  async function placeOf(req: FastifyRequest): Promise<{ id: string; rec: AgentRecord | null; wid: string } | null> {
    const { id, wid } = req.params as Params;
    if (!isAgentId(id) || !isWidgetId(wid)) return null;
    const rec = await liveAgent(id);
    if (rec === "persistent") return null;
    if (rec) return { id, rec, wid };
    return (await pinned(id, wid)) && (await deleted(id)) ? { id, rec: null, wid } : null;
  }

  async function widgetOf(req: FastifyRequest): Promise<{ id: string; rec: AgentRecord | null; wid: string; info: WidgetInfo } | null> {
    const p = await placeOf(req);
    if (!p) return null;
    const info = await widgets.info(p.id, p.wid);
    return info ? { ...p, info } : null;
  }

  app.get("/api/agents/:id/widgets", guard(async (req, reply) => {
    const { id } = req.params as Params;
    const rec = await liveAgent(id);
    if (rec === "persistent") return reply.code(404).send(NOT_FOUND);
    if (rec) return { widgets: await widgets.list(rec.id) };
    // A deleted agent: only its kept widgets, and 404 when none is kept.
    if (!isAgentId(id) || !deps.pages || !(await deleted(id))) return reply.code(404).send(NOT_FOUND);
    const all = await widgets.list(id);
    const kept: WidgetInfo[] = [];
    for (const w of all) if (await pinned(id, w.id)) kept.push(w);
    if (kept.length === 0) return reply.code(404).send(NOT_FOUND);
    return { widgets: kept };
  }));

  app.get("/api/agents/:id/widgets/:wid", guard(async (req, reply) => {
    const p = await placeOf(req);
    if (!p) return reply.code(404).send(NOT_FOUND);
    const raw = (req.query as { since?: string }).since;
    const since = raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : undefined;
    const payload = await widgets.get(p.id, p.wid, since);
    if (!payload) return reply.code(404).send(NOT_FOUND);
    return payload;
  }));

  app.post("/api/agents/:id/widgets/:wid/refresh", json, guard(async (req, reply) => {
    const w = await widgetOf(req);
    if (!w) return reply.code(404).send(NOT_FOUND);
    const body = asObj(req.body);
    // A parts widget's refresh takes no args (spec widget-parts §4): its script gets {}.
    const args = w.info.kind === "parts" ? undefined : body.args;
    // A service with no script: the console's snapshot is the data, and no agent is asked.
    if (w.info.service !== null && !w.info.hasRefresh) {
      const r = await widgets.refreshService(w.id, w.wid, args);
      return { mode: "script", data: r.data, status: r.status };
    }
    if (w.info.hasRefresh) {
      const r = await widgets.refreshScript(w.id, w.wid, cwdOf(w.rec), args);
      return { mode: "script", data: r.data, status: r.status };
    }
    if (!w.rec) return reply.code(409).send({ error: AGENT_GONE });
    const text = refreshMessage(w.wid, widgets.dir(w.id, w.wid), args);
    typer.check(w.rec, w.wid);
    if (body.confirmed !== true) return reply.code(428).send({ needsConfirm: true, text });
    await typer.type(w.rec, w.wid, text);
    return { mode: "agent" };
  }));

  app.post("/api/agents/:id/widgets/:wid/action", json, guard(async (req, reply) => {
    const w = await widgetOf(req);
    if (!w) return reply.code(404).send(NOT_FOUND);
    const body = asObj(req.body);
    if (w.info.kind === "parts") {
      // A parts widget runs only a declared, confirmed action with checked args (partsAction.ts).
      if (!w.rec) return reply.code(409).send({ error: AGENT_GONE });
      const parts = await widgets.parts(w.id, w.wid);
      if (!parts) return reply.code(404).send(NOT_FOUND);
      const c = checkPartsAction({ parts, body });
      if (!c.ok) return reply.code(c.code).send({ error: c.error });
      return { result: await widgets.action(w.id, w.wid, c.name, cwdOf(w.rec), c.args) };
    }
    // A confirm is a step of a parts view only: a confirmed call to another kind of widget comes from a
    // view of a widget that changed since, and nothing runs.
    if ("confirmed" in body) return reply.code(409).send({ error: WIDGET_CHANGED });
    if (!isWidgetId(body.name)) return reply.code(400).send({ error: "bad action name" });
    return { result: await widgets.action(w.id, w.wid, body.name, cwdOf(w.rec), body.args) };
  }));

  app.post("/api/agents/:id/widgets/:wid/ask", json, guard(async (req, reply) => {
    const w = await widgetOf(req);
    if (!w) return reply.code(404).send(NOT_FOUND);
    const body = asObj(req.body);
    if (!w.rec) return reply.code(409).send({ error: AGENT_GONE });
    if (typeof body.text !== "string" || !body.text.trim()) return reply.code(400).send({ error: "text required" });
    const text = askMessage(w.wid, body.text);
    typer.check(w.rec, w.wid);
    if (body.confirmed !== true) return reply.code(428).send({ needsConfirm: true, text });
    await typer.type(w.rec, w.wid, text);
    return { ok: true };
  }));

  app.post("/api/agents/:id/widgets/:wid/service", json, guard(async (req, reply) => {
    const w = await widgetOf(req);
    if (!w) return reply.code(404).send(NOT_FOUND);
    const body = asObj(req.body);
    if (body.verb !== "restart") return reply.code(400).send({ error: SERVICE_ERR.verb });
    const name = w.info.service;
    if (name === null) return reply.code(400).send({ error: SERVICE_ERR.none });
    const services = deps.services?.();
    if (!services) return reply.code(409).send({ error: NO_SERVICES });
    if (body.confirmed !== true) {
      let v: SvcView;
      try {
        v = await services.view(name);
      } catch (e) {
        if (e instanceof SvcError && e.status === 404) return reply.code(404).send({ error: RESTART_ERR["no-service"] });
        req.log.warn(`[widgets] ${w.id}/${w.wid}: ${SERVICE_ERR.read}: ${e instanceof Error ? e.message : String(e)}`);
        return reply.code(500).send({ error: SERVICE_ERR.read });
      }
      if (v.state !== "running") return reply.code(409).send({ error: RESTART_ERR["not-running"] });
      if (v.unfinished) return reply.code(409).send({ error: RESTART_ERR.unfinished });
      return reply.code(428).send({ needsConfirm: true, text: `Restart ${v.name}?`, name: v.name });
    }
    // The press is the person's, as on the Server page: an agent that writes "service" in its own
    // meta.json and sends the confirmed call itself gets the refusal of those presses (gateUser).
    if (!deps.gate) return reply.code(409).send({ error: NO_SERVICES });
    if (!(await gateUser(deps.gate, req, reply))) return reply;
    // The press names the service that the bar showed; a widget that names another one since is refused.
    if (body.name !== name) return reply.code(409).send({ error: WIDGET_CHANGED });
    const a = restartReply(await services.restartNotByPerson(name, "widget"));
    return reply.code(a.status).send(a.body);
  }));

  app.put("/api/agents/:id/widgets/:wid/state", json, guard(async (req, reply) => {
    const p = await placeOf(req);
    if (!p) return reply.code(404).send(NOT_FOUND);
    const body = asObj(req.body);
    if (!("state" in body)) return reply.code(400).send({ error: "state required" });
    if (!(await widgets.setState(p.id, p.wid, body.state))) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  }));

  // What the open page of a widget with the kit found wrong with itself (faults.ts). The same checks as
  // the state route; the body is small and only known kinds, names and numbers of it are kept.
  app.put("/api/agents/:id/widgets/:wid/faults", { ...json, bodyLimit: FAULT_BODY }, guard(async (req, reply) => {
    const p = await placeOf(req);
    if (!p) return reply.code(404).send(NOT_FOUND);
    const report = cleanFaults(req.body, Date.now());
    if (!report) return reply.code(400).send({ error: "not a fault report" });
    if (!(await widgets.setFaults(p.id, p.wid, report))) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  }));

  app.put("/api/agents/:id/widgets/:wid/ui", json, guard(async (req, reply) => {
    const p = await placeOf(req);
    if (!p) return reply.code(404).send(NOT_FOUND);
    if (!(await widgets.setUi(p.id, p.wid, uiFromObject(req.body)))) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  }));

  app.delete("/api/agents/:id/widgets/:wid", guard(async (req, reply) => {
    const p = await placeOf(req);
    if (!p) return reply.code(404).send(NOT_FOUND);
    if (await pinned(p.id, p.wid)) return reply.code(409).send({ error: UNPIN_FIRST });
    if (!(await widgets.remove(p.id, p.wid))) return reply.code(404).send(NOT_FOUND);
    return { ok: true };
  }));
}
