// server/slack/routes.ts — the Slack add-on's routes (Settings › Add-ons › Slack):
//   GET  /api/settings/slack             the view: on or off, the workspace name, the last read,
//                                        one problem line, a waiting start. Never a token or a code.
//   POST /api/settings/slack/start       USER: a new start; the answer is Slack's address for the browser
//   POST /api/settings/slack/finish      USER: the return (code + state), or a copied code
//   POST /api/settings/slack/switch      USER: new to-dos on or off
//   POST /api/settings/slack/cancel      USER: the end of a waiting start (the screen goes back to Connect Slack)
//   POST /api/settings/slack/disconnect  USER: the end of the link (auth.revoke, best try); the tokens go,
//                                        the own app's Client ID stays. When Slack does not end the token
//                                        (it has no end date), the answer has `notice`: the step in Slack
//   POST /api/settings/slack/app         USER: the Client ID of the person's own Slack app (digits.digits only)
//   POST /api/settings/slack/app/remove  USER: back to ChoiBot's app
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import type { ReturnKind, SlackConfig } from "./app.js";
import { SlackError, type SlackApi } from "./api.js";
import type { SlackLinker } from "./link.js";
import { LINES, LOST_ERRORS, problemLine } from "./lines.js";
import { CLIENT_ID_RE, NOT_CLIENT_ID } from "./manifest.js";
import type { SlackRunner } from "./runner.js";
import { emptySlack, scrub, type SlackStore } from "./store.js";

export type SlackView = {
  // The chief core runs (a console with no chief has no Slack add-on: registerSlackOff).
  chief: boolean;
  // A Client ID is set (ChoiBot's or the person's own): the add-on can link.
  available: boolean;
  // ChoiBot's own Slack app has a Client ID in this console.
  builtIn: boolean;
  // The Client ID of the person's own Slack app (a public value), or null: ChoiBot's app.
  ownApp: string | null;
  linked: boolean;
  workspace: string | null;
  on: boolean;
  lastRead: number | null;
  // What is wrong now, as one line; `lost`: the link is gone (the Add-on shows Connect Slack).
  problem: { line: string; lost: boolean } | null;
  // A start that waits for its return. `copy`: the field "Code from Slack" shows.
  waiting: { kind: ReturnKind; at: number } | null;
};

export type SlackRouteDeps = {
  gate: ChiefGate | null;
  cfg: SlackConfig;
  store: SlackStore;
  linker: SlackLinker;
  runner: SlackRunner;
  api: SlackApi;
  tz?: string;
  log?: (line: string) => void;
};

// `origin`: the console's address as the browser has it (the own app's return, manifest.ts).
const startBody = z.object({ copy: z.boolean().optional(), origin: z.string().max(300).optional() }).strict();
const appBody = z.object({ clientId: z.unknown() }).strict();
const finishBody = z.object({
  code: z.string().max(300).optional(),
  state: z.string().max(200).optional(),
  error: z.string().max(100).optional(),
}).strict();
const switchBody = z.object({ on: z.boolean() }).strict();
const emptyBody = z.object({}).strict();
const NOT_UNDERSTOOD = { error: "The request was not understood." };

export async function slackView(d: Pick<SlackRouteDeps, "cfg" | "store" | "linker" | "tz">): Promise<SlackView> {
  const s = await d.store.read();
  return {
    chief: true,
    available: d.cfg.clientId !== "" || !!s.app,
    builtIn: d.cfg.clientId !== "",
    ownApp: s.app?.clientId ?? null,
    linked: !!s.link,
    workspace: s.link ? s.link.team.name || null : null,
    on: !!s.link && s.on,
    lastRead: s.lastRead ?? null,
    problem: s.link && s.problem ? { line: scrub(problemLine(s.problem, d.tz)), lost: s.problem.kind === "lost" } : null,
    waiting: d.linker.waiting(),
  };
}

export function registerSlackRoutes(app: FastifyInstance, d: SlackRouteDeps): void {
  const log = d.log ?? ((l: string) => console.warn(l));
  const user = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!d.gate) { reply.code(403).send(NEEDS_CHIEF); return null; }
    return gateUser(d.gate, req, reply);
  };
  // The answers are never kept by a browser or a proxy.
  const fresh = (reply: FastifyReply) => reply.header("cache-control", "no-store");

  app.get("/api/settings/slack", async (_req, reply) => {
    fresh(reply);
    return slackView(d);
  });

  app.post("/api/settings/slack/start", async (req, reply) => {
    fresh(reply);
    if (!(await user(req, reply))) return reply;
    const b = startBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const host = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const r = await d.linker.start({ host, copy: b.data.copy === true, ...(b.data.origin !== undefined ? { origin: b.data.origin } : {}) });
    if (!r.ok) return reply.code(r.error === LINES.noApp ? 503 : 400).send({ error: r.error });
    return { url: r.url, kind: r.kind };
  });

  app.post("/api/settings/slack/finish", async (req, reply) => {
    fresh(reply);
    const by = await user(req, reply);
    if (!by) return reply;
    const b = finishBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    const r = await d.linker.finish(b.data);
    if (!r.ok) return reply.code(400).send({ error: scrub(r.error) });
    log(`[slack] linked by device ${by.device ?? "?"}`);
    void d.runner.tick();
    return { workspace: r.workspace };
  });

  // The way out of a waiting start (the code step): the start ends; a later return of it is old.
  app.post("/api/settings/slack/cancel", async (req, reply) => {
    fresh(reply);
    if (!(await user(req, reply))) return reply;
    if (!emptyBody.safeParse(req.body ?? {}).success) return reply.code(400).send(NOT_UNDERSTOOD);
    d.linker.cancel();
    return slackView(d);
  });

  app.post("/api/settings/slack/switch", async (req, reply) => {
    fresh(reply);
    if (!(await user(req, reply))) return reply;
    const b = switchBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    if (!(await d.store.read()).link) return reply.code(409).send({ error: "Slack is not connected." });
    await d.runner.setOn(b.data.on);
    return slackView(d);
  });

  // The person's own Slack app. A value that is not a Client ID is kept nowhere and is in no log.
  app.post("/api/settings/slack/app", async (req, reply) => {
    fresh(reply);
    if (!(await user(req, reply))) return reply;
    const b = appBody.safeParse(req.body ?? {});
    const id = b.success && typeof b.data.clientId === "string" ? b.data.clientId.trim() : "";
    if (!CLIENT_ID_RE.test(id)) return reply.code(400).send({ error: NOT_CLIENT_ID });
    const r = await d.store.update((x) => {
      if (x.link) return false;
      x.app = { clientId: id, at: Date.now() };
      return true;
    });
    if (!r) return reply.code(409).send({ error: LINES.linkedFirst });
    d.linker.cancel();
    return slackView(d);
  });

  app.post("/api/settings/slack/app/remove", async (req, reply) => {
    fresh(reply);
    if (!(await user(req, reply))) return reply;
    const r = await d.store.update((x) => {
      if (x.link) return false;
      delete x.app;
      return true;
    });
    if (!r) return reply.code(409).send({ error: LINES.linkedFirst });
    d.linker.cancel();
    return slackView(d);
  });

  app.post("/api/settings/slack/disconnect", async (req, reply) => {
    fresh(reply);
    const by = await user(req, reply);
    if (!by) return reply;
    d.linker.cancel();
    const s = await d.store.read();
    // The console forgets the tokens anyway. A token that Slack ended already needs no step of the
    // person; any other failure (an error, no answer) leaves a live token at Slack: the person must know.
    let notice: string | undefined;
    if (s.link) {
      await d.api.revoke(s.link.access).catch((e: unknown) => {
        if (!(e instanceof SlackError && LOST_ERRORS.has(e.error))) notice = LINES.revokeFailed;
      });
    }
    // The tokens and the to-dos go; the own app's Client ID (a public value) stays for the next link.
    if (s.app) {
      const app = s.app;
      await d.store.update((x) => {
        for (const k of Object.keys(x)) delete (x as Record<string, unknown>)[k];
        Object.assign(x, emptySlack(), { app });
      });
    } else await d.store.remove();
    log(`[slack] disconnected by device ${by.device ?? "?"}${notice ? " (Slack did not end the token)" : ""}`);
    const view = await slackView(d);
    return notice ? { ...view, notice } : view;
  });
}

// A console with no chief core: the add-on is not there (no fleet master, no paired device).
export function registerSlackOff(app: FastifyInstance): void {
  const view: SlackView = { chief: false, available: false, builtIn: false, ownApp: null, linked: false, workspace: null, on: false, lastRead: null, problem: null, waiting: null };
  app.get("/api/settings/slack", async (_req, reply) => { reply.header("cache-control", "no-store"); return view; });
  for (const p of ["start", "finish", "cancel", "switch", "disconnect", "app", "app/remove"]) {
    app.post(`/api/settings/slack/${p}`, async (_req, reply) => reply.code(403).send(NEEDS_CHIEF));
  }
}
