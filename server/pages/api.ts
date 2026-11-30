// server/pages/api.ts — the pin list over HTTP: list, pin, rename or move, unpin.
//
// Every route is for the paired person only (gateUser): an agent never pins, renames or unpins a
// page, and never reads the list. Without the chief there is no paired device, so every route
// answers 403 NEEDS_CHIEF, as the Settings actions do.
//
// A page outlives its agent: when the agent record is deleted, its pinned widget folders stay
// (WidgetStore keep) and the page shows "agentGone". Unpin of such a page also removes its widget
// folder, as the delete of the agent would have done, and the agent's folder with its last page.
//
// Deleted means no record file. A record file that is there but cannot be read (load answers null
// for it) is not a deleted agent: the agent can be live. Its page shows agentGone false with the
// name as stored, and its unpin removes no folder.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { isPersistentKind, type AgentRecord, type SessionStore } from "../agents/store.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { isAgentId } from "../ids.js";
import { NEEDS_CHIEF } from "../settings/api.js";
import { isWidgetId } from "../widgets/paths.js";
import type { WidgetInfo, WidgetStore } from "../widgets/store.js";
import { MAX_PAGES, NAME_ERR, PAGE_ID_RE, pageTitle, type PageRecord, type PinStore } from "./store.js";

export type PageView = PageRecord & { agentGone: boolean; widget: WidgetInfo | null };
// A widget of a worker that is not deleted and not pinned (the "All pages" view). It has only the
// widget's list entry (its title, size and times), as the strip's list: no script runs to make it
// and it has no page content.
export type OtherPage = { agentId: string; agentTitle: string; widget: WidgetInfo };

// The time of a widget's last update: its data, else its page (= src/lib/pages.ts).
export const updatedAt = (w: WidgetInfo): number => w.dataMtime ?? w.htmlMtime;

export type PagesApiDeps = {
  gate?: ChiefGate;
  pages: PinStore;
  agents: Pick<SessionStore, "load" | "exists" | "list">;
  // A store made with the keep option (server/index.ts): removeAgent leaves the pinned folders.
  widgets: Pick<WidgetStore, "info" | "list" | "remove" | "removeAgent">;
};

const NOT_UNDERSTOOD = { error: "The request was not understood." };
const NO_PAGE = { error: "No such page." };

const pinBody = z.object({ agentId: z.string(), widgetId: z.string() }).strict();
const patchBody = z.object({
  title: z.string().optional(),
  order: z.number().int().min(0).max(MAX_PAGES - 1).optional(),
}).strict().refine((b) => b.title !== undefined || b.order !== undefined);

// A worker's record: a lead, the fleet master and the Coordinator have no widgets.
const live = (rec: AgentRecord | null): rec is AgentRecord => rec !== null && !isPersistentKind(rec.kind);

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function registerPagesApi(app: FastifyInstance, d: PagesApiDeps): void {
  // No record and no record file (see the top of this file).
  const deleted = async (agentId: string, rec: AgentRecord | null): Promise<boolean> =>
    rec === null && !(await d.agents.exists(agentId));

  // A widget that cannot be read shows no widget; the other pages still answer.
  const view = async (p: PageRecord, rec: AgentRecord | null): Promise<PageView> => {
    let widget: WidgetInfo | null = null;
    try { widget = await d.widgets.info(p.agentId, p.widgetId); }
    catch (e) { console.warn(`[pages] the widget of page ${p.id} could not be read: ${errText(e)}`); }
    const agentGone = rec === null ? await deleted(p.agentId, rec) : !live(rec);
    return { ...p, agentGone, widget };
  };

  app.get("/api/pages", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const list = await d.pages.list();
    const views = await Promise.all(list.map(async (p): Promise<PageView> => {
      const rec = await d.agents.load(p.agentId);
      // The name of a live agent can change; a deleted agent, or a record that cannot be read,
      // keeps the last one.
      if (live(rec) && rec.label !== p.agentTitle) {
        await d.pages.setAgentTitle(p.agentId, rec.label);
        return view({ ...p, agentTitle: rec.label }, rec);
      }
      return view(p, rec);
    }));
    return { pages: views };
  });

  // The widgets that are not pinned, of each worker that is not deleted: newest update first.
  app.get("/api/pages/all", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const pinned = new Set((await d.pages.list()).map((p) => `${p.agentId}/${p.widgetId}`));
    const recs = (await d.agents.list()).filter(live);
    const lists = await Promise.all(recs.map(async (rec): Promise<OtherPage[]> => {
      let ws: WidgetInfo[] = [];
      try { ws = await d.widgets.list(rec.id); }
      catch (e) { console.warn(`[pages] the widgets of agent ${rec.id} could not be read: ${errText(e)}`); }
      return ws.filter((w) => !pinned.has(`${rec.id}/${w.id}`)).map((widget) => ({ agentId: rec.id, agentTitle: rec.label, widget }));
    }));
    const others = lists.flat().sort((a, b) =>
      updatedAt(b.widget) - updatedAt(a.widget) || a.agentTitle.localeCompare(b.agentTitle) || a.widget.title.localeCompare(b.widget.title));
    return { others };
  });

  app.post("/api/pages", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = pinBody.safeParse(req.body ?? {});
    if (!b.success || !isAgentId(b.data.agentId) || !isWidgetId(b.data.widgetId)) return reply.code(400).send(NOT_UNDERSTOOD);
    const { agentId, widgetId } = b.data;
    const rec = await d.agents.load(agentId);
    if (!live(rec)) return reply.code(404).send({ error: "No such agent." });
    const info = await d.widgets.info(agentId, widgetId);
    if (!info) return reply.code(404).send({ error: "No such widget." });
    const r = await d.pages.pin({ agentId, widgetId, title: info.title, agentTitle: rec.label, device: caller.device ?? "" });
    if (!r.ok) return reply.code(r.code).send({ error: r.error });
    return { page: { ...r.page, agentGone: false, widget: info } satisfies PageView };
  });

  app.patch<{ Params: { id: string } }>("/api/pages/:id", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = patchBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send(NOT_UNDERSTOOD);
    let title: string | undefined;
    if (b.data.title !== undefined) {
      const t = pageTitle(b.data.title);
      if (t === null) return reply.code(400).send({ error: NAME_ERR });
      title = t;
    }
    if (!PAGE_ID_RE.test(req.params.id)) return reply.code(404).send(NO_PAGE);
    const page = await d.pages.patch(req.params.id, { ...(title !== undefined ? { title } : {}), ...(b.data.order !== undefined ? { order: b.data.order } : {}) });
    if (!page) return reply.code(404).send(NO_PAGE);
    return { page: await view(page, await d.agents.load(page.agentId)) };
  });

  app.delete<{ Params: { id: string } }>("/api/pages/:id", async (req, reply) => {
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    if (!PAGE_ID_RE.test(req.params.id)) return reply.code(404).send(NO_PAGE);
    const page = await d.pages.get(req.params.id);
    if (!page) return reply.code(404).send(NO_PAGE);
    const gone = await deleted(page.agentId, await d.agents.load(page.agentId));
    if (!(await d.pages.unpin(page.id))) return reply.code(404).send(NO_PAGE);
    // The agent record is deleted: nothing else keeps this folder, so it goes with the page. Then
    // the agent's folder goes, but for the folders of its other pages (keep).
    if (gone) {
      try {
        await d.widgets.remove(page.agentId, page.widgetId);
        await d.widgets.removeAgent(page.agentId);
      } catch (e) {
        console.warn(`[pages] the widget folder of a deleted agent was not removed (${page.agentId}/${page.widgetId}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { ok: true };
  });
}
