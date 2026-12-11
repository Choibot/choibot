// server/chief/work/api.ts — the work list routes: a lead's own (LEAD level), the page's reads
// (user, master) and writes (USER only), and the hook's read of the lead's own list (its own token).
// The goals of the user: the user makes, renames and removes them; a lead reads them and labels its
// own items. The added kinds (kinds.ts): the user adds and removes them, a lead adds them; a worker
// does not. Every text that reaches a lead from here is contextText, a [work] line or a refusal:
// only words of the lead and of the user (a goal name is the user's), ids, counts and dates. An
// added kind's name reaches a lead only as the data of `work kinds`, never in its text.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AgentRecord, SessionStore } from "../../agents/store.js";
import { isAgentId } from "../../ids.js";
import { AGENT_TOKEN_HEADER } from "../auth.js";
import { gateRoute, gateUser, pairRequired, type ChiefGate } from "../gate.js";
import { AREA_RE, leadId } from "../leads/areas.js";
import type { QueueStore } from "../queue/store.js";
import { ITEM_ID_RE } from "../queue/store.js";
import { GOAL_ERR, goalRefusal, type GoalStore } from "./goals.js";
import { KIND_ERRS, kindRefusal, resolveKind, type KindStore } from "./kinds.js";
import {
  REF_ERR, addItem, backItem, clearGoal, clearKind, dismissTicket, doneItem, dropItem, linkRef, moveToTop, orderIds, setItem,
  type Res,
} from "./ops.js";
import type { WorkStore } from "./store.js";
import { contextText, lines, type LabelChange } from "./text.js";
import { WORK_KINDS, type AllWork, type Facts, type Goal, type KindRef, type OwnKind, type WorkFile, type WorkItem, type WorkView } from "./types.js";
import { deriveView, ownTickets } from "./view.js";

export type WorkApiDeps = {
  gate: ChiefGate; store: WorkStore; agents: Pick<SessionStore, "load" | "list">;
  queue: Pick<QueueStore, "list" | "get">; areas: () => Promise<string[]>; // live lead areas (no removed one)
  notify: (area: string, line: string) => void; // one line to that lead (dropped if it does not run)
  goals: Pick<GoalStore, "list" | "add" | "rename" | "remove">; // the goals of the user (goals.ts)
  kinds: Pick<KindStore, "list" | "add" | "remove">; // the added kinds of the console (kinds.ts)
  cli: string; now?: () => number; log?: (s: string) => void;
};

// goals, kinds: with none (the watch), the facts carry no goal ids and no own kind ids, and no row
// shows a goal or an added kind.
export async function factsFor(
  area: string, d: Pick<WorkApiDeps, "agents" | "queue" | "now"> & { goals?: Pick<GoalStore, "list">; kinds?: Pick<KindStore, "list"> },
): Promise<Facts> {
  const [tickets, agents, goals, kinds] = await Promise.all([d.queue.list(), d.agents.list(), d.goals?.list(), d.kinds?.list()]);
  return {
    leadId: leadId(area), now: (d.now ?? Date.now)(), tickets, agents,
    ...(goals ? { goals: goals.map((g) => g.id) } : {}), ...(kinds ? { kinds: kinds.map((k) => k.id) } : {}),
  };
}

// A lead area in use: in the live list (areas.ts read() hides a removed lead) and with no removedAt on
// its lead's record (chief/leads/remove.ts sets it first). The list of a removed lead is not read or
// written, and its lead gets no [work] line.
export async function liveArea(area: string, d: Pick<WorkApiDeps, "agents" | "areas">): Promise<boolean> {
  if (!AREA_RE.test(area) || !(await d.areas()).includes(area)) return false;
  return (await d.agents.load(leadId(area)))?.removedAt === undefined;
}

export const LEAD_GONE = "this lead is removed";

const str = z.string().max(2000);
const addBody = z.object({
  title: str, note: str.optional(), from: str.optional(), after: str.optional(), kind: str.optional(), goal: str.optional(),
}).strict();
const setBody = z.object({
  title: str.optional(), note: str.nullable().optional(), after: str.nullable().optional(), open: z.literal(true).optional(),
  kind: str.nullable().optional(), goal: str.nullable().optional(),
}).strict();
const refBody = z.object({ ref: str }).strict();
const doneBody = z.object({ line: str.optional() }).strict();
const lineBody = z.object({ line: str }).strict();
const titleBody = z.object({ title: str }).strict();
const userAddBody = z.object({ title: str, note: str.optional(), kind: str.optional(), goal: str.optional() }).strict();
const userSetBody = z.object({ title: str.optional(), kind: str.nullable().optional(), goal: str.nullable().optional() }).strict()
  .refine((b) => b.title !== undefined || b.kind !== undefined || b.goal !== undefined);
const nameBody = z.object({ name: str }).strict();
const orderBody = z.object({ ids: z.array(str).max(1000) }).strict();

const BAD_BODY = "the body is not valid";
export const USER_ONLY = "the user's page only";

export function registerWorkApi(app: FastifyInstance, d: WorkApiDeps): void {
  const { gate, store } = d;
  const now = (): number => (d.now ?? Date.now)();
  const log = d.log ?? ((s: string): void => console.warn(s));
  const notify = (area: string, line: string): void => {
    try { d.notify(area, line); } catch (err) { log(`[work] no line to ${area}: ${(err as Error).message}`); }
  };
  const view = async (area: string, file?: WorkFile, o?: { nest?: boolean; goals?: Goal[]; kinds?: OwnKind[] }): Promise<WorkView> => {
    const goals = o?.goals, kinds = o?.kinds;
    const facts = await factsFor(area, { ...d, ...(goals ? { goals: { list: async () => goals } } : {}), ...(kinds ? { kinds: { list: async () => kinds } } : {}) });
    return deriveView(area, file ?? (await store.read(area)), facts, o?.nest !== undefined ? { nest: o.nest } : undefined);
  };
  // The text of a lead's session: its list and the goals of the user (one read of the goals).
  const leadText = async (area: string): Promise<string> => {
    const goals = await d.goals.list();
    return contextText(await view(area, undefined, { goals }), { cli: d.cli, goals });
  };
  const fail = (reply: FastifyReply, e: { error: string }, code = 400): FastifyReply => reply.code(code).send({ error: e.error });
  const guard = (fn: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (req: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
      try { return await fn(req, reply); } catch (err) {
        log(`[work] ${req.method} ${req.url.split("?")[0]}: ${(err as Error).message}`);
        return reply.code(500).send({ error: "the work list could not be read or written" });
      }
    };

  // A lead's own record, as /api/leads/report checks it; null after the 403 (or 503).
  async function leadArea(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    if (!gateRoute(gate, reply)) return null;
    const caller = await gate.caller(req);
    const rec = caller.level === "lead" && caller.agentId ? await d.agents.load(caller.agentId) : null;
    if (!rec || rec.kind !== "lead" || !rec.area || !AREA_RE.test(rec.area)) { reply.code(403).send({ error: "leads only" }); return null; }
    if (rec.removedAt !== undefined || !(await liveArea(rec.area, d))) { reply.code(403).send({ error: LEAD_GONE }); return null; }
    return rec.area;
  }

  // USER routes: the user, or an agent's request gets 403 (its own words, or pair-required).
  async function userOnly(req: FastifyRequest, reply: FastifyReply): Promise<boolean> {
    if (!gateRoute(gate, reply)) return false;
    const caller = await gate.caller(req);
    if (caller.level === "user") return true;
    if (caller.agentHeaders) reply.code(403).send({ error: USER_ONLY });
    else pairRequired(gate, reply);
    return false;
  }
  async function userArea(req: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    if (!(await userOnly(req, reply))) return null;
    const area = await knownArea(req);
    if (!area) { reply.code(404).send({ error: "no lead with this name" }); return null; }
    return area;
  }
  async function knownArea(req: FastifyRequest): Promise<string | null> {
    const area = (req.params as { area?: string }).area ?? "";
    return (await liveArea(area, d)) ? area : null;
  }

  // Runs one change of the file; the item and the file come back, or the 400.
  async function change(area: string, reply: FastifyReply, fn: (f: WorkFile) => Res): Promise<{ item?: WorkFile["items"][number]; file: WorkFile } | null> {
    let item: WorkFile["items"][number] | undefined;
    const out = await store.update(area, (f) => {
      const r = fn(f);
      if ("error" in r) return r;
      item = r.item;
      return r.file;
    });
    if ("error" in out) { fail(reply, out); return null; }
    return { ...(item ? { item } : {}), file: out };
  }

  // The labels of a body, before the change: a kind (a built-in one, or an added one by its id or
  // its name: the id is stored), and a goal of the user (null clears). The 400 of a kind names the
  // built-in kinds; the 400 of a goal names the goals there are, or says that only the user makes one.
  async function labelsOf(b: { kind?: string | null; goal?: string | null }): Promise<{ error: string } | { kind?: KindRef | null; goal?: Goal | null }> {
    const out: { kind?: KindRef | null; goal?: Goal | null } = {};
    if (b.kind === null) out.kind = null;
    else if (b.kind !== undefined) {
      const kind = resolveKind(b.kind, await d.kinds.list());
      if (!kind) return { error: kindRefusal(d.cli) };
      out.kind = kind;
    }
    if (b.goal === undefined || b.goal === null) return b.goal === null ? { ...out, goal: null } : out;
    const goals = await d.goals.list();
    const goal = goals.find((g) => g.id === b.goal);
    return goal ? { ...out, goal } : { error: goalRefusal(goals) };
  }
  // The kind of a body as the change stores it.
  const kindPart = (l: { kind?: KindRef | null }): { kind?: KindRef | null } => (l.kind !== undefined ? { kind: l.kind } : {});

  // A body whose only fault is the form of its kind or of its goal (a number, a list) gets the
  // line that names the list, as a kind or a goal that is not in the list does.
  async function bodyError(err: z.ZodError): Promise<string> {
    const keys = new Set(err.issues.map((i) => i.path[0]));
    if (keys.size === 1 && keys.has("kind")) return kindRefusal(d.cli);
    if (keys.size === 1 && keys.has("goal")) return goalRefusal(await d.goals.list());
    return BAD_BODY;
  }

  // ------------------------------------------------------------------ the lead's own routes

  app.get("/api/lead-work", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    return { text: await leadText(area) };
  }));

  // `work goals`: the goals of the user, for the labels of the lead's own items.
  app.get("/api/lead-work/goals", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    return { goals: await d.goals.list() };
  }));

  // `work kinds`: the built-in kinds and the added kinds, for the labels of the lead's own items.
  app.get("/api/lead-work/kinds", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    return { builtIn: WORK_KINDS, kinds: await d.kinds.list() };
  }));

  // `work kinds add`: a lead adds a kind when no kind fits. A worker is no lead: 403.
  app.post("/api/lead-work/kinds", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = nameBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: KIND_ERRS.name });
    const kind = await d.kinds.add(b.data.name);
    if ("error" in kind) return fail(reply, kind);
    return { kind };
  }));

  app.post("/api/lead-work/items", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = addBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: await bodyError(b.error) });
    const labels = await labelsOf(b.data);
    if ("error" in labels) return reply.code(400).send({ error: labels.error });
    const facts = await factsFor(area, d);
    let decidedAt: number | undefined;
    if (b.data.from !== undefined) {
      const t = ownTickets(facts).find((x) => x.id === b.data.from && x.status === "answered" && x.answer);
      if (!t) return reply.code(400).send({ error: `no answered ticket ${b.data.from} of yours` });
      decidedAt = t.answer!.at;
    }
    const r = await change(area, reply, (f) => addItem(f, {
      title: b.data.title, ...(b.data.note !== undefined ? { note: b.data.note } : {}),
      origin: b.data.from ? "ticket" : "lead", ...(b.data.from ? { from: b.data.from } : {}),
      ...(decidedAt !== undefined ? { decidedAt } : {}), ...(b.data.after !== undefined ? { after: b.data.after } : {}),
      ...(labels.kind ? { kind: labels.kind } : {}), ...(b.data.goal !== undefined ? { goal: b.data.goal } : {}), now: now(),
    }));
    if (!r) return reply;
    return { item: r.item };
  }));

  app.post("/api/lead-work/items/:id", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = setBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: await bodyError(b.error) });
    const labels = await labelsOf(b.data);
    if ("error" in labels) return reply.code(400).send({ error: labels.error });
    const id = (req.params as { id: string }).id;
    const r = await change(area, reply, (f) => setItem(f, id, { ...b.data, ...kindPart(labels), by: "lead", now: now() }));
    if (!r) return reply;
    return { item: r.item };
  }));

  app.post("/api/lead-work/items/:id/link", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = refBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: REF_ERR });
    const id = (req.params as { id: string }).id;
    const ref = b.data.ref;
    const isTicket = ITEM_ID_RE.test(ref);
    if (isTicket) {
      if (!ownTickets(await factsFor(area, d)).some((t) => t.id === ref)) return reply.code(400).send({ error: `no ticket ${ref} of yours` });
    } else if (isAgentId(ref)) {
      const w: AgentRecord | null = await d.agents.load(ref);
      if (!w || w.spawnedBy !== leadId(area)) return reply.code(400).send({ error: `no worker ${ref} of yours` });
    }
    const r = await change(area, reply, (f) => {
      const res = linkRef(f, id, ref, now());
      if ("error" in res || !isTicket) return res;
      return { ...res, file: { ...res.file, sorted: { ...res.file.sorted, [ref]: { item: id } } } };
    });
    if (!r) return reply;
    return { item: r.item };
  }));

  app.post("/api/lead-work/items/:id/done", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = doneBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BAD_BODY });
    const id = (req.params as { id: string }).id;
    const r = await change(area, reply, (f) => doneItem(f, id, { ...(b.data.line !== undefined ? { line: b.data.line } : {}), by: "lead", now: now() }));
    if (!r) return reply;
    return { item: r.item };
  }));

  app.post("/api/lead-work/items/:id/drop", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = lineBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "a drop needs a line" });
    const id = (req.params as { id: string }).id;
    const r = await change(area, reply, (f) => dropItem(f, id, { line: b.data.line, by: "lead", now: now() }));
    if (!r) return reply;
    return { item: r.item };
  }));

  app.post("/api/lead-work/dismiss/:ticket", guard(async (req, reply) => {
    const area = await leadArea(req, reply);
    if (!area) return reply;
    const b = lineBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "a dismiss needs a line" });
    const ticket = (req.params as { ticket: string }).ticket;
    const t = ownTickets(await factsFor(area, d)).find((x) => x.id === ticket && x.status === "answered");
    if (!t) return reply.code(400).send({ error: `no answered ticket ${ticket} of yours` });
    const r = await change(area, reply, (f) => dismissTicket(f, ticket, b.data.line, now()));
    if (!r) return reply;
    return { ok: true };
  }));

  // ------------------------------------------------------------------ the page's reads

  async function reader(req: FastifyRequest, reply: FastifyReply): Promise<"user" | "master" | null> {
    if (!gateRoute(gate, reply)) return null;
    const caller = await gate.caller(req);
    if (caller.level === "user" || caller.level === "master") return caller.level;
    if (caller.agentHeaders) reply.code(403).send({ error: USER_ONLY });
    else pairRequired(gate, reply);
    return null;
  }

  // The nest goes only to the user's page, which asks for it (src/lib/work.ts fetchWork: nest=1).
  // The master and the user's own shell (`work list --json`) get no nest key.
  const wantsNest = (req: FastifyRequest, level: "user" | "master"): boolean =>
    level === "user" && (req.query as { nest?: unknown } | undefined)?.nest === "1";

  // These views carry ticket titles and worker labels. They go only to the user's page and the
  // master, never to a lead's session.
  app.get("/api/work", guard(async (req, reply) => {
    const level = await reader(req, reply);
    if (!level) return reply;
    const nest = wantsNest(req, level);
    const out: WorkView[] = [];
    // One bad file costs only its own area: it is logged and left out. A removed lead and an area
    // with no file are left out too; this read writes no file. The goals are read once.
    // "leads" names each live area, also one with no file: the page can give it its first task.
    const [goals, kinds] = await Promise.all([d.goals.list(), d.kinds.list()]);
    const leads: string[] = [];
    for (const area of await d.areas()) {
      try {
        if (!(await liveArea(area, d))) continue;
        leads.push(area);
        const f = await store.peek(area);
        if (f) out.push(await view(area, f, { nest, goals, kinds }));
      } catch (err) { log(`[work] the list of ${area} could not be read: ${(err as Error).message}`); }
    }
    return { areas: out, goals, kinds, leads } satisfies AllWork;
  }));

  app.get("/api/work/:area", guard(async (req, reply) => {
    const level = await reader(req, reply);
    if (!level) return reply;
    const area = await knownArea(req);
    if (!area) return reply.code(404).send({ error: "no lead with this name" });
    const kinds = await d.kinds.list();
    return { ...(await view(area, undefined, { nest: wantsNest(req, level), kinds })), kinds } satisfies WorkView;
  }));

  // ------------------------------------------------------------------ the page's writes (USER only)

  app.post("/api/work/:area/items", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const b = userAddBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: await bodyError(b.error) });
    const labels = await labelsOf(b.data);
    if ("error" in labels) return reply.code(400).send({ error: labels.error });
    const t = now();
    const r = await change(area, reply, (f) => addItem(f, {
      title: b.data.title, ...(b.data.note !== undefined ? { note: b.data.note } : {}), origin: "user", decidedAt: t,
      ...(labels.kind ? { kind: labels.kind } : {}), ...(b.data.goal !== undefined ? { goal: b.data.goal } : {}), now: t,
    }));
    if (!r) return reply;
    notify(area, lines.userAdded(r.item!.id, r.item!.title));
    return { item: r.item };
  }));

  // The title (userChanged) and the labels (userLabels: only the labels that changed) of an item.
  app.post("/api/work/:area/items/:id", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const b = userSetBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: await bodyError(b.error) });
    const labels = await labelsOf(b.data);
    if ("error" in labels) return reply.code(400).send({ error: labels.error });
    const id = (req.params as { id: string }).id;
    let before: WorkItem | undefined;
    const r = await change(area, reply, (f) => {
      before = f.items.find((x) => x.id === id);
      return setItem(f, id, { ...b.data, ...kindPart(labels), by: "user", now: now() });
    });
    if (!r) return reply;
    const item = r.item!;
    if (b.data.title !== undefined) notify(area, lines.userChanged(item.id, item.title));
    const c: LabelChange = {};
    if (b.data.kind !== undefined && before?.kind !== item.kind) c.kind = item.kind ?? null;
    if (labels.goal !== undefined && before?.goal !== item.goal) c.goal = labels.goal;
    if (c.kind !== undefined || c.goal !== undefined) notify(area, lines.userLabels(item.id, c));
    return { item };
  }));

  app.post("/api/work/:area/items/:id/top", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const id = (req.params as { id: string }).id;
    const r = await change(area, reply, (f) => moveToTop(f, id));
    if (!r) return reply;
    notify(area, lines.userTop(id));
    return { ok: true };
  }));

  app.post("/api/work/:area/order", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const b = orderBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "ids must be a list of item ids" });
    const r = await change(area, reply, (f) => orderIds(f, b.data.ids));
    if (!r) return reply;
    notify(area, lines.userOrder(d.cli));
    return { ok: true };
  }));

  app.post("/api/work/:area/items/:id/drop", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const id = (req.params as { id: string }).id;
    // The workers still open at the drop, as the page shows them (view.ts openWorkers). They are
    // counted from the same file read that the drop changes.
    const facts = await factsFor(area, d);
    let open = 0;
    const r = await change(area, reply, (f) => {
      const cur = f.items.find((x) => x.id === id);
      if (cur && (cur.done || cur.dropped)) return { error: `${id} is not open` };
      const before = deriveView(area, f, facts);
      open = [...before.waits, ...before.work, ...before.next].find((x) => x.id === id)?.openWorkers ?? 0;
      return dropItem(f, id, { by: "user", now: now() });
    });
    if (!r) return reply;
    notify(area, lines.userDropped(id, open));
    return { item: r.item };
  }));

  app.post("/api/work/:area/items/:id/back", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const id = (req.params as { id: string }).id;
    const r = await change(area, reply, (f) => backItem(f, id, now()));
    if (!r) return reply;
    notify(area, lines.userBack(id));
    return { item: r.item };
  }));

  app.post("/api/work/:area/sorted/:ticket/item", guard(async (req, reply) => {
    const area = await userArea(req, reply);
    if (!area) return reply;
    const b = titleBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: BAD_BODY });
    const ticket = (req.params as { ticket: string }).ticket;
    if (!ownTickets(await factsFor(area, d)).some((t) => t.id === ticket)) return reply.code(400).send({ error: `no ticket ${ticket} in this list` });
    const t = now();
    // addItem with `from` sets the sorted entry to the new item: the dismissal is gone.
    const r = await change(area, reply, (f) => addItem(f, { title: b.data.title, origin: "user", from: ticket, decidedAt: t, now: t }));
    if (!r) return reply;
    notify(area, lines.userMadeItem(r.item!.id, ticket));
    return { item: r.item };
  }));

  // ------------------------------------------------------------------ the goals of the user (USER only)

  app.post("/api/work-goals", guard(async (req, reply) => {
    if (!(await userOnly(req, reply))) return reply;
    const b = nameBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: GOAL_ERR.name });
    const goal = await d.goals.add(b.data.name);
    if ("error" in goal) return fail(reply, goal);
    return { goal };
  }));

  app.post("/api/work-goals/:id", guard(async (req, reply) => {
    if (!(await userOnly(req, reply))) return reply;
    const b = nameBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: GOAL_ERR.name });
    const goal = await d.goals.rename((req.params as { id: string }).id, b.data.name);
    if ("error" in goal) return fail(reply, goal, goal.error === GOAL_ERR.none ? 404 : 400);
    return { goal };
  }));

  // First the goal leaves every live lead's file: its items and its count of old done items (one
  // bad file costs only itself and is logged), then the goal goes. A file with nothing of the goal
  // is not written.
  app.post("/api/work-goals/:id/remove", guard(async (req, reply) => {
    if (!(await userOnly(req, reply))) return reply;
    const id = (req.params as { id: string }).id;
    if (!(await d.goals.list()).some((g) => g.id === id)) return reply.code(404).send({ error: GOAL_ERR.none });
    for (const area of await d.areas()) {
      try {
        if (!(await liveArea(area, d))) continue;
        await store.update(area, (f) => clearGoal(f, id) ?? { error: "nothing of this goal" }, { existing: true });
      } catch (err) { log(`[work] the goal ${id} could not leave the list of ${area}: ${(err as Error).message}`); }
    }
    if (!(await d.goals.remove(id))) return reply.code(404).send({ error: GOAL_ERR.none });
    return { ok: true };
  }));

  // ------------------------------------------------------------------ the added kinds (USER: add, remove)

  app.post("/api/work-kinds", guard(async (req, reply) => {
    if (!(await userOnly(req, reply))) return reply;
    const b = nameBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: KIND_ERRS.name });
    const kind = await d.kinds.add(b.data.name);
    if ("error" in kind) return fail(reply, kind);
    return { kind };
  }));

  // First the kind leaves every live lead's file (its items then have no kind; one bad file costs
  // only itself and is logged), then the kind goes. A file with no item of the kind is not written.
  app.post("/api/work-kinds/:id/remove", guard(async (req, reply) => {
    if (!(await userOnly(req, reply))) return reply;
    const id = (req.params as { id: string }).id;
    if (!(await d.kinds.list()).some((k) => k.id === id)) return reply.code(404).send({ error: KIND_ERRS.none });
    for (const area of await d.areas()) {
      try {
        if (!(await liveArea(area, d))) continue;
        await store.update(area, (f) => clearKind(f, id) ?? { error: "nothing of this kind" }, { existing: true });
      } catch (err) { log(`[work] the kind ${id} could not leave the list of ${area}: ${(err as Error).message}`); }
    }
    if (!(await d.kinds.remove(id))) return reply.code(404).send({ error: KIND_ERRS.none });
    return { ok: true };
  }));

  // ------------------------------------------------------------------ the hook's read

  // Loopback, with the lead's own hook token (access.ts OWN_TOKEN_ROUTES): the list of THAT
  // record's area as plain text. The body (the hook's JSON) is not read. The token comes only in
  // the header (agents/hooks.ts workCommand): a token in the query is not read, so the command
  // text that Claude Code keeps in the transcript holds none.
  app.post("/api/agents/:id/work-context", guard(async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const token = req.headers[AGENT_TOKEN_HEADER];
    const rec = isAgentId(id) ? await d.agents.load(id) : null;
    // An unknown id and a bad token get the same answer, so a caller cannot tell which ids exist.
    if (!rec) return reply.code(403).send({ error: "not allowed" });
    const want = Buffer.from(rec.hookToken ?? "");
    const got = Buffer.from(typeof token === "string" ? token : "");
    const ok = want.length > 0 && got.length === want.length && timingSafeEqual(got, want);
    if (!ok || rec.kind !== "lead" || !rec.area || !AREA_RE.test(rec.area)) return reply.code(403).send({ error: "not allowed" });
    // A removed lead (its record or its area mark): the same 403, and the hook prints nothing.
    if (rec.removedAt !== undefined || !(await liveArea(rec.area, d))) return reply.code(403).send({ error: "not allowed" });
    return reply.type("text/plain; charset=utf-8").send(await leadText(rec.area));
  }));
}
