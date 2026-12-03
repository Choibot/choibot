// server/chief/messages/api.ts — the /api/messages routes (spec piece 2). Registered only with a
// chief core (flag off: 404, as every chief route); each route answers 503 while misconfigured.
//   POST /api/messages {to, text}   an agent or the user writes to an agent: 200 {id, state:
//                                   "stored", note} or 202 {id, state: "waiting", reason, note}
//   GET  /api/messages/peers        the agents the caller may write to
//   GET  /api/messages?with=&limit= the caller's messages, new first (the user: all)
// Who may write to whom is one rule for both modes (access.ts messageMay); in strong protection
// the access hook lists these routes for the worker, the lead and the master, and the Coordinator
// has POST /api/messages in its writes. The sender is the caller's credential: "user" only for
// the user level (a paired device and no agent header), never a field of the body.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isPersistentKind, type AgentRecord, type SessionStore } from "../../agents/store.js";
import { COORDINATOR_ID } from "../../coordinator/paths.js";
import { isAgentId } from "../../ids.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { messageMay, msgPartyOf, type MsgParty } from "../access.js";
import type { Caller } from "../auth.js";
import { onChain } from "../files.js";
import { gateRoute, type ChiefGate } from "../gate.js";
import { AREA_RE, leadId } from "../leads/areas.js";
import { receiverNow, type MessageDeliverer } from "./deliver.js";
import { cleanText, indentText, MAX_BODY, oneLineTitle } from "./lines.js";
import type { Message, MessageStore } from "./store.js";
import { bgWorks } from "../../../src/lib/bgWork.js";

export type MessagesApiDeps = {
  gate: ChiefGate;
  store: MessageStore;
  agents: Pick<SessionStore, "load" | "list">;
  deliverer: Pick<MessageDeliverer, "kick">;
  // The inbox of the fleet master, a lead or the Coordinator (undefined while it has none): as the
  // deliverer, such a receiver is live only with an inbox and a live session.
  inboxFor: (id: string) => unknown;
  // A tracked PTY or a surviving session.
  isLive: (id: string) => Promise<boolean>;
  // The area is in areas.json (a lead of a removed area cannot receive).
  areaKnown: (area: string) => Promise<boolean>;
  now?: () => number;
  log?: (s: string) => void;
};

// The limits (spec, lead point 2 and lead order I-1): 30 messages in a minute for each sender;
// for an agent sender (not the user) also 500 messages and 2 000 000 UTF-8 bytes of text in
// 24 h, and at most 50 open messages (not delivered yet) for one receiver. They are counted from
// the log, so a restart does not reset them.
export const PER_MINUTE = 30;
export const DAY_MESSAGES = 500;
export const DAY_BYTES = 2_000_000;
export const OPEN_PER_RECEIVER = 50;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 3_600_000;
const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 200;

export const MSG_ERR = {
  callers: "agents and the user only",
  shape: "give --to and a text",
  empty: "the text is empty",
  tooLong: "the text is too long: 30 000 characters at most",
  lead: "\"lead\" names your own lead; a lead or the master names another lead as lead:<area>",
  tooMany: "too many messages: 30 in a minute at most. Wait, then send again.",
  tooMuch: "too much text today: 2 MB in 24 hours at most.",
  tooManyToday: "too many messages today: 500 in 24 hours at most.",
  receiverFull: "the receiver has 50 messages that are not delivered yet. Wait, then send again.",
  badLimit: "limit must be a whole number from 1 to 200",
  badWith: "with must be an agent id or user",
  internal: "internal error",
} as const;

const noAgent = (to: string): string => `no agent "${to}"`;
const closed = (title: string): string => `${title} is closed. Nothing was stored.`;

// The title of an agent in a note or the peers list: its label through the one-line filter, else
// its id.
const titleOf = (rec: AgentRecord): string => oneLineTitle(rec.label ?? "") || rec.id;

const LEAD_NAME = "lead:";

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type Answer = { code: number; body: Record<string, unknown> };
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const fail = (code: number, error: string): Answer => ({ code, body: { error } });

// The receiver that `to` names, from the caller's view: the user, an agent id, or an error. The one
// place that reads `to`. `self`: the caller's own record (null for the user). `name`: `to` as
// the caller wrote it, for the 404.
type Target = { user: true } | { id: string; name: string } | Answer;
async function resolveTo(to: string, self: AgentRecord | null, agents: Pick<SessionStore, "load">): Promise<Target> {
  if (to === "user") return { user: true };
  if (to === "master") return { id: FLEET_MASTER_ID, name: to };
  if (to === "coordinator") return { id: COORDINATOR_ID, name: to };
  if (to === "lead") {
    // The caller's own lead: its starter, when that record is a lead.
    const starter = self?.spawnedBy !== undefined && isAgentId(self.spawnedBy) ? await agents.load(self.spawnedBy) : null;
    return starter?.kind === "lead" ? { id: starter.id, name: to } : fail(400, MSG_ERR.lead);
  }
  if (to.startsWith(LEAD_NAME)) {
    const area = to.slice(LEAD_NAME.length);
    return AREA_RE.test(area) ? { id: leadId(area), name: to } : fail(404, noAgent(to));
  }
  return isAgentId(to) ? { id: to, name: to } : fail(404, noAgent(to));
}

export function registerMessagesApi(app: FastifyInstance, d: MessagesApiDeps): void {
  const { gate, store, agents } = d;
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s: string) => console.warn(s));

  // Any error answers a fixed 500 (no message, no stack) and is logged.
  const guard = (fn: Handler): Handler => async (req, reply) => {
    try {
      return await fn(req, reply);
    } catch (e) {
      log(`[msg] ${req.method} ${req.routeOptions.url} failed: ${errText(e)}`);
      return reply.code(500).send({ error: MSG_ERR.internal });
    }
  };

  // The caller as a party of a message, with its own record (null for the user). The user only at
  // the user level; an agent level with its record; any other caller is none.
  const partyOf = async (caller: Caller): Promise<{ party: MsgParty; self: AgentRecord | null } | null> => {
    if (caller.level === "user") return { party: { kind: "user" }, self: null };
    if (caller.level === "console" || caller.level === "none" || caller.agentId === undefined) return null;
    const self = await agents.load(caller.agentId);
    return self && self.id === caller.agentId ? { party: msgPartyOf(self), self } : null;
  };

  // The limits, the receiver's checks and the write, as one step for each sender: two sends of one
  // sender never pass the count together.
  const sendAs = (from: string, sender: MsgParty, target: Target, text: string): Promise<Answer> =>
    onChain(`messages-send:${from}`, async () => {
      const t = now();
      if ((await store.countFrom(from, t - MINUTE_MS)).n >= PER_MINUTE) return fail(429, MSG_ERR.tooMany);
      if (sender.kind !== "user") {
        const day = await store.countFrom(from, t - DAY_MS);
        if (day.n >= DAY_MESSAGES) return fail(429, MSG_ERR.tooManyToday);
        if (day.bytes + Buffer.byteLength(text, "utf8") > DAY_BYTES) return fail(429, MSG_ERR.tooMuch);
      }
      if ("code" in target) return target;
      if ("user" in target) {
        const may = messageMay(sender, { kind: "user" });
        return may.ok ? fail(403, MSG_ERR.callers) : fail(403, may.reason);
      }
      const rec = await agents.load(target.id);
      if (!rec || rec.id !== target.id) return fail(404, noAgent(target.name));
      // The rule before the receiver's state: a refused sender never learns that the receiver is
      // closed, or its title.
      const may = messageMay(sender, msgPartyOf(rec));
      if (!may.ok) return fail(403, may.reason);
      const title = titleOf(rec);
      // The deliverer's rule (deliver.ts receiverNow): closed is 409, stopped is 202.
      const r = await receiverNow(rec, d);
      if (!r.open) return fail(409, closed(title));
      const reason = r.reason;
      // The count of open messages and the write are one step of the store, so two senders never
      // pass the limit together.
      const maxOpenTo = sender.kind === "user" ? Infinity : OPEN_PER_RECEIVER;
      const m = await store.addWithin(reason === null ? { from, to: rec.id, text, state: "stored" } : { from, to: rec.id, text, state: "waiting", reason }, maxOpenTo);
      if (m === null) return fail(429, MSG_ERR.receiverFull);
      d.deliverer.kick();
      if (reason !== null) {
        return { code: 202, body: { id: m.id, state: "waiting", reason, note: `Stored. ${title} is stopped (${reason}). It gets the message when it runs again.` } };
      }
      const when = isPersistentKind(rec.kind) ? "gets it when its turn ends" : "gets it now";
      return { code: 200, body: { id: m.id, state: "stored", note: `Stored. ${title} ${when}.` } };
    });

  app.post("/api/messages", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const who = await partyOf(await gate.caller(req));
    if (!who) return reply.code(403).send({ error: MSG_ERR.callers });
    const body = req.body as { to?: unknown; text?: unknown } | null | undefined;
    const to = body !== null && typeof body === "object" && !Array.isArray(body) ? body.to : undefined;
    const text = body !== null && typeof body === "object" && !Array.isArray(body) ? body.text : undefined;
    if (typeof to !== "string" || to === "" || typeof text !== "string") return reply.code(400).send({ error: MSG_ERR.shape });
    // The store keeps the cleaned text (lines.ts cleanText: the text the receiver gets, with no
    // blank line and no control character), so it never holds more than the limit allows. A text
    // of only control or zero-width characters is empty.
    const clean = cleanText(text);
    if (clean === "") return reply.code(400).send({ error: MSG_ERR.empty });
    if (indentText(clean).length > MAX_BODY) return reply.code(400).send({ error: MSG_ERR.tooLong });
    const target = await resolveTo(to, who.self, agents);
    // A bad "lead" is a shape error (400, before the limits); an unknown name is a receiver check.
    if ("code" in target && target.code === 400) return reply.code(400).send(target.body);
    const from = who.party.kind === "user" ? "user" : who.party.id;
    const a = await sendAs(from, who.party, target, clean);
    return reply.code(a.code).send(a.body);
  }));

  app.get("/api/messages/peers", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const who = await partyOf(await gate.caller(req));
    if (!who) return reply.code(403).send({ error: MSG_ERR.callers });
    const out: { id: string; title: string; kind: string; runtime: string; state: string }[] = [];
    for (const rec of await agents.list()) {
      const party = msgPartyOf(rec);
      if (!messageMay(who.party, party).ok) continue;
      const r = await receiverNow(rec, d);
      if (!r.open) continue;
      const reason = r.reason;
      out.push({
        id: rec.id, title: titleOf(rec), kind: party.kind, runtime: rec.runtime ?? "claude",
        state: reason !== null ? `stopped (${reason})` : rec.status === "running" || bgWorks(rec) ? "running" : "idle",
      });
    }
    return out.sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  }));

  app.get("/api/messages", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const who = await partyOf(await gate.caller(req));
    if (!who) return reply.code(403).send({ error: MSG_ERR.callers });
    const q = (req.query ?? {}) as { with?: unknown; limit?: unknown };
    let limit = LIMIT_DEFAULT;
    if (q.limit !== undefined) {
      if (typeof q.limit !== "string" || !/^[1-9][0-9]{0,2}$/.test(q.limit) || Number(q.limit) > LIMIT_MAX) {
        return reply.code(400).send({ error: MSG_ERR.badLimit });
      }
      limit = Number(q.limit);
    }
    const other = q.with;
    if (other !== undefined && (typeof other !== "string" || (other !== "user" && !isAgentId(other)))) {
      return reply.code(400).send({ error: MSG_ERR.badWith });
    }
    // The read rule (lead point 4): an agent caller sees only the messages from it or to it,
    // whatever `with` names (the Coordinator and the master too); the user sees all.
    const party = who.party.kind === "user" ? undefined : who.party.id;
    const list: Message[] = await store.list({ ...(party === undefined ? {} : { party }), ...(other === undefined ? {} : { with: other }), limit });
    return list.map((m) => ({ id: m.id, at: m.at, from: m.from, to: m.to, state: m.state, stateAt: m.stateAt, ...(m.reason === undefined ? {} : { reason: m.reason }), text: m.text }));
  }));
}
