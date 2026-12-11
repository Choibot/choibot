// server/chief/access.ts — strong protection: what each caller may ask of the console.
//
// Why: with strong protection the agents run as their own Linux account, but every process on
// the server can open 127.0.0.1, and server/auth.ts lets every loopback peer past the cookie
// layer. So in strong protection a request from loopback says nothing about who sent it: this
// hook decides from the caller's credential only (server/chief/auth.ts callerOf):
//   user         a paired device's token (x-choibot-user): every route (the routes check the rest);
//   master, lead, coordinator, agent   an agent's own token: the list of its level, below;
//   console      the token of the console's own account (consoletoken.ts): a short list;
//   none         no credential that verifies: the one allow-list of the front proxy's gate
//                (server/frontproxy.ts allowedWithoutDevice: the app's shell, /_next/static, the
//                icons, PAIRING_ROUTES, the files of a site preview) and, on this listener only, the routes with a token of
//                their own (OWN_TOKEN_ROUTES); for a TRUE loopback peer only (LOOPBACK_ROUTES),
//                the version that runs.
// FAIL CLOSED: a route that no list names is refused for every level but user, so a new route
// stays closed until it is listed on purpose. The routes keep their own checks (the owner of an
// item, the level, the spawn area) in addition.
//
// Basic mode (no strong protection) registers nothing: one account gives no wall in any case.
//
// Why a layer of its own, and not a "loopback" kind in registerDeviceGate (frontproxy.ts): that
// gate knows only "a paired device or not". On loopback the console's agents and its own account
// call too, with their own tokens; their levels are this layer. The answer to a caller with no
// credential is that gate's answer (401 "pair-required" for the API, 404 for a page), so the page
// opens its pairing screen in the same way.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isMasterKind, isPersistentKind, type AgentRecord, type SessionStore } from "../agents/store.js";
import { coordinatorMay } from "../coordinator/gate.js";
import { COORDINATOR_ID } from "../coordinator/paths.js";
import { isAgentId } from "../ids.js";
import { CLI_NAME } from "../brand.js";
import { allowedWithoutDevice, listenerKind, PAIRING_ROUTES } from "../frontproxy.js";
import { VERSION_ROUTE } from "../release.js";
import type { Caller, CallerLevel } from "./auth.js";
import { gateRoute, USER_ALONE_ERR, type ChiefGate } from "./gate.js";
import { hardenedDeployment } from "./hardened.js";
import type { QueueItem } from "./queue/types.js";

// "<METHOD> <route pattern>" as Fastify registers it (HEAD is read as GET).
export type RouteKey = string;

// The routes that check a token of their own (the route does it): an agent's hook (?token), the
// hook's read of a lead's work list (?token, the lead's own), the Recurring runner (x-cron-token),
// and the two use routes of the secrets: the route checks the agent's token or a run pass itself,
// on true loopback (secrets/api.ts). For loopback only: the front proxy never takes them.
export const OWN_TOKEN_ROUTES: ReadonlySet<RouteKey> = new Set([
  "POST /api/agents/:id/hook",
  "POST /api/agents/:id/work-context",
  "POST /api/cron/notify",
  "GET /api/secrets/names",
  "POST /api/secrets/use",
]);
// What a caller with no credential reaches on loopback: the front proxy's one allow-list and the
// routes above. NOT POST /api/chief/pair/start (log mode): it mints a pairing link and answers
// it, so any process that sent it with no agent header could claim that link and become the user.
// It is a write of the console's own account (`brain pair`, a person at the server's shell).
export const NONE_ROUTES: ReadonlySet<RouteKey> = new Set([...PAIRING_ROUTES, ...OWN_TOKEN_ROUTES]);
// What every caller reaches from a TRUE loopback peer (AccessRequest.loopback): the version that
// runs (server/release.ts: kind, version, commit, build id, channel, time of the build; no secret).
// The updater of a hosted server (root, on the server) reads it after each start, with no
// credential. Never through the front proxy's listener, never for another peer: there it stays a
// paired device's.
export const LOOPBACK_ROUTES: ReadonlySet<RouteKey> = new Set([`GET ${VERSION_ROUTE}`]);
// A loopback request with one of these headers came through a proxy on this server (tailscale
// serve, a tunnel) for another peer: it is not a true loopback peer. The last three are the ones
// of the tunnel of sharing (server/sites/tunnel.ts), on each request that it brings.
export const FORWARDED_HEADERS: readonly string[] = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip", "cf-ray", "cdn-loop"];
// The check of it, for the hook below and for the notice route (queue/api.ts), in both modes.
export const trueLoopback = (req: FastifyRequest): boolean =>
  listenerKind(req) === "loopback" && !FORWARDED_HEADERS.some((h) => req.headers[h] !== undefined);

// Which agent a rule with an `:id` may name: itself, a worker (not a persistent agent), a worker
// that the caller spawned, a queue item of the caller, or (a lead) an item of the caller or of a
// worker that it spawned.
export type Target = "self" | "worker" | "self-or-worker" | "spawned" | "self-or-spawned" | "own-item" | "own-or-spawned-item";
export type Rule = { route: RouteKey; target?: Target };

// A worker: what its CLI calls (bin/lib/queue.ts, remind.ts, agents.ts `pr` and `fetch-base`,
// issues.ts `issues`, cron.ts `list`), on itself or its own items. No list of agents, no events stream, no other
// agent's thread, screen, terminal or input, no spawn, stop or resume.
export const WORKER_RULES: readonly Rule[] = [
  { route: "POST /api/queue" },
  // The route lists only the caller's own items for this level (queue/api.ts).
  { route: "GET /api/queue" },
  { route: "GET /api/queue/:id", target: "own-item" },
  { route: "GET /api/queue/:id/page", target: "own-item" },
  { route: "POST /api/queue/:id/withdraw", target: "own-item" },
  // The routes take only the caller's own reminders (remind/api.ts mayManage).
  { route: "GET /api/reminders" },
  { route: "POST /api/reminders" },
  { route: "POST /api/reminders/:id/cancel" },
  { route: "GET /api/agents/:id", target: "self" },
  { route: "GET /api/agents/:id/pr", target: "self" },
  { route: "POST /api/agents/:id/pr", target: "self" },
  { route: "POST /api/agents/:id/fetch-base", target: "self" },
  // `issues`: the GitHub issues of its own repo only (gh/issues.ts: the repo comes from the
  // record, never from the caller; the route checks the caller again).
  { route: "GET /api/agents/:id/issues", target: "self" },
  { route: "GET /api/agents/:id/issues/:number", target: "self" },
  { route: "POST /api/agents/:id/issues/:number/comments", target: "self" },
  { route: "POST /api/agents/:id/issues", target: "self" },
  { route: "GET /api/cron/jobs" },
  { route: "GET /api/cron/jobs/:name/runs" },
  // `msg`: the route takes the sender from the credential and checks messageMay; a list shows only
  // the caller's own messages (messages/api.ts).
  { route: "POST /api/messages" },
  { route: "GET /api/messages" },
  { route: "GET /api/messages/peers" },
  // The services (svc/api.ts): a worker proposes one and reads; a worker and a lead may ask for the
  // restart of a running one (agent-restart: a try-restart, one in 10 minutes). The routes that
  // start, stop, restart or remove one are the person's alone, so no level has them.
  { route: "POST /api/svc/proposals" },
  { route: "GET /api/svc/services" },
  { route: "GET /api/svc/services/:name" },
  { route: "GET /api/svc/services/:name/logs" },
  { route: "POST /api/svc/services/:name/agent-restart" },
];

// A lead: a worker's list, plus its workers (its prompt, server/chief/leads/prompt.ts: agents
// spawn, list, resume, close, rename; leads report; queue show and recommend on its workers' items).
// It reads the thread and the screen only of a worker that IT spawned (the record's spawnedBy).
// `queue list`: every item, as before (the route filters only a worker's list).
const LEAD_ITEM_ROUTES: ReadonlySet<RouteKey> = new Set(["GET /api/queue/:id", "GET /api/queue/:id/page"]);
export const LEAD_RULES: readonly Rule[] = [
  // A lead reads the services and may ask for a restart (D2); only a worker proposes one
  // (svc/api.ts refuses a lead).
  ...WORKER_RULES.filter((r) => r.route !== "GET /api/agents/:id" && r.route !== "POST /api/svc/proposals" && !LEAD_ITEM_ROUTES.has(r.route)),
  { route: "GET /api/agents/:id", target: "self-or-spawned" },
  { route: "GET /api/queue/:id", target: "own-or-spawned-item" },
  { route: "GET /api/queue/:id/page", target: "own-or-spawned-item" },
  // The route takes only an item of the lead's own workers (queue/actions.ts recommend).
  { route: "POST /api/queue/:id/recommend", target: "own-or-spawned-item" },
  { route: "GET /api/agents" },
  { route: "GET /api/repos" },
  // The route refuses a repo outside the lead's area (agents/api.ts leadSpawnRefusal).
  { route: "POST /api/agents" },
  { route: "GET /api/agents/:id/thread", target: "spawned" },
  { route: "GET /api/agents/:id/screen", target: "spawned" },
  { route: "POST /api/agents/:id/stop", target: "spawned" },
  { route: "POST /api/agents/:id/resume", target: "spawned" },
  { route: "POST /api/agents/:id/close", target: "spawned" },
  // The title of a worker in the list (agents/api.ts rename: the same owner rule as close).
  { route: "POST /api/agents/:id/rename", target: "spawned" },
  // The review of a worker's change (strong protection: no GitHub login, and nothing is run in
  // the worker's folder): its recorded PR from GitHub by the console's login, and its own report.
  { route: "GET /api/agents/:id/pr-diff", target: "spawned" },
  { route: "GET /api/agents/:id/pr-file", target: "spawned" },
  { route: "GET /api/agents/:id/diff", target: "spawned" },
  { route: "GET /api/leads" },
  { route: "GET /api/leads/:area" },
  { route: "POST /api/leads/report" },
  // The work list of the lead's own area (work/api.ts leadArea: the record's area, never a name
  // in the request). No target: the `:id` of an item is not an agent.
  { route: "GET /api/lead-work" },
  // `work goals`: the goals of the user, read only (the user alone makes, renames and removes one).
  { route: "GET /api/lead-work/goals" },
  // `work kinds` and `work kinds add`: the kinds of the console; a lead adds one (the user alone
  // removes one). A worker has neither.
  { route: "GET /api/lead-work/kinds" },
  { route: "POST /api/lead-work/kinds" },
  { route: "POST /api/lead-work/items" },
  { route: "POST /api/lead-work/items/:id" },
  { route: "POST /api/lead-work/items/:id/link" },
  { route: "POST /api/lead-work/items/:id/done" },
  { route: "POST /api/lead-work/items/:id/drop" },
  { route: "POST /api/lead-work/dismiss/:ticket" },
];

// The fleet master (the user's assistant): its CLI (agents.ts, queue.ts, brain.ts, leads.ts,
// cron.ts) and the reads of the workers.
export const MASTER_RULES: readonly Rule[] = [
  { route: "POST /api/queue" },
  { route: "GET /api/queue" },
  { route: "GET /api/queue/:id" },
  { route: "GET /api/queue/:id/page" },
  { route: "POST /api/queue/:id/withdraw" },
  // NOT the answer (`queue answer --auto`) and NOT a merge (`agents merge-pr`): with strong
  // protection the user alone answers and merges (USER_ALONE_ROUTES below; the gates refuse them
  // too). A recommendation answers nothing: the user takes it or not. Undo reopens only the
  // master's own auto answer inside its window (QueueActions.undo); no new one exists here.
  { route: "POST /api/queue/:id/recommend" },
  { route: "POST /api/queue/:id/undo" },
  { route: "GET /api/reminders" },
  { route: "POST /api/reminders" },
  { route: "POST /api/reminders/:id/cancel" },
  { route: "GET /api/agents" },
  { route: "GET /api/repos" },
  { route: "POST /api/agents" },
  { route: "GET /api/agents/:id", target: "self-or-worker" },
  { route: "GET /api/agents/:id/thread", target: "worker" },
  { route: "GET /api/agents/:id/screen", target: "worker" },
  { route: "GET /api/agents/:id/tasks", target: "worker" },
  // The review of a worker's change, as for a lead (LEAD_RULES).
  { route: "GET /api/agents/:id/pr-diff", target: "worker" },
  { route: "GET /api/agents/:id/pr-file", target: "worker" },
  { route: "GET /api/agents/:id/diff", target: "worker" },
  { route: "GET /api/agents/:id/pr", target: "self-or-worker" },
  { route: "POST /api/agents/:id/pr", target: "self" },
  { route: "POST /api/agents/:id/fetch-base", target: "self" },
  { route: "POST /api/agents/:id/stop", target: "worker" },
  { route: "POST /api/agents/:id/resume", target: "worker" },
  { route: "POST /api/agents/:id/delete", target: "worker" },
  { route: "GET /api/brain" },
  { route: "GET /api/brain/rules" },
  // `brain add`: the route makes a candidate of the master's (brain/api.ts userOrMaster).
  { route: "POST /api/brain/rules" },
  { route: "POST /api/brain/decisions" },
  { route: "GET /api/coordinator" },
  // `coordinator tell` (bin/lib/fleet.ts).
  { route: "POST /api/coordinator/task" },
  // `cron note`: the route takes the user, the master and the Coordinator (cron/api.ts NOTE_LEVELS).
  { route: "POST /api/cron/jobs/:name/note" },
  { route: "GET /api/leads" },
  { route: "GET /api/leads/:area" },
  // The page's reads of the work lists (the writes are the user's alone).
  { route: "GET /api/work" },
  { route: "GET /api/work/:area" },
  { route: "GET /api/cron/jobs" },
  { route: "GET /api/cron/jobs/:name/runs" },
  // `msg`, as for a worker (WORKER_RULES).
  { route: "POST /api/messages" },
  { route: "GET /api/messages" },
  { route: "GET /api/messages/peers" },
];

// The console's own account: exactly what `doctor`, `status`, `access`, `setup` and the install
// agent (`repair`) call (bin/lib/doctor.ts askConsole; status runs systemctl only; access and the
// set-up's check ask "/", which is the shell), plus THREE writes: POST /api/chief/pair/start, which
// `brain pair` needs (a person at the server's shell makes a pairing link and claims it with
// `brain claim`, to get the user's rights), POST /api/queue/notice, which `queue notice` needs
// (a script of this account makes a plain ticket; the route has limits and sends it to no agent),
// and POST /api/secrets/pass: the runner of recurring tasks asks a pass for one run (the pass opens
// only the use routes of the secrets; the route checks the token and true loopback itself).
export const CONSOLE_RULES: readonly Rule[] = [
  { route: "GET /api/setup/steps" },
  { route: "POST /api/chief/pair/start" },
  { route: "POST /api/queue/notice" },
  { route: "POST /api/secrets/pass" },
];

const byLevel = (rules: readonly Rule[]): ReadonlyMap<RouteKey, Rule> => new Map(rules.map((r) => [r.route, r]));
export const LEVEL_RULES: Readonly<Record<"agent" | "lead" | "master" | "console", ReadonlyMap<RouteKey, Rule>>> = {
  agent: byLevel(WORKER_RULES),
  lead: byLevel(LEAD_RULES),
  master: byLevel(MASTER_RULES),
  console: byLevel(CONSOLE_RULES),
};

// The routes that, with strong protection, only the user may call, and the refusal that an agent
// gets there (the CLI prints it): a merge of a pull request and the answer of a queue item.
export const USER_ALONE_ROUTES: ReadonlyMap<string, string> = new Map([
  ["POST /api/gh/pr/merge", USER_ALONE_ERR.merge],
  ["POST /api/agents/:id/merge", USER_ALONE_ERR.merge],
  ["POST /api/queue/:id/merge", USER_ALONE_ERR.merge],
  ["POST /api/queue/:id/answer", USER_ALONE_ERR.auto],
]);

export const ACCESS_ERR = {
  agent: "not an action of this agent (strong protection)",
  console: `this needs a paired device: in a shell of this server, run \`${CLI_NAME} brain pair <label>\`, then \`${CLI_NAME} brain claim <url>\``,
} as const;

export type AccessDeps = {
  agents: Pick<SessionStore, "load">;
  queue: { get(id: string): Promise<Pick<QueueItem, "agentId"> | null> };
};

// The request as the hook sees it. `loopback`: a TRUE loopback peer of the main listener: its socket
// (never a header) is 127.0.0.1 or ::1, it did not come in over the front proxy's private listener
// (server/frontproxy.ts listenerKind), and it carries no forwarding header (FORWARDED_HEADERS).
export type AccessRequest = { method: string; route: string | undefined; url: string; params: Record<string, unknown>; socket: boolean; loopback: boolean };

// The front proxy's allow-list (the app's shell and the pairing routes) or a route with a token of
// its own: what every caller reaches.
function open(r: AccessRequest, pageRoute: string): boolean {
  const method = r.method === "HEAD" ? "GET" : r.method;
  if (allowedWithoutDevice(r.method, r.url, r.route, pageRoute, r.socket)) return true;
  if (r.socket || r.route === undefined) return false;
  if (r.loopback && LOOPBACK_ROUTES.has(`${method} ${r.route}`)) return true;
  return OWN_TOKEN_ROUTES.has(`${method} ${r.route}`);
}

const isWorker = (rec: AgentRecord | null): boolean => rec !== null && !isPersistentKind(rec.kind) && rec.id !== COORDINATOR_ID;

async function targetOk(t: Target, caller: Caller, params: Record<string, unknown>, d: AccessDeps): Promise<boolean> {
  const id = params.id;
  if (typeof id !== "string") return false;
  if (t === "own-item" || t === "own-or-spawned-item") {
    const item = await d.queue.get(id);
    if (item === null || caller.agentId === undefined) return false;
    if (item.agentId === caller.agentId) return true;
    if (t === "own-item" || !isAgentId(item.agentId)) return false;
    const owner = await d.agents.load(item.agentId);
    return isWorker(owner) && owner!.spawnedBy === caller.agentId;
  }
  if ((t === "self" || t === "self-or-worker" || t === "self-or-spawned") && id === caller.agentId) return true;
  if (t === "self") return false;
  if (!isAgentId(id)) return false;
  const rec = await d.agents.load(id);
  if (t === "worker" || t === "self-or-worker") return isWorker(rec);
  return isWorker(rec) && rec!.spawnedBy !== undefined && rec!.spawnedBy === caller.agentId;
}

// The decision for one request: true = let it go on to the route.
export async function mayAccess(level: CallerLevel, caller: Caller, r: AccessRequest, pageRoute: string, d: AccessDeps): Promise<boolean> {
  if (level === "user") return true;
  if (open(r, pageRoute)) return true;
  const method = r.method === "HEAD" ? "GET" : r.method;
  // The page catch-all serves nothing more than its allow-list to a caller that is not the user.
  if (r.route === undefined || r.route === pageRoute || level === "none") return false;
  const key = `${method} ${r.route}`;
  // The Coordinator keeps its own gate as it is (coordinator/gate.ts): all reads, its 6 writes.
  if (level === "coordinator") return coordinatorMay(r.method, r.route);
  const rule = LEVEL_RULES[level].get(key);
  if (!rule) return false;
  return rule.target === undefined || targetOk(rule.target, caller, r.params, d);
}

// Registered after the auth layer and the first-run lock, before every route; only with strong
// protection. Returns whether it is on.
export function registerStrongAccess(app: FastifyInstance, d: AccessDeps & { gate: ChiefGate; pageRoute: string; env?: Record<string, string | undefined> }): boolean {
  if (!hardenedDeployment(d.env ?? process.env)) return false;
  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const caller = await d.gate.caller(req);
    const r: AccessRequest = {
      method: req.method, route: req.routeOptions.url, url: req.url,
      params: (req.params ?? {}) as Record<string, unknown>,
      socket: (req.headers.upgrade ?? "").toLowerCase() === "websocket",
      loopback: trueLoopback(req),
    };
    if (await mayAccess(caller.level, caller, r, d.pageRoute, d)) return undefined;
    if (!gateRoute(d.gate, reply)) return reply;
    if (caller.level === "console") return reply.code(403).send({ error: ACCESS_ERR.console });
    // No credential: the front proxy's answer (server/frontproxy.ts registerDeviceGate), so the
    // page opens its pairing screen (src/lib/chief.ts).
    if (caller.level === "none") {
      const path = req.url.split("?")[0];
      if (path === "/api" || path.startsWith("/api/")) return reply.code(401).send({ error: "pair-required" });
      return reply.code(404).type("text/plain; charset=utf-8").send("Not found");
    }
    const alone = r.route === undefined ? undefined : USER_ALONE_ROUTES.get(`${r.method} ${r.route}`);
    return reply.code(403).send({ error: alone ?? ACCESS_ERR.agent });
  });
  return true;
}

// ---------------------------------------------------------------- messages between agents
//
// Who may write to whom through the console (POST /api/messages): one rule for both modes, the
// table of 25 pairs in the spec (piece 2). In strong protection a worker cannot reach the chief
// account in any case; inside one Linux account this rule is a console rule.

// A party of a message. "worker": every record that is not the Coordinator, the master or a lead.
export type MsgParty = { kind: "user" } | { kind: "master" | "lead" | "coordinator" | "worker"; id: string; spawnedBy?: string };

export const MSG_REFUSED = {
  self: "you cannot write to yourself",
  toUser: "write to the user through the queue",
  leadToCoordinator: "a lead reports with leads report; the Coordinator reads the reports",
  leadNotOwnWorker: "a lead writes only to workers it started",
  coordinatorToWorker: "the Coordinator writes to leads and the master, not to workers",
  workerNotStarter: "a worker writes only to the agent that started it",
} as const;

export function msgPartyOf(rec: Pick<AgentRecord, "id" | "kind" | "spawnedBy">): MsgParty {
  const kind = rec.id === COORDINATOR_ID ? "coordinator" : isMasterKind(rec.kind) ? "master" : rec.kind === "lead" ? "lead" : "worker";
  return { kind, id: rec.id, ...(rec.spawnedBy === undefined ? {} : { spawnedBy: rec.spawnedBy }) };
}

type MsgAnswer = { ok: true } | { ok: false; reason: string };
const MSG_OK: MsgAnswer = { ok: true };
const refused = (reason: string): MsgAnswer => ({ ok: false, reason });
// True when `worker` was started by `starter`: the worker's spawnedBy is the starter's id.
const startedBy = (worker: MsgParty, starter: MsgParty): boolean =>
  worker.kind !== "user" && starter.kind !== "user" && worker.spawnedBy !== undefined && worker.spawnedBy === starter.id;

export function messageMay(sender: MsgParty, receiver: MsgParty): MsgAnswer {
  if (sender.kind === receiver.kind && (sender.kind === "user" || sender.kind === "master" || sender.kind === "coordinator")) {
    return refused(MSG_REFUSED.self);
  }
  if (sender.kind !== "user" && receiver.kind !== "user" && sender.id === receiver.id) return refused(MSG_REFUSED.self);
  if (receiver.kind === "user") return refused(MSG_REFUSED.toUser);
  switch (sender.kind) {
    case "user":
    case "master":
      return MSG_OK;
    case "lead":
      if (receiver.kind === "coordinator") return refused(MSG_REFUSED.leadToCoordinator);
      if (receiver.kind === "worker") return startedBy(receiver, sender) ? MSG_OK : refused(MSG_REFUSED.leadNotOwnWorker);
      return MSG_OK;
    case "coordinator":
      return receiver.kind === "worker" ? refused(MSG_REFUSED.coordinatorToWorker) : MSG_OK;
    case "worker":
      return (receiver.kind === "master" || receiver.kind === "lead") && startedBy(sender, receiver)
        ? MSG_OK : refused(MSG_REFUSED.workerNotStarter);
  }
}

// The id of a lead record is "lead-" and its area (leads/areas.ts leadId).
const LEAD_ID_PREFIX = "lead-";

// Can this record get a message: it is not closed, not removed, and a lead's area is known. The
// one place that decides it (the route, the peers list and the deliverer ask it). `areaKnown` is
// sync: a caller reads areas.json first.
export function canReceive(rec: AgentRecord, ctx: { areaKnown: (area: string) => boolean }): boolean {
  if (rec.closedAt !== undefined || rec.removedAt !== undefined) return false;
  if (rec.kind !== "lead") return true;
  return rec.id.startsWith(LEAD_ID_PREFIX) && ctx.areaKnown(rec.id.slice(LEAD_ID_PREFIX.length));
}
