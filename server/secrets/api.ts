// server/secrets/api.ts — the routes of the secrets (spec §7).
//
//   GET    /api/secrets           the paired device only (gateUser): names, notes, dates, the
//                                 last use. Never a value.
//   POST   /api/secrets           the paired device only: adds.
//   PUT    /api/secrets/:name     the paired device only: a new value and/or a new note.
//   DELETE /api/secrets/:name     the paired device only: deletes.
//   GET    /api/secrets/names     the use guard (below): names and notes.
//   POST   /api/secrets/use       the use guard: the values of the names that the caller sent.
//   POST   /api/secrets/pass      the console's own account on true loopback (the runner of
//                                 recurring tasks): a run pass for one run, or its end.
//   POST   /api/queue/:id/secret  the paired device only: Save secret on a secret ticket (the
//                                 queue item's `secret` part). The value goes to the store with the
//                                 checks and the call of the writes above, and the ticket closes
//                                 in the same step (QueueActions.saveSecret, under the item lock).
//
// The use guard, in this order: a TRUE loopback peer (access.ts trueLoopback: the front proxy's
// listener and a forwarding header are not); then the caller (callerOf, as it is): an agent of a
// level (agent, lead, master, coordinator) is `agent:<id>`; a caller with no level is a run pass in
// the agent-token header (pass.ts) whose owner fits the agent-id header (`cron:<job>` for
// `task:<job>`, `<agentId>` for `widget:<agentId>/<widgetId>`). Any other caller (the paired
// device, the console's account, no credential, a pass that is dead, ended or not its own) gets
// one fixed 403. It never reads a cookie and never takes the device token.
//
// No answer but the 200 of POST /api/secrets/use holds a value, and no log line holds one: a body
// that Fastify cannot parse or that is too large gets a fixed text (the parser's own text quotes
// the body), an error of the store its own fixed text, any other error a fixed 500 whose log line
// names only the error's code. Fastify logs no request here (index.ts makes it with no logger).
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { NAME_RE as JOB_NAME_RE } from "../../bin/lib/cronspec.js";
import type { SessionStore } from "../agents/store.js";
import type { ActionResult } from "../chief/queue/actions.js";
import { trueLoopback } from "../chief/access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, callerOf, CONSOLE_HEADER, type CallerLevel, type DeviceStore } from "../chief/auth.js";
import type { ConsoleToken } from "../chief/consoletoken.js";
import { gateRoute, gateUser, pairRequired, type ChiefGate } from "../chief/gate.js";
import { oneLineTitle } from "../chief/messages/lines.js";
import { isAgentId } from "../ids.js";
import { maskSecrets } from "./mask.js";
import { PASS_RE, parsePassOwner, RunPassFull, type RunPassStore } from "./pass.js";
import { makeRate } from "./rate.js";
import { SECRET_ERR, SECRET_NAME_RE, SECRET_NAMES_PER_USE } from "./rules.js";
import { SecretStoreError, type SecretInfo, type SecretStore } from "./store.js";

export const SECRETS_API_ERR = {
  bad: "The request was not understood.",
  tooLarge: "The request is too large.",
  tooMany: "Too many requests. Try again later.",
  useOnly: "Only an agent of this console or a run with its pass uses a secret, on this server.",
  passOnly: "Only the console's own account asks a run pass, on this server.",
  passOff: "This console has no token for its own account: see its log, then start it again.",
  passJob: "No recurring task with this name.",
  internal: "internal error",
} as const;

export const SECRETS_API_LIMITS = {
  writeBytes: 8 * 1024,
  otherBytes: 4 * 1024,
  writesPerHour: 30,
  usesPerMinute: 120,
  namesPerUse: SECRET_NAMES_PER_USE,
  passMinutes: 720,
} as const;

export type SecretsApiDeps = {
  gate: ChiefGate;
  store: Pick<SecretStore, "list" | "add" | "replace" | "remove" | "use">;
  passes: Pick<RunPassStore, "make" | "end" | "ownerOf">;
  agents: Pick<SessionStore, "load">;
  // The pass route's own check of the console token (the pattern of the notice route,
  // queue/api.ts): with no strong protection the gate has no token.
  // hasJob: is there a recurring task with this name (its spec file)? With it, the pass route
  // makes no pass for a name that is not a task.
  runner: { devices: Pick<DeviceStore, "verify">; token: () => ConsoleToken | undefined; hasJob?: (name: string) => Promise<boolean> };
  // A secret ticket (server/chief/queue/actions.ts saveSecret): `save` runs under the item lock,
  // and the answer is committed only after it; it gives the step that takes a new name back if the
  // ticket write fails. Absent: the ticket route does not exist.
  ticket?: { saveSecret(id: string, save: (secret: { name: string; note?: string }) => Promise<(() => Promise<unknown>) | undefined>): Promise<ActionResult> };
  // The clock of the rate limits.
  now?: () => number;
  log?: (s: string) => void;
};

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const AGENT_LEVELS: ReadonlySet<CallerLevel> = new Set(["agent", "lead", "master", "coordinator"]);

const AddBody = z.object({ name: z.string(), value: z.string(), note: z.string().optional() }).strict();
const PutBody = z.object({ value: z.string().optional(), note: z.string().optional() }).strict()
  .refine((v) => v.value !== undefined || v.note !== undefined);
// Save secret on a ticket: the value, and `replace` when the name is in use (the person saw it).
const TicketBody = z.object({ value: z.string(), replace: z.literal(true).optional() }).strict();
const UseBody = z.object({ names: z.array(z.string().regex(SECRET_NAME_RE)).min(1).max(SECRETS_API_LIMITS.namesPerUse) }).strict();
const PassBody = z.union([
  z.object({ job: z.string().regex(JOB_NAME_RE), minutes: z.number().int().min(1).max(SECRETS_API_LIMITS.passMinutes) }).strict(),
  z.object({ end: z.string().regex(PASS_RE) }).strict(),
]);

// A header with one string value; a repeated or absent header is none (as auth.ts reads them).
const one = (req: FastifyRequest, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
};

// The code or the class of an error, never its message (it may quote a body or a file).
const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,40}$/.test(code)) return code;
  const name = e instanceof Error ? e.name : "";
  return /^[A-Za-z]{1,40}$/.test(name) ? name : "Error";
};

// Does the agent-id header fit the owner of the pass? (pass.ts parsePassOwner, the one parse)
function fits(owner: string, id: string | undefined): boolean {
  const of = parsePassOwner(owner);
  if (of === null || id === undefined) return false;
  return of.kind === "task" ? id === `cron:${of.job}` : id === of.agentId;
}

export function registerSecretsApi(app: FastifyInstance, d: SecretsApiDeps): void {
  const { gate, store, passes } = d;
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s: string) => console.warn(s));
  const writeRate = makeRate(SECRETS_API_LIMITS.writesPerHour, 60 * 60_000, now);
  const useRate = makeRate(SECRETS_API_LIMITS.usesPerMinute, 60_000, now);

  const bad = (reply: FastifyReply) => reply.code(400).send({ error: SECRETS_API_ERR.bad });
  const tooMany = (reply: FastifyReply) => reply.code(429).send({ error: SECRETS_API_ERR.tooMany });
  const failed = (req: FastifyRequest, reply: FastifyReply, e: unknown) => {
    log(`[settings] secrets ${req.method} ${req.routeOptions.url} failed: ${codeOf(e)}`);
    return reply.code(500).send({ error: SECRETS_API_ERR.internal });
  };

  // What Fastify answers before the handler (a body that does not parse, a body over the limit, a
  // type it does not take): a fixed text, never the parser's text.
  const errorHandler = (e: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    const status = typeof e.statusCode === "number" ? e.statusCode : 500;
    if (status === 413) return reply.code(413).send({ error: SECRETS_API_ERR.tooLarge });
    if (status >= 400 && status < 500) return reply.code(status).send({ error: SECRETS_API_ERR.bad });
    return failed(req, reply, e);
  };
  // Every answer of the use and pass routes, the refusals too.
  const noStore = async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    reply.header("cache-control", "no-store");
    return payload;
  };

  // A refusal of the store → its status and its fixed text; a full pass store → 429; any other
  // error → a fixed 500.
  const guard = (fn: Handler): Handler => async (req, reply) => {
    try {
      return await fn(req, reply);
    } catch (e) {
      if (e instanceof SecretStoreError) return reply.code(e.status).send({ error: e.message });
      if (e instanceof RunPassFull) return tooMany(reply);
      return failed(req, reply, e);
    }
  };

  // The write routes: the paired device, within its rate. Returns the device's label or null
  // (answered). A refused body counts too.
  const writer = async (req: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    const caller = await gateUser(gate, req, reply);
    if (!caller) return null;
    if (caller.device === undefined) {
      pairRequired(gate, reply);
      return null;
    }
    if (!writeRate.hit(`device:${caller.device}`)) {
      tooMany(reply);
      return null;
    }
    return caller.device;
  };

  // The use guard (top of the file). Returns `by` or null (answered).
  const useGuard = async (req: FastifyRequest, reply: FastifyReply): Promise<string | null> => {
    if (trueLoopback(req)) {
      const caller = await gate.caller(req);
      if (AGENT_LEVELS.has(caller.level) && caller.agentId !== undefined) return `agent:${caller.agentId}`;
      if (caller.level === "none") {
        const owner = passes.ownerOf(one(req, AGENT_TOKEN_HEADER) ?? "");
        if (owner !== null && fits(owner, one(req, AGENT_HEADER))) return owner;
      }
    }
    reply.code(403).send({ error: SECRETS_API_ERR.useOnly });
    return null;
  };

  // The one add and the one replace of a write by the person: Settings and a secret ticket. The
  // store makes every check of the name, the value and the note (rules.ts).
  const addAs = (device: string, i: { name: string; value: string; note?: string }) => store.add({ ...i, by: `device:${device}` });
  const replaceAs = (device: string, name: string, i: { value?: string; note?: string }) => store.replace(name, { ...i, by: `device:${device}` });

  const nameOf = (req: FastifyRequest): string | null => {
    const name = (req.params as { name?: unknown }).name;
    return typeof name === "string" && SECRET_NAME_RE.test(name) ? name : null;
  };

  // Who used a secret last, in words for Settings.
  const labelOf = async (by: string | null, titles: Map<string, Promise<string>>): Promise<string | null> => {
    if (by === null) return null;
    if (by.startsWith("agent:")) {
      const id = by.slice("agent:".length);
      if (!titles.has(id)) {
        titles.set(id, (async () => {
          const rec = isAgentId(id) ? await d.agents.load(id).catch(() => null) : null;
          const title = rec && typeof rec.label === "string" ? oneLineTitle(rec.label) : "";
          return title || id;
        })());
      }
      return titles.get(id)!;
    }
    const of = parsePassOwner(by);
    if (of === null) return by;
    return of.kind === "task" ? of.job : `widget ${of.widgetId}`;
  };

  // The list of Settings: the paired device only, as the writes. An agent, a run pass, the
  // Coordinator, the console's account and no credential get pair-required here (with strong
  // rules the wall refuses all of them but the Coordinator first).
  app.get("/api/secrets", { errorHandler }, guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const titles = new Map<string, Promise<string>>();
    const secrets: (SecretInfo & { usedByLabel: string | null })[] = [];
    for (const s of await store.list()) secrets.push({ ...s, usedByLabel: await labelOf(s.usedBy, titles) });
    return { secrets };
  }));

  app.post("/api/secrets", { bodyLimit: SECRETS_API_LIMITS.writeBytes, errorHandler }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const device = await writer(req, reply);
    if (device === null) return reply;
    const v = AddBody.safeParse(req.body);
    if (!v.success) return bad(reply);
    const secret = await addAs(device, v.data);
    log(maskSecrets(`[settings] secret added by device ${device}: ${secret.name}`));
    return reply.code(201).send({ secret });
  }));

  app.put("/api/secrets/:name", { bodyLimit: SECRETS_API_LIMITS.writeBytes, errorHandler }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const device = await writer(req, reply);
    if (device === null) return reply;
    const name = nameOf(req);
    if (name === null) return reply.code(404).send({ error: SECRET_ERR.unknown });
    const v = PutBody.safeParse(req.body);
    if (!v.success) return bad(reply);
    const secret = await replaceAs(device, name, v.data);
    log(maskSecrets(`[settings] secret ${v.data.value === undefined ? "note changed" : "replaced"} by device ${device}: ${name}`));
    return { secret };
  }));

  app.delete("/api/secrets/:name", { bodyLimit: SECRETS_API_LIMITS.writeBytes, errorHandler }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const device = await writer(req, reply);
    if (device === null) return reply;
    const name = nameOf(req);
    if (name === null) return reply.code(404).send({ error: SECRET_ERR.unknown });
    await store.remove(name, `device:${device}`);
    log(maskSecrets(`[settings] secret deleted by device ${device}: ${name}`));
    return { ok: true };
  }));

  app.get("/api/secrets/names", { errorHandler }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    if ((await useGuard(req, reply)) === null) return reply;
    return { secrets: (await store.list()).map(({ name, note }) => ({ name, note })) };
  }));

  app.post("/api/secrets/use", { bodyLimit: SECRETS_API_LIMITS.otherBytes, errorHandler, onSend: noStore }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const by = await useGuard(req, reply);
    if (by === null) return reply;
    if (!useRate.hit(by)) return tooMany(reply);
    const v = UseBody.safeParse(req.body);
    if (!v.success) return bad(reply);
    const r = await store.use(v.data.names, by);
    if (!r.ok) {
      // The missing names and every name there is (the caller sent the first; the second has no
      // value), so the agent can say which name to add.
      const names = (await store.list()).map((s) => s.name);
      return reply.code(404).send({ error: SECRET_ERR.unknown, missing: r.missing, names });
    }
    return { values: r.values };
  }));

  // The runner of recurring tasks asks a pass for one run (its time limit plus one minute), and
  // ends it after the run. The route's own check of the console token, as the notice route.
  app.post("/api/secrets/pass", { bodyLimit: SECRETS_API_LIMITS.otherBytes, errorHandler, onSend: noStore }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const token = d.runner.token();
    if (!token) {
      // Only a caller that sends a token learns that the console has none.
      return req.headers[CONSOLE_HEADER] === undefined ? reply.code(403).send({ error: SECRETS_API_ERR.passOnly }) : reply.code(503).send({ error: SECRETS_API_ERR.passOff });
    }
    const caller = await callerOf(req.headers, { devices: d.runner.devices, agents: d.agents, consoleToken: token });
    if (caller.level !== "console" || !trueLoopback(req)) return reply.code(403).send({ error: SECRETS_API_ERR.passOnly });
    const v = PassBody.safeParse(req.body);
    if (!v.success) return bad(reply);
    if ("end" in v.data) return { ok: passes.end(v.data.end) };
    // The owner of the pass is in the audit and in "Used by": only the name of a task that is there.
    if (d.runner.hasJob && !(await d.runner.hasJob(v.data.job))) return reply.code(404).send({ error: SECRETS_API_ERR.passJob });
    return { pass: passes.make(`task:${v.data.job}`, (v.data.minutes + 1) * 60_000) };
  }));

  // Save secret on a secret ticket: the gate, the rate, the body limit, the error texts and the
  // store call of the writes above. The name and the note come from the ticket, never from the
  // body. A new name is added with the ticket's note; with `replace` only the value changes (the
  // note in Settings stays). A refusal of the store keeps the ticket open (its fixed text); a name
  // that is in use with no `replace` is the store's 409. The log line names the ticket and the
  // secret only, as Settings does.
  const ticket = d.ticket;
  if (ticket) {
    app.post("/api/queue/:id/secret", { bodyLimit: SECRETS_API_LIMITS.writeBytes, errorHandler }, guard(async (req, reply) => {
      if (!gateRoute(gate, reply)) return reply;
      const device = await writer(req, reply);
      if (device === null) return reply;
      const id = (req.params as { id?: unknown }).id;
      const v = TicketBody.safeParse(req.body);
      if (typeof id !== "string" || !v.success) return bad(reply);
      const { value, replace } = v.data;
      let saved = "";
      const r = await ticket.saveSecret(id, async ({ name, note }) => {
        saved = name;
        if (replace) { await replaceAs(device, name, { value }); return undefined; }
        await addAs(device, { name, value, ...(note !== undefined ? { note } : {}) });
        return () => store.remove(name, `device:${device}`);
      });
      if (r.code !== 200) return reply.code(r.code).send(r.body);
      log(maskSecrets(`[settings] secret ${replace ? "replaced" : "added"} from ticket ${id}: ${saved}`));
      return r.item;
    }));
  }
}
