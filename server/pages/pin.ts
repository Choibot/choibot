// server/pages/pin.ts — the two steps of a pin ticket (server/chief/queue). An agent asks the person
// to keep one of its own widgets as a page; only the person's Pin in the console keeps it.
//
// Both steps fail closed. A pin list that cannot be read throws, and the caller then makes no
// ticket and commits no answer. An agent record that cannot be read does not throw: load answers
// null for it. The ask then gets a reason (no ticket). The Pin checks the record file: with no file
// the agent is deleted (409); a file that is there but cannot be read is not a deleted agent, and
// the Pin throws (no answer).
import { isPersistentKind, type AgentRecord, type SessionStore } from "../agents/store.js";
import { AGENT_GONE } from "../widgets/api.js";
import type { WidgetStore } from "../widgets/store.js";
import { ALREADY_PAGE, type PinStore } from "./store.js";

export { ALREADY_PAGE };
export const NO_WIDGET = (widgetId: string): string => `no widget "${widgetId}" in your widget folder`;
const NO_SUCH_WIDGET = "No such widget.";

export type PinDeps = {
  agents: Pick<SessionStore, "load" | "exists">;
  widgets: Pick<WidgetStore, "info">;
  pages: Pick<PinStore, "isPinned" | "pin">;
};

// A worker's record: a lead, the fleet master and the Coordinator have no widgets.
const live = (rec: AgentRecord | null): rec is AgentRecord => rec !== null && !isPersistentKind(rec.kind);

// When the ticket is made: why the agent cannot ask to keep this widget as a page, or null.
export const pinAskCheck = (d: PinDeps) => async (agentId: string, widgetId: string): Promise<string | null> => {
  if (!live(await d.agents.load(agentId))) return NO_WIDGET(widgetId);
  if (!(await d.widgets.info(agentId, widgetId))) return NO_WIDGET(widgetId);
  if (await d.pages.isPinned(agentId, widgetId)) return ALREADY_PAGE;
  return null;
};

// When the person taps Pin: keep the widget as a page, as the Pin of the widget strip does
// (server/pages/api.ts). A page that exists already counts as pinned.
export const pinAnswer = (d: PinDeps) => async (agentId: string, widgetId: string, device: string):
  Promise<{ ok: true } | { ok: false; code: number; error: string }> => {
  const rec = await d.agents.load(agentId);
  if (rec === null) {
    if (!(await d.agents.exists(agentId))) return { ok: false, code: 409, error: AGENT_GONE };
    throw new Error(`the record of agent ${agentId} cannot be read`);
  }
  if (!live(rec)) return { ok: false, code: 404, error: NO_SUCH_WIDGET };
  const info = await d.widgets.info(agentId, widgetId);
  if (!info) return { ok: false, code: 404, error: NO_SUCH_WIDGET };
  const r = await d.pages.pin({ agentId, widgetId, title: info.title, agentTitle: rec.label, device });
  return r.ok ? { ok: true } : { ok: false, code: r.code, error: r.error };
};
