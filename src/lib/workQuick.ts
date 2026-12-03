// src/lib/workQuick.ts — pure parts of the quick view of a lead's work list (the panel on the right
// of the chat): its sizes, the person's choice in this browser, when it opens by itself, and when it
// shows.
import type { WorkView } from "../../server/chief/work/types";

// The panel is 360 px wide. The chat keeps at least 480 px; in a narrower pane the panel lies over
// the chat as a sheet.
export const QUICK_PX = 360;
export const CHAT_MIN_PX = 480;

// One stored choice for each lead.
export function quickKey(agentId: string): string {
  return `work.quick.${agentId}`;
}

// The stored choice: "1" open, "0" closed, else none (null). `storage` null: the browser blocks storage.
export function readQuickChoice(storage: Pick<Storage, "getItem"> | null, agentId: string): boolean | null {
  try {
    const v = storage?.getItem(quickKey(agentId));
    return v === "1" ? true : v === "0" ? false : null;
  } catch { return null; }
}

export function writeQuickOpen(storage: Pick<Storage, "setItem"> | null, agentId: string, open: boolean): void {
  try { storage?.setItem(quickKey(agentId), open ? "1" : "0"); } catch { /* storage is blocked or full */ }
}

// Beside the chat when the pane body has room for both, else over the chat.
export function quickMode(bodyWidth: number): "side" | "sheet" {
  return bodyWidth >= CHAT_MIN_PX + QUICK_PX ? "side" : "sheet";
}

// The list has an item that is not done and not dropped. An answer to sort is not an item yet.
export function hasOpenWork(v: WorkView | null): boolean {
  return v !== null && v.waits.length + v.work.length + v.next.length > 0;
}

// The open work that a pane saw. "own": in a list that the pane read itself; this stays, so the panel
// does not close by itself when the last item ends. "old": only in the remembered list of an earlier
// pane; the first answer with no work takes it back.
export type SeenWork = "own" | "old" | null;
export function seenWork(prev: SeenWork, now: { work: boolean; remembered: boolean }): SeenWork {
  if (now.work) return now.remembered ? "old" : "own";
  return prev === "own" ? "own" : null;
}

// Open or not: the person's choice, else open by itself for a lead with work, but only beside the
// chat, never over it (a window that becomes wide enough opens it too). `width`: the pane body, null while it is not known.
export function quickOpen(o: { choice: boolean | null; work: boolean; width: number | null }): boolean {
  return o.choice ?? (o.work && o.width !== null && quickMode(o.width) === "side");
}

// The button shows for a lead (it has a work list) on a wide screen.
export function quickControl(o: { work: boolean; phone: boolean }): boolean {
  return o.work && !o.phone;
}

// The panel shows on the Chat tab only, when it is open.
export function quickPanel(o: { work: boolean; phone: boolean; tab: "chat" | "work"; open: boolean }): boolean {
  return quickControl(o) && o.tab === "chat" && o.open;
}
