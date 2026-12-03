// src/lib/modelPick.ts — the model control of an agent (components/ModelPick.tsx): who has it, all
// its texts, the place of its menu, and the word that the page shows while the server answers.
// Pure: no React and no request.
import { AGENT_MODELS, modelWord as familyOf, type AgentModel } from "../../server/agents/models";
import { modelName } from "../../server/cron/form";
import { modelWord, type AgentSession } from "./agents";
import { COORDINATOR_ID } from "./coordinator";
import type { ConsoleEvent } from "./useEvents";

// The facts of one agent for its control. `fixed`: its model does not change here (a Codex agent,
// the Coordinator, a closed agent, a removed lead).
export type PickAgent = { id: string; fixed: boolean; status: string; waits: boolean; persistent: boolean; terminal: boolean };
export type PickRecord = Partial<Pick<AgentSession, "runtime" | "closedAt" | "waitsLogin">> & { removedAt?: number };

const isFixed = (id: string, r: PickRecord): boolean =>
  id === COORDINATOR_ID || (r.runtime ?? "claude") !== "claude" || r.closedAt !== undefined || r.removedAt !== undefined;

// An open chat. `headless` null: its host is not known yet. `record`: {} until it is read (the server
// refuses a press that comes before that).
export const panePick = ({ id, status, worker, headless, record }: {
  id: string; status: string; worker: boolean; headless: boolean | null; record: PickRecord;
}): PickAgent =>
  ({ id, fixed: isFixed(id, record), status, waits: !!record.waitsLogin, persistent: !worker, terminal: headless === false });

// `word`: the model that the page shows. The server asks for the paired user too.
export const canPickModel = (a: PickAgent, word: string | undefined, paired: boolean): boolean => paired && !!word && !a.fixed;

// The head line of the menu: when the change starts.
export const MODEL_NOW = "Model";
export const MODEL_NEXT_MESSAGE = "Model from the next message";
export const MODEL_NEXT_START = "Model from the next start";
export function modelHead(a: PickAgent): string {
  if (a.waits || a.status === "done" || a.status === "error") return MODEL_NEXT_START;
  // A lead and the fleet master with a terminal start again when their turn ends.
  return a.persistent && a.terminal && a.status === "running" ? MODEL_NEXT_MESSAGE : MODEL_NOW;
}

// The rows of the menu. A full model name ("claude-opus-4-8") has its check at its word.
export type ModelRow = { id: AgentModel; label: string; current: boolean };
export const modelRows = (word: string | undefined): ModelRow[] =>
  AGENT_MODELS.map((id) => ({ id, label: modelName(id), current: !!word && familyOf(word) === id }));

// The word on the button, and its name for a screen reader.
export const shownModel = (word: string): string => modelName(modelWord(word) ?? "");
export const pickName = (agent: string | undefined, word: string): string => `Model of ${agent || "this agent"}: ${shownModel(word)}`;

// The place of the menu in the window (position: fixed): above its button, right edges together, and
// 12 px from each edge of the window.
const EDGE = 12;
export const menuPlace = (btn: { right: number; top: number }, size: { w: number; h: number }, winW: number, gap: number): { left: number; top: number } =>
  ({ left: Math.max(EDGE, Math.min(btn.right, winW - EDGE) - size.w), top: Math.max(EDGE, btn.top - gap - size.h) });

// The line of a refused change stays this long in the message box.
export const REFUSED_MS = 5000;

// The word of an agent after a press, until the server answers: the button and the status
// line show the new model at once. A refusal takes it away: the old word is back. A good
// answer tells the page (`say`), so the lists take the word also with no event stream; the press
// then holds a little longer, so that a read that was on its way does not bring the old word back.
// Of two presses the last one counts.
export const PICK_HOLD_MS = 2000;
export function modelPicks(ask: (id: string, model: AgentModel) => Promise<string | null>, say: (e: ConsoleEvent) => void) {
  const held = new Map<string, { word: AgentModel }>();
  const listeners = new Set<() => void>();
  const tell = () => { for (const l of [...listeners]) l(); };
  const drop = (id: string, mine: object) => { if (held.get(id) === mine) { held.delete(id); tell(); } };
  return {
    word: (id: string): AgentModel | undefined => held.get(id)?.word,
    subscribe(l: () => void): () => void { listeners.add(l); return () => { listeners.delete(l); }; },
    // Null: the agent has the model, or a later press counts. Else the line for the user.
    async pick(id: string, model: AgentModel): Promise<string | null> {
      const mine = { word: model };
      held.set(id, mine);
      tell();
      const no = await ask(id, model);
      if (no === null) {
        say({ type: "agent-model", agentId: id, model });
        setTimeout(() => drop(id, mine), PICK_HOLD_MS);
        return null;
      }
      const last = held.get(id) === mine;
      drop(id, mine);
      return last ? no : null;
    },
  };
}
