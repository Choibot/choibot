// server/svc/api.ts — the routes of the services. A worker agent proposes a service and reads;
// a lead reads. The person alone (gateUser: an agent gets "pair required") starts a proposal,
// says Not now, and stops, restarts, starts again or removes a service. An agent (a worker or a
// lead) may ask for the restart of a running service (agent-restart, decision D2): that route and
// the widget's service route (widgets/api.ts) are the only callers of the manager's one check,
// restartNotByPerson (a try-restart of a running service; one agent restart in 10 minutes).
//
// Each path is a literal on `app`: the route walk of strong protection (chief/access.test.ts)
// reads them here.
import { realpath } from "node:fs/promises";
import { isAbsolute, sep } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { gateRoute, gateUser, pairRequired, type ChiefGate } from "../chief/gate.js";
import { SvcCtlError } from "./control.js";
import { restartReply, SvcRefused, type SvcManager } from "./manager.js";
import { SvcError } from "./store.js";

export type SvcApiDeps = {
  gate: ChiefGate;
  manager: Pick<SvcManager, "list" | "view" | "logs" | "propose" | "notNow" | "start" | "stop" | "restart" | "startAgain" | "remove" | "restartNotByPerson">;
  /**
   * Basic protection: the work folder of an agent (null: no such agent, or it has none). The
   * console reads the folder of a proposal itself, so the folder must be in it. null (strong
   * protection): the helper reads the folder as the agents' account, with its own rules.
   */
  workDir: ((agentId: string) => Promise<string | null>) | null;
  log?: (s: string) => void;
};

export const SVC_ERR = {
  proposal: "a proposal is { name, dir, about, argv, settings, memoryMb?, update }",
  start: "a start is { sha256 }",
  worker: "only a worker agent proposes a service",
  agentRestart: "only an agent asks for a restart here; the person restarts on the Server page",
  folder: "the folder is not in your work folder",
  internal: "internal error",
} as const;

const Proposal = z.object({
  name: z.string(), dir: z.string(), about: z.string(), argv: z.array(z.string()), settings: z.record(z.string(), z.string()),
  memoryMb: z.number().optional(), update: z.boolean(),
}).strict();
const Start = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

const real = (p: string): Promise<string | null> => realpath(p).catch(() => null);

/** The real path of `dir` when it is the agent's work folder or a folder in it; else null. */
async function inWorkDir(dir: string, workDir: string | null): Promise<string | null> {
  if (!workDir || !isAbsolute(workDir) || !isAbsolute(dir) || dir.includes("\0")) return null;
  const [d, w] = await Promise.all([real(dir), real(workDir)]);
  if (d === null || w === null) return null;
  return d === w || d.startsWith(w.endsWith(sep) ? w : w + sep) ? d : null;
}

export function registerSvcApi(app: FastifyInstance, d: SvcApiDeps): void {
  const { gate, manager } = d;
  const log = d.log ?? ((s: string) => console.warn(s));

  // What an answer says of an error. A refusal is its code, and an error of the rules is its
  // one line. A step that the user manager refused is the name of the step: its own words go
  // to the log. Anything else is a line in the log and "internal error". So no answer has a
  // path or a stack.
  const answerOf = (req: FastifyRequest, e: unknown): { status: number; error: string } => {
    if (e instanceof SvcRefused) return { status: 409, error: e.code };
    if (e instanceof SvcError && !(e instanceof SvcCtlError)) return { status: e.status, error: e.message };
    log(`[services] ${req.method} ${req.routeOptions.url} failed: ${e instanceof Error ? e.message : String(e)}`);
    return { status: 500, error: e instanceof SvcCtlError ? e.line : SVC_ERR.internal };
  };
  const failed = (req: FastifyRequest, reply: FastifyReply, e: unknown): FastifyReply => {
    const a = answerOf(req, e);
    return reply.code(a.status).send({ error: a.error });
  };

  // ---- an agent proposes ----

  app.post("/api/svc/proposals", async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    if (caller.level !== "agent" || !caller.agentId) {
      return caller.agentHeaders ? reply.code(403).send({ error: SVC_ERR.worker }) : pairRequired(gate, reply);
    }
    const body = Proposal.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: SVC_ERR.proposal });
    try {
      let { dir } = body.data;
      if (d.workDir && isAbsolute(dir)) {
        const own = await inWorkDir(dir, await d.workDir(caller.agentId));
        if (own === null) return reply.code(400).send({ error: SVC_ERR.folder });
        dir = own;
      }
      return await manager.propose({ ...body.data, dir }, caller.agentId);
    } catch (e) {
      return failed(req, reply, e);
    }
  });

  // ---- what the page and an agent read ----

  app.get("/api/svc/services", async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    try {
      return await manager.list();
    } catch (e) {
      return failed(req, reply, e);
    }
  });

  app.get("/api/svc/services/:name", async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    try {
      return await manager.view((req.params as { name: string }).name);
    } catch (e) {
      return failed(req, reply, e);
    }
  });

  app.get("/api/svc/services/:name/logs", async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    try {
      return { lines: await manager.logs((req.params as { name: string }).name) };
    } catch (e) {
      return failed(req, reply, e);
    }
  });

  // ---- an agent asks for a restart (decision D2) ----

  app.post("/api/svc/services/:name/agent-restart", async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    if ((caller.level !== "agent" && caller.level !== "lead") || !caller.agentId) {
      return caller.agentHeaders || caller.level === "user" ? reply.code(403).send({ error: SVC_ERR.agentRestart }) : pairRequired(gate, reply);
    }
    const name = nameOf(req);
    const r = await manager.restartNotByPerson(name, { agentId: caller.agentId });
    log(`[services] agent-restart ${JSON.stringify(name).slice(1, -1)} by ${caller.agentId}: ${r}`);
    const a = restartReply(r);
    return reply.code(a.status).send(a.body);
  });

  // ---- the person's presses ----

  // One press of the person: the gate, the answer or the refusal, and then one line in the log
  // with the result ("ok", or the status and the error of the answer), so that a refused press
  // does not read as a press that worked.
  const press = async (req: FastifyRequest, reply: FastifyReply, what: string, on: string, run: () => Promise<unknown>): Promise<unknown> => {
    const caller = await gateUser(gate, req, reply);
    if (!caller) return reply;
    const head = `[services] ${what} ${JSON.stringify(on).slice(1, -1)} by ${caller.device ?? "user"}`;
    try {
      const out = await run();
      log(`${head}: ok`);
      return out;
    } catch (e) {
      const a = answerOf(req, e);
      log(`${head}: ${a.status} ${a.error}`);
      return reply.code(a.status).send({ error: a.error });
    }
  };
  const idOf = (req: FastifyRequest): string => (req.params as { id: string }).id;
  const nameOf = (req: FastifyRequest): string => (req.params as { name: string }).name;

  app.post("/api/svc/proposals/:id/start", (req, reply) => press(req, reply, "start", idOf(req), async () => {
    const body = Start.safeParse(req.body);
    if (!body.success) throw new SvcError(400, SVC_ERR.start);
    return manager.start(idOf(req), body.data.sha256);
  }));

  app.post("/api/svc/proposals/:id/not-now", (req, reply) => press(req, reply, "not-now", idOf(req), async () => {
    await manager.notNow(idOf(req));
    return { ok: true };
  }));

  app.post("/api/svc/services/:name/stop", (req, reply) => press(req, reply, "stop", nameOf(req), () => manager.stop(nameOf(req))));

  app.post("/api/svc/services/:name/restart", (req, reply) => press(req, reply, "restart", nameOf(req), () => manager.restart(nameOf(req))));

  app.post("/api/svc/services/:name/start-again", (req, reply) => press(req, reply, "start-again", nameOf(req), () => manager.startAgain(nameOf(req))));

  app.post("/api/svc/services/:name/remove", (req, reply) => press(req, reply, "remove", nameOf(req), () => manager.remove(nameOf(req))));
}
