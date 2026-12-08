// server/chief/queue/holdline.ts — the one line that a ticket's agent gets when the user puts the
// ticket on hold (Move to backlog) or brings it back (Back to the Queue); see backlog.ts. Best
// effort: no delivery slot and no retry. A line that does not go out is logged, and the move stays
// done. The line goes out under the item lock, as the Deliverer's lines do, so the lines of one
// ticket keep their order, and only while the ticket is still where the move put it (an answer
// right after a hold makes the hold line stale).
import { randomUUID } from "node:crypto";
import type { ComposerGate, InputResult } from "../../agents/composer.js";
import type { SessionStore } from "../../agents/store.js";
import type { MasterInbox } from "../../master/inbox.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { onHold } from "./backlog.js";
import type { QueueStore } from "./store.js";
import type { QueueItem } from "./types.js";

export type HoldMove = "hold" | "back";

export const holdLineText = (id: string): string =>
  `[queue ${id}] on hold: the user put this ticket on hold. Do not wait for it. Keep it open: the user answers it later. Go on with other work, or finish.`;
export const backLineText = (id: string): string => `[queue ${id}] back: the ticket is back in the Queue.`;

export type HoldLinesDeps = {
  store: Pick<QueueStore, "withItem" | "get">;
  agents: Pick<SessionStore, "load">;
  composer: Pick<ComposerGate, "inputInternal">;
  inbox: Pick<MasterInbox, "pushConsole">;
  log?: (s: string) => void;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const whyNot = (r: InputResult): string => ("reason" in r.body ? r.body.reason : "error" in r.body ? r.body.error : "");

// The ticket is still where the move put it.
const stillThere = (item: QueueItem, move: HoldMove): boolean => (move === "hold" ? onHold(item) : item.status === "open");

export class HoldLines {
  private readonly log: (s: string) => void;

  constructor(private d: HoldLinesDeps) {
    this.log = d.log ?? ((s) => console.warn(s));
  }

  // Never rejects.
  async send(id: string, move: HoldMove): Promise<void> {
    try {
      await this.d.store.withItem(id, () => this.sendLocked(id, move));
    } catch (e) {
      this.log(`[queue] ${id}: no ${move} line: ${errText(e)}`);
    }
  }

  private async sendLocked(id: string, move: HoldMove): Promise<void> {
    const item = await this.d.store.get(id);
    if (!item || !stillThere(item, move)) return;
    const text = move === "hold" ? holdLineText(id) : backLineText(id);
    // A fresh msgId each time: the gate and the inbox drop a msgId they saw.
    const msgId = `${id}-${move}-${randomUUID().slice(0, 8)}`;
    if (item.agentId === FLEET_MASTER_ID) {
      if (!(await this.d.agents.load(FLEET_MASTER_ID))) {
        this.log(`[queue] ${id}: no ${move} line: the fleet master has no record`);
        return;
      }
      // Pushed under the lock and not awaited: the line waits in the inbox until the master takes it.
      this.d.inbox.pushConsole(text, "tab", { msgId })
        .catch((e: unknown) => this.log(`[queue] ${id}: the ${move} line to the fleet master did not go out: ${errText(e)}`));
      return;
    }
    const rec = await this.d.agents.load(item.agentId);
    if (!rec || rec.closedAt !== undefined) {
      this.log(`[queue] ${id}: no ${move} line: ${item.agentId} is ${rec ? "closed" : "gone"}`);
      return;
    }
    // noResume: the line never starts a closed agent again (closed between the read and the paste).
    const r = await this.d.composer.inputInternal(item.agentId, { msgId, text }, { noResume: true });
    if (r.code !== 200) this.log(`[queue] ${id}: the ${move} line did not go to ${item.agentId}: ${r.code} ${whyNot(r)}`);
  }
}
