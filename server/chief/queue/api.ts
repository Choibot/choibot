// server/chief/queue/api.ts — the /api/queue routes (spec §7, §5.2, §4.4,
// §3.1). Registered only when CHIEF_ENABLED=1 (Task 2a-21); every route
// answers 503 while misconfigured. Levels:
//   GET  /api/queue, /api/queue/:id         any session
//   GET  /api/queue/:id/media/:name         any session (a preview's image)
//   GET  /api/queue/:id/page                any session (the checked rich part, as JSON)
//   GET  /api/queue/:id/doc                 USER only: the text of a doc item (the one route that carries it)
//   GET  /api/queue/:id/files/:n            USER only: file n of an item, as a download (files.ts)
//   POST /api/queue                         AGENT | LEAD | MASTER | COORDINATOR
//   POST /api/queue/notice                  CONSOLE (a script of the console's own account, from this
//                                           server): a plain ticket (notice.ts), with limits
//   POST /api/queue/:id/answer              USER (by: "user"); the master's
//                                           `auto` answer goes to AutoAnswer
//   POST /api/queue/:id/answer-image        USER only: one image for the user's answer (answerImages.ts)
//   POST /api/queue/:id/recommend           MASTER or COORDINATOR, or LEAD on its workers' items (QueueActions decides)
//   POST /api/queue/:id/undo                USER, or MASTER on its own auto answer
//   POST /api/queue/:id/snooze|delivery     USER
//   POST /api/queue/:id/hold|back|forget    USER only: Move to backlog, Back to the Queue, Delete of
//                                           a row whose agent is gone (backlog.ts); body {}
//   POST /api/queue/:id/withdraw            the item's own agent, or USER
//   POST /api/queue/:id/secret              USER only: Save secret on a secret ticket. It is in
//                                           server/secrets/api.ts, with the checks of the secrets.
//   GET|POST /api/queue/:id/merge           USER only, never the master (merge.ts): the Merge
//                                           button of a pr ticket; no other route merges
//   GET|POST /api/queue/:id/share, POST /api/queue/:id/share/stop, GET /api/queue/:id/share/file
//                                           USER only (share.ts): "Share outside" on a ticket
// A non-USER caller of a USER route gets 403 pair-required (decision 12). A
// request with agent headers is never USER (callerOf), so no agent request
// can produce an answer with by: "user".
import { open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { SessionStore } from "../../agents/store.js";
import type { EventQueue } from "../../master/events.js";
import { trueLoopback } from "../access.js";
import { callerOf, CONSOLE_HEADER, type CallerLevel, type DeviceStore } from "../auth.js";
import type { Counts } from "../brain/metrics.js";
import type { ConsoleToken } from "../consoletoken.js";
import { CONSOLE_AGENT_ID } from "../deploy/ticket.js";
import { onChain } from "../files.js";
import { gateRoute, gateUser, pairRequired, USER_ALONE_ERR, type ChiefGate } from "../gate.js";
import { hardenedDeployment } from "../hardened.js";
import type { ActionResult, QueueActions } from "./actions.js";
import type { AutoAnswer } from "./auto.js";
import type { QueueMerge } from "./merge.js";
import type { QueueShare } from "./share.js";
import { createdByOf, QueueAddError, type CreatedBy } from "./add.js";
import { fileName } from "./files.js";
import { MEDIA_NAME_RE } from "./media.js";
import { ANSWER_IMAGE_RE, answerKeeps } from "./answerImages.js";
import { MAX_FILE_BYTES, MAX_UPLOAD_BYTES } from "../../agents/upload.js";
import { checkRich } from "./rich.js";
import { registerPageTab } from "./pageTab.js";
import { isNotice, NOTICE_LIMITS, NOTICE_PLACE, parseNotice } from "./notice.js";
import { sortOpen } from "./priority.js";
import type { PrWatch } from "./prwatch.js";
import { isRecentAuto, isUndelivered } from "./sections.js";
import { parseAddInput, type AddInputValue } from "./schema.js";
import type { QueueStore } from "./store.js";
import { isAgentItem, type QueueItem } from "./types.js";
import { maskDeep } from "../../secrets/mask.js";

export type QueueApiDeps = {
  gate: ChiefGate; undoMs: number; store: QueueStore; actions: QueueActions;
  add: (agentId: string, input: AddInputValue, createdBy: CreatedBy) => Promise<{ id: string; created: boolean; note?: string; site?: string }>;
  events: Pick<EventQueue, "addQueue">; agents: Pick<SessionStore, "load">;
  weekMetrics: () => Promise<Counts>; hardened(): boolean;
  prWatch: Pick<PrWatch, "refreshSoon">; previewEnabled: boolean;
  // Absent: a master `auto` body is refused with 400 (Task 2b-13 wires it).
  autoAnswer?: Pick<AutoAnswer, "apply">;
  // The Merge button of a pr ticket (merge.ts). Absent: the merge routes do not exist.
  merge?: Pick<QueueMerge, "view" | "merge">;
  // "Share outside" (share.ts). Absent: the share routes do not exist.
  share?: Pick<QueueShare, "view" | "publish" | "stop" | "file">;
  // The work list (chief/work/watch.ts): a lead may name an item of its own list in the body
  // (`item`); the new ticket joins it. Absent: `item` is ignored.
  work?: {
    check(callerId: string, item: string): Promise<{ area: string } | { error: string; code: 400 | 403 }>;
    link(leadId: string, item: string, ref: string): Promise<void>;
  };
  // The notice route alone: the token of the console's own account (boot.ts ChiefCore.noticeToken),
  // in both modes. The gate above has it with strong protection only, so no other route takes it.
  // No token (it was not written at the start): the route answers 503 to a script that sends one.
  notice?: { devices: Pick<DeviceStore, "verify" | "list">; token: () => ConsoleToken | undefined };
  now?: () => number; log?: (s: string) => void;
};

export type QueueCounts = { open: number; auto: number; undelivered: number };

const ERR = {
  agentsOnly: "agents only", notFound: "not found", invalidQuery: "invalid query", internal: "internal error",
  noticeOnly: "only a script of the console's own account",
  noticeOff: "this console has no token for scripts: see its log, then start it again",
  noticeUnpaired: "no device is paired with this console, so nobody can read a notice: pair a device first",
  noticeOpen: `${NOTICE_LIMITS.open} notices are open. Close some first.`,
  noticeHour: `${NOTICE_LIMITS.hour} notices in one hour at most. Try again later.`,
  pageRefused: "the stored page did not pass the check", autoUser: '"auto" is a master-only verb', autoPhase: "auto answers arrive in Phase 2b",
} as const;

// The Queue tab's Auto section: auto answers of the last 10 min (spec §8b).
const ADD_LEVELS: ReadonlySet<CallerLevel> = new Set(["agent", "lead", "master", "coordinator"]);

const MEDIA_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

const listQuery = z.object({
  status: z.enum(["open", "all"]).default("open"),
  area: z.string().max(100).optional(),
});

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
// The body of a request that may have none (no payload, no content type).
const bodyOf = (req: FastifyRequest): unknown => req.body ?? {};
const idOf = (req: FastifyRequest): string => (req.params as { id: string }).id;
const isLive = (i: QueueItem): boolean => i.status === "open" || i.status === "snoozed";

// The header counts, as the Queue tab's sections define them (spec §8b):
// open = the Open section (snoozed items once snoozedUntil passed);
// undelivered = an answer or withdrawal slot in failed or unknown on an item
// that is not withdrawn.
export function queueCounts(items: QueueItem[], now: number): QueueCounts {
  return {
    open: sortOpen(items, now).length,
    auto: items.filter((i) => isRecentAuto(i, now)).length,
    undelivered: items.filter(isUndelivered).length,
  };
}

export function registerQueueApi(app: FastifyInstance, d: QueueApiDeps): void {
  const { gate } = d;
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s: string) => console.warn(s));

  // QueueAddError → its status and message; any other error is logged and
  // answers a fixed 500 (no message, no stack).
  const guard = (fn: Handler): Handler => async (req, reply) => {
    try {
      return await fn(req, reply);
    } catch (e) {
      if (e instanceof QueueAddError) return reply.code(e.status).send({ error: e.message });
      log(`[chief] queue ${req.method} ${req.routeOptions.url} failed: ${errText(e)}`);
      return reply.code(500).send({ error: ERR.internal });
    }
  };

  // 200 → the item itself; a refusal → its body (a 409 carries the current item).
  const send = (reply: FastifyReply, r: ActionResult) => (r.code === 200 ? r.item : reply.code(r.code).send(r.body));

  // The item is committed: a failed digest line is logged, never a 500 (an
  // agent's retry would add a second item).
  const digest = async (id: string): Promise<void> => {
    const failed = (e: unknown) => log(`[chief] queue digest line for ${id} failed: ${errText(e)}`);
    try {
      const item = await d.store.get(id);
      if (item && isAgentItem(item)) d.events.addQueue(item.id, item.kind, item.repo, item.agentId).catch(failed);
    } catch (e) {
      failed(e);
    }
  };

  // The list never fails on the metrics line (agents' `queue list` reads this
  // route too): a failure is logged and counts as zeros.
  const weekMetrics = async (): Promise<Counts> => {
    try {
      return await d.weekMetrics();
    } catch (e) {
      log(`[chief] queue week metrics failed: ${errText(e)}`);
      return { decisions: 0, corrections: 0 };
    }
  };

  // Any session. Counts cover the area, whatever the status filter.
  app.get("/api/queue", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const q = listQuery.safeParse(req.query);
    if (!q.success) return reply.code(400).send({ error: ERR.invalidQuery });
    d.prWatch.refreshSoon();
    const { status, area } = q.data;
    const [all, week] = await Promise.all([d.store.list(), weekMetrics()]);
    const t = now();
    // Strong protection: a worker sees only its own items (chief/access.ts lets it list).
    const caller = hardenedDeployment() ? await gate.caller(req) : null;
    const mine = caller?.level === "agent" ? all.filter((i) => i.agentId === caller.agentId) : all;
    const inArea = area ? mine.filter((i) => i.area === area) : mine;
    return {
      items: status === "all" ? inArea : inArea.filter(isLive),
      counts: queueCounts(inArea, t), metrics: { week },
      serverNow: t, undoMs: d.undoMs, hardened: d.hardened(), userAuth: gate.userAuth,
    };
  }));

  // Any session.
  app.get("/api/queue/:id", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const item = await d.store.get(idOf(req));
    if (!item) return reply.code(404).send({ error: ERR.notFound });
    // `queue show` says where the copy of a page is: the queue's own file, not the agent's.
    return item.html ? { ...item, html: { ...item.html, copy: d.store.pagePath(item.id) } } : item;
  }));

  // Any session (a plain <img src> in the tab sends no device header). The
  // name must match the pattern AND be one of the item's own images before it
  // is joined into a path. Pictures only: a PDF or a video of an answer never goes back.
  app.get("/api/queue/:id/media/:name", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const name = (req.params as { name: string }).name;
    // A preview's image, or one that an answer of the item keeps (never a draft).
    const item = MEDIA_NAME_RE.test(name) || ANSWER_IMAGE_RE.test(name) ? await d.store.get(idOf(req)) : null;
    if (!item || !(item.preview?.images.includes(name) || answerKeeps(item, name))) return reply.code(404).send({ error: ERR.notFound });
    let data: Buffer;
    try {
      data = await readFile(join(d.store.mediaDir, item.id, name));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ error: ERR.notFound });
      throw e;
    }
    return reply.header("content-type", MEDIA_TYPES[name.split(".")[1]!]!)
      .header("x-content-type-options", "nosniff").header("cache-control", "private, max-age=3600").send(data);
  }));

  // The rich part of an item (rich.ts): who can read the item can read its page. The stored copy
  // is checked again on every read, and goes out as JSON (never as text/html: a visit of this
  // address shows no page). The Queue puts it in a sandboxed frame (src/lib/richTicket.ts).
  app.get("/api/queue/:id/page", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const item = await d.store.get(idOf(req));
    if (!item?.html) return reply.code(404).send({ error: ERR.notFound });
    let source: string;
    try {
      source = await readFile(d.store.pagePath(item.id), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ error: ERR.notFound });
      throw e;
    }
    const c = checkRich(source);
    if (!c.ok) return reply.code(422).send({ error: ERR.pageRefused });
    return reply.header("x-content-type-options", "nosniff").header("cache-control", "private, no-store")
      .send({ css: c.page.css, html: c.page.html, ...(item.html.height !== undefined ? { height: item.html.height } : {}) });
  }));

  // "Open in a new tab" for the page (pageTab.ts): the person's press makes a one-use address.
  registerPageTab(app, { gate, store: d.store, guard });

  // The document of a doc item (doc.ts), as the queue stored it (its file, QueueStore.docPath): for
  // the paired user only (gateUser); the Queue fetches it when the ticket opens, and Download saves
  // it. Never a page of the console (an attachment, in a sandbox). The name in the header keeps only
  // [A-Za-z0-9._-].
  app.get("/api/queue/:id/doc", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const id = idOf(req);
    const item = await d.store.get(id);
    const text = item?.doc ? await d.store.docText(id) : null;
    if (!item?.doc || text === null) return reply.code(404).send({ error: ERR.notFound });
    return reply.header("content-type", "text/markdown; charset=utf-8")
      .header("content-disposition", `attachment; filename="${item.doc.name.replace(/[^A-Za-z0-9._-]/g, "_")}"`)
      .header("content-security-policy", "sandbox")
      .header("x-content-type-options", "nosniff").header("cache-control", "private, no-store").send(text);
  }));

  // File n of an item (files.ts), as the queue stored it: for the paired user only (gateUser), as
  // the document. Any bytes of an agent, so never a page of the console and never a type that a
  // browser shows: an attachment of type application/octet-stream, no sniffing, in a sandbox with
  // no source allowed. Sent as a stream (a file has up to 50 MB). The name was made safe at the
  // add, and is made safe again here (the item's file could be edited by hand).
  app.get("/api/queue/:id/files/:n", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const n = (req.params as { n: string }).n;
    const item = /^\d$/.test(n) ? await d.store.get(idOf(req)) : null;
    const file = item?.files?.[Number(n)];
    if (!item || !file) return reply.code(404).send({ error: ERR.notFound });
    let fh: FileHandle;
    try {
      fh = await open(d.store.filePath(item.id, Number(n)), "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ error: ERR.notFound });
      throw e;
    }
    let size: number;
    try { size = (await fh.stat()).size; } catch (e) { await fh.close(); throw e; }
    return reply.header("content-type", "application/octet-stream")
      .header("content-length", size)
      .header("content-disposition", `attachment; filename="${fileName(file.name)}"`)
      .header("content-security-policy", "sandbox; default-src 'none'")
      .header("x-content-type-options", "nosniff").header("cache-control", "private, no-store")
      .send(fh.createReadStream());
  }));

  app.post("/api/queue", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    const agentId = caller.agentId;
    if (!ADD_LEVELS.has(caller.level) || agentId === undefined) return reply.code(403).send({ error: ERR.agentsOnly });
    // `item` leaves the body before the strict parser, and is checked before anything is made.
    let body = req.body;
    let workItem: string | undefined;
    if (d.work && isObj(body) && "item" in body) {
      const { item, ...rest } = body;
      body = rest;
      const c = await d.work.check(agentId, item as string);
      if ("error" in c) return reply.code(c.code).send({ error: c.error });
      workItem = item as string;
    }
    const v = parseAddInput(body, { previewEnabled: d.previewEnabled });
    if (!v.ok) return reply.code(400).send({ error: v.error });
    const rec = await d.agents.load(agentId);
    const { id, created, note, site } = await d.add(agentId, v.value, createdByOf(caller, rec));
    if (workItem) await d.work!.link(agentId, workItem, id);
    if (created) await digest(id);
    // An open ticket for the same PR took the add's place: the note says what was not taken. A
    // site ticket names the id of its copy.
    return { id, ...(site ? { site } : {}), ...(note ? { note } : {}) };
  }));

  // A notice (notice.ts): a plain ticket of a script that runs as the console's own account, on this
  // server. The one route that takes the console token with no strong protection. No digest line:
  // nothing of it is for the master.
  app.post("/api/queue/notice", { bodyLimit: NOTICE_LIMITS.bytes }, guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const token = d.notice?.token();
    if (!d.notice || !token) {
      // Only a script that sends a token learns that the console has none.
      return req.headers[CONSOLE_HEADER] === undefined ? reply.code(403).send({ error: ERR.noticeOnly }) : reply.code(503).send({ error: ERR.noticeOff });
    }
    const caller = await callerOf(req.headers, { devices: d.notice.devices, agents: d.agents, consoleToken: token });
    if (caller.level !== "console" || !trueLoopback(req)) return reply.code(403).send({ error: ERR.noticeOnly });
    // The same answer on each kind of install: the lock of a first start lets this route through (firstrun.ts).
    if ((await d.notice.devices.list()).length === 0) return reply.code(403).send({ error: ERR.noticeUnpaired });
    const v = parseNotice(req.body);
    if (!v.ok) return reply.code(400).send({ error: v.error });
    // One at a time: the check and the new ticket are one step. The limits count the stored tickets,
    // so a restart does not reset them.
    return onChain(`queue-notice:${d.store.dir}`, async () => {
      const notices = (await d.store.list()).filter(isNotice);
      const live = notices.filter(isLive);
      // The same text while it still waits is the same notice. Once it is closed, the same text is a
      // new ticket: a problem that comes back must not be silent.
      // The stored copy has the mask of secrets (store.ts), so the new text gets it before the compare.
      const m = maskDeep({ title: v.value.title, body: v.value.body });
      const same = live.find((i) => i.title === m.title && i.body === m.body);
      if (same) return { id: same.id };
      if (live.length >= NOTICE_LIMITS.open) return reply.code(429).send({ error: ERR.noticeOpen });
      const since = now() - NOTICE_LIMITS.hourMs;
      if (notices.filter((i) => i.createdAt > since).length >= NOTICE_LIMITS.hour) return reply.code(429).send({ error: ERR.noticeHour });
      const { id } = await d.store.add({
        kind: "question", agentId: CONSOLE_AGENT_ID, createdBy: { agentId: CONSOLE_AGENT_ID, kind: "script" },
        repo: NOTICE_PLACE, area: NOTICE_PLACE, ...v.value, blocking: false,
      });
      return { id };
    });
  }));

  // USER → by: "user". The `auto` check runs before any item lookup.
  app.post("/api/queue/:id/answer", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    const body = bodyOf(req);
    const auto = isObj(body) && "auto" in body;
    if (caller.level === "user") {
      if (auto) return reply.code(400).send({ error: ERR.autoUser });
      return send(reply, await d.actions.answerUser(idOf(req), body, "tab", caller.device));
    }
    if (caller.level === "master" && auto) {
      // With strong protection the user alone answers (gate.ts USER_ALONE_ERR).
      if (gate.strong) return reply.code(403).send({ error: USER_ALONE_ERR.auto });
      if (!d.autoAnswer) return reply.code(400).send({ error: ERR.autoPhase });
      const r = await d.autoAnswer.apply(idOf(req), body, caller);
      // A downgrade is a 200 that keeps the item shape and adds the reason.
      return r.code === 200 && r.downgraded !== undefined ? { ...r.item, downgraded: r.downgraded } : send(reply, r);
    }
    return pairRequired(gate, reply);
  }));

  // The bytes of one file of an answer: a picture, a PDF or a video (the client sends
  // application/octet-stream: the server reads the type from the bytes). The paired user only: an
  // agent header is never the user (gateUser).
  if (!app.hasContentTypeParser("application/octet-stream")) {
    app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MAX_UPLOAD_BYTES }, (_req, body, done) => done(null, body));
  }
  app.post("/api/queue/:id/answer-image", { bodyLimit: MAX_FILE_BYTES }, guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: "send the file as application/octet-stream" });
    const r = await d.actions.answerImage(idOf(req), req.body);
    return r.code === 200 ? { name: r.name } : reply.code(r.code).send({ error: r.error });
  }));

  app.post("/api/queue/:id/recommend", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    return send(reply, await d.actions.recommend(idOf(req), bodyOf(req), await gate.caller(req)));
  }));

  // USER, or the MASTER (QueueActions allows it only on its own auto answer).
  // Agents and leads, with or without a user token, must pair as before.
  app.post("/api/queue/:id/undo", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    if (caller.level !== "user" && caller.level !== "master") return pairRequired(gate, reply);
    return send(reply, await d.actions.undo(idOf(req), caller));
  }));

  app.post("/api/queue/:id/snooze", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const body = bodyOf(req);
    return send(reply, await d.actions.snooze(idOf(req), isObj(body) ? body.minutes : undefined));
  }));

  // The Backlog (backlog.ts): USER only, as snooze; the body has nothing to read. Each path is
  // written out, so the route walk of strong protection (access.test.ts) reads it.
  app.post("/api/queue/:id/hold", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    return send(reply, await d.actions.hold(idOf(req)));
  }));
  app.post("/api/queue/:id/back", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    return send(reply, await d.actions.back(idOf(req)));
  }));
  app.post("/api/queue/:id/forget", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    return send(reply, await d.actions.forget(idOf(req)));
  }));

  // The item's own agent or USER (QueueActions decides); a caller that is
  // neither user nor an authenticated agent must pair.
  app.post("/api/queue/:id/withdraw", guard(async (req, reply) => {
    if (!gateRoute(gate, reply)) return reply;
    const caller = await gate.caller(req);
    if (caller.level === "none") return pairRequired(gate, reply);
    return send(reply, await d.actions.withdraw(idOf(req), caller));
  }));

  // The Merge button (merge.ts): gateUser, the gate of the Deploy button. Only a request with a
  // paired device's token passes; the master, a lead, an agent (with or without a user token),
  // the cookie session and a loopback request all get 403 pair-required.
  const merge = d.merge;
  if (merge) {
    app.get("/api/queue/:id/merge", guard(async (req, reply) => {
      if (!(await gateUser(gate, req, reply))) return reply;
      const r = await merge.view(idOf(req));
      return reply.code(r.code).send(r.body);
    }));
    app.post("/api/queue/:id/merge", guard(async (req, reply) => {
      const caller = await gateUser(gate, req, reply);
      if (!caller) return reply;
      const r = await merge.merge(idOf(req), bodyOf(req), caller.device ?? "?");
      return reply.code(r.code).send(r.body);
    }));
  }

  // "Share outside" (share.ts): gateUser, as Merge. Only a paired device's press sends a page out:
  // an agent, a lead, the master, the Coordinator and a device with no pairing get 403. The body
  // carries the hits the user said yes to, never HTML or a path.
  const share = d.share;
  if (share) {
    app.get("/api/queue/:id/share", guard(async (req, reply) => {
      if (!(await gateUser(gate, req, reply))) return reply;
      const r = await share.view(idOf(req));
      return reply.code(r.code).send(r.body);
    }));
    app.post("/api/queue/:id/share", guard(async (req, reply) => {
      const caller = await gateUser(gate, req, reply);
      if (!caller) return reply;
      const r = await share.publish(idOf(req), bodyOf(req), caller.device ?? "?");
      return reply.code(r.code).header("cache-control", "no-store").send(r.body);
    }));
    app.post("/api/queue/:id/share/stop", guard(async (req, reply) => {
      const caller = await gateUser(gate, req, reply);
      if (!caller) return reply;
      const r = await share.stop(idOf(req), caller.device ?? "?");
      return reply.code(r.code).send(r.body);
    }));
    // A download, never a page of the console: attachment, no sniffing, and a policy with no script.
    app.get("/api/queue/:id/share/file", guard(async (req, reply) => {
      if (!(await gateUser(gate, req, reply))) return reply;
      const r = await share.file(idOf(req));
      if (!("html" in r)) return reply.code(r.code).send(r.body);
      return reply.header("content-type", "text/html; charset=utf-8")
        .header("content-disposition", `attachment; filename="${r.name.replace(/"/g, "")}"`)
        .header("x-content-type-options", "nosniff").header("content-security-policy", "sandbox; default-src 'none'")
        .header("cache-control", "private, no-store").send(r.html);
    }));
  }

  app.post("/api/queue/:id/delivery", guard(async (req, reply) => {
    if (!(await gateUser(gate, req, reply))) return reply;
    const body = bodyOf(req);
    const b = isObj(body) ? body : {};
    return send(reply, await d.actions.deliveryAction(idOf(req), b.action, b.slot));
  }));
}
