// src/lib/workQuick.ts — pure parts of the quick view of a lead's work list (the panel on the right
// of the chat): its sizes, whether it starts open in this browser, and when it shows.

// The panel is 360 px wide. The chat keeps at least 480 px; in a narrower pane the panel lies over
// the chat as a sheet.
export const QUICK_PX = 360;
export const CHAT_MIN_PX = 480;

// One stored choice for each lead.
export function quickKey(agentId: string): string {
  return `work.quick.${agentId}`;
}

// The stored choice: open only on "1". `storage` null: the browser blocks storage.
export function readQuickOpen(storage: Pick<Storage, "getItem"> | null, agentId: string): boolean {
  try { return storage?.getItem(quickKey(agentId)) === "1"; } catch { return false; }
}

export function writeQuickOpen(storage: Pick<Storage, "setItem"> | null, agentId: string, open: boolean): void {
  try { storage?.setItem(quickKey(agentId), open ? "1" : "0"); } catch { /* storage is blocked or full */ }
}

// Beside the chat when the pane body has room for both, else over the chat.
export function quickMode(bodyWidth: number): "side" | "sheet" {
  return bodyWidth >= CHAT_MIN_PX + QUICK_PX ? "side" : "sheet";
}

// The button shows for a lead (it has a work list) on a wide screen.
export function quickControl(o: { work: boolean; phone: boolean }): boolean {
  return o.work && !o.phone;
}

// The panel shows on the Chat tab only, when the choice is open.
export function quickPanel(o: { work: boolean; phone: boolean; tab: "chat" | "work"; open: boolean }): boolean {
  return quickControl(o) && o.tab === "chat" && o.open;
}
