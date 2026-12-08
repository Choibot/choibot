// server/chief/backlog/api.ts — the Backlog's ideas (ideas.ts) and Give to a lead: an idea, or the
// ticket on hold of an agent that is gone, becomes one item of a lead's work list. Every route is the
// user's alone, the GET too: the Coordinator may GET any route past the wall (access.ts), so each
// route checks the caller itself. The writes have a cap (in memory).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { makeRate } from "../../secrets/rate.js";
import { onChain } from "../files.js";
import { gateRoute, pairRequired } from "../gate.js";
import type { QueueActions } from "../queue/actions.js";
import { goneHeld } from "../queue/backlog.js";
import { ITEM_ID_RE, type QueueStore } from "../queue/store.js";
import { USER_ONLY, liveArea, type WorkApiDeps } from "../work/api.js";
import { addItem } from "../work/ops.js";
import { lines } from "../work/text.js";
import type { WorkItem } from "../work/types.js";
import { IDEA_ERR, IDEA_ID_RE, type IdeaStore } from "./ideas.js";

export type BacklogApiDeps = Pick<WorkApiDeps, "gate" | "store" | "agents" | "areas" | "notify"> & {
  ideas: Pick<IdeaStore, "list" | "add" | "set" | "remove" | "removeIf">;
  queue: Pick<QueueStore, "get">;
  actions: Pick<QueueActions, "forget">;
  now?: () => number; log?: (s: string) => void;
};

export const IDEA_WRITES_PER_MINUTE = 30;
export const BACKLOG_ERR = {
  userOnly: USER_ONLY,
  noLead: "no lead with this name",
  tooMany: `at most ${IDEA_WRITES_PER_MINUTE} changes a minute: try again soon`,
  badBody: "the body is not valid",
} as const;

const textBody = z.object({ text: z.string().max(2000) }).strict();
const areaBody = z.object({ area: z.string().max(200) }).strict();

type Give = { item: WorkItem } | { code: 400 | 404; error: string };

export function registerBacklogApi(app: FastifyInstance, d: BacklogApiDeps): void {
  const { gate, ideas } = d;
  const now = (): number => (d.now ?? Date.now)();
  const log = d.log ?? ((s: string): void => console.warn(s));
  const writes = makeRate(IDEA_WRITES_PER_MINUTE, 60_000, now);
  const notify = (area: string, line: string): void => {
    try { d.notify(area, line); } catch (err) { log(`[backlog] no line to ${area}: ${(err as Error).message}`); }
  };
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      try { return await fn(req, reply); } catch (err) {
        log(`[backlog] ${req.method} ${req.url.split("?")[0]}: ${(err as Error).message}`);
        return reply.code(500).send({ error: "the backlog could not be read or written" });
      }
    };

  // The user, or false after the answer: an agent's request gets 403 (its own words), any other
  // caller pair-required (work/api.ts userArea).
  async function user(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!gateRoute(gate, reply)) return false;
    const caller = await gate.caller(req);
    if (caller.level === "user") return true;
    if (caller.agentHeaders) reply.code(403).send({ error: USER_ONLY });
    else pairRequired(gate, reply);
    return false;
  }
  // A write of the user: counts against the cap. The refused requests of others never count.
  async function writer(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!(await user(req, reply))) return false;
    if (writes.hit("user")) return true;
    reply.code(429).send({ error: BACKLOG_ERR.tooMany });
    return false;
  }
  const ideaId = (req: FastifyRequest): string | null => {
    const id = (req.params as { id?: string }).id ?? "";
    return IDEA_ID_RE.test(id) ? id : null;
  };
  const answer = (reply: FastifyReply, r: { idea: unknown } | { error: string }): unknown =>
    "error" in r ? reply.code(r.error === IDEA_ERR.none ? 404 : 400).send({ error: r.error }) : r;

  // One new item of the user in that lead's list, then the lead's [work] line.
  async function give(area: string, title: string): Promise<Give> {
    if (!(await liveArea(area, d))) return { code: 404, error: BACKLOG_ERR.noLead };
    const t = now();
    let item: WorkItem | undefined;
    const out = await d.store.update(area, (f) => {
      const r = addItem(f, { title, origin: "user", decidedAt: t, now: t });
      if ("error" in r) return r;
      item = r.item;
      return r.file;
    });
    if ("error" in out) return { code: 400, error: out.error };
    notify(area, lines.userAdded(item!.id, item!.title));
    return { item: item! };
  }
  // One give at a time: two taps on one idea make one item.
  const oneGive = <T>(fn: () => Promise<T>): Promise<T> => onChain("backlog:give", fn);
  // A step after the item is written: the item is the result, so a throw here is logged and the
  // answer stays 200 (a 500 would make the user give it again: a second item).
  const after = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try { await fn(); } catch (err) { log(`[backlog] ${what}: the item is written, ${(err as Error).message}`); }
  };

  app.get("/api/backlog/ideas", guard(async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    return { ideas: await ideas.list() };
  }));

  app.post("/api/backlog/ideas", guard(async (req, reply) => {
    if (!(await writer(req, reply))) return reply;
    const b = textBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BACKLOG_ERR.badBody });
    const r = await ideas.add(b.data.text);
    return answer(reply, "error" in r ? r : { idea: r });
  }));

  app.post("/api/backlog/ideas/:id", guard(async (req, reply) => {
    if (!(await writer(req, reply))) return reply;
    const id = ideaId(req);
    if (!id) return reply.code(404).send({ error: IDEA_ERR.none });
    const b = textBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BACKLOG_ERR.badBody });
    const r = await ideas.set(id, b.data.text);
    return answer(reply, "error" in r ? r : { idea: r });
  }));

  app.delete("/api/backlog/ideas/:id", guard(async (req, reply) => {
    if (!(await writer(req, reply))) return reply;
    const id = ideaId(req);
    if (!id || !(await ideas.remove(id))) return reply.code(404).send({ error: IDEA_ERR.none });
    return { ok: true };
  }));

  // The idea goes only after its item is written: a refused or failed give keeps it. It goes only
  // when it is still the text that was given: an edit or a delete in between keeps the user's.
  app.post("/api/backlog/ideas/:id/give", guard(async (req, reply) => {
    if (!(await writer(req, reply))) return reply;
    const id = ideaId(req);
    if (!id) return reply.code(404).send({ error: IDEA_ERR.none });
    const b = areaBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BACKLOG_ERR.badBody });
    const r = await oneGive(async (): Promise<Give> => {
      const idea = (await ideas.list()).find((i) => i.id === id);
      if (!idea) return { code: 404, error: IDEA_ERR.none };
      const g = await give(b.data.area, idea.text);
      if ("item" in g) {
        await after(id, async () => {
          if (!(await ideas.removeIf(idea))) log(`[backlog] ${id}: the item is written; the idea changed or went meanwhile, so it stays`);
        });
      }
      return g;
    });
    return "item" in r ? { item: r.item } : reply.code(r.code).send({ error: r.error });
  }));

  // The ticket on hold of an agent that is gone: its title becomes the item, then its Backlog mark
  // goes (forget). A ticket of any other state is not for this route.
  app.post("/api/backlog/tickets/:id/give", guard(async (req, reply) => {
    if (!(await writer(req, reply))) return reply;
    const id = (req.params as { id?: string }).id ?? "";
    const b = areaBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BACKLOG_ERR.badBody });
    const r = await oneGive(async (): Promise<Give | { code: 409; error: string }> => {
      const ticket = ITEM_ID_RE.test(id) ? await d.queue.get(id) : null;
      if (!ticket) return { code: 404, error: "no ticket with this id" };
      if (!goneHeld(ticket)) return { code: 409, error: "not-gone-held" };
      const g = await give(b.data.area, ticket.title);
      if ("item" in g) {
        await after(id, async () => {
          const f = await d.actions.forget(id);
          if (f.code !== 200) log(`[backlog] ${id}: the item is written, the mark stays (${f.code} ${String(f.body.error)})`);
        });
      }
      return g;
    });
    return "item" in r ? { item: r.item } : reply.code(r.code).send({ error: r.error });
  }));
}
