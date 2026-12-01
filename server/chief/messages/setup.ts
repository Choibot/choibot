// server/chief/messages/setup.ts — index.ts's one call for the messages between agents. With a
// chief core (the flag on; a misconfigured core too, whose routes answer 503) it registers the
// /api/messages routes and returns the deliverer, which the chief boot starts on an active core
// only (with the hourly purge). With no core (the flag off) it does nothing: no route (404), no
// deliverer, no timer.
import type { FastifyInstance } from "fastify";
import type { SessionStore } from "../../agents/store.js";
import { msgPartyOf } from "../access.js";
import type { ChiefCore } from "../boot.js";
import { registerMessagesApi } from "./api.js";
import { MessageDeliverer, type MessageDelivererDeps } from "./deliver.js";
import { oneLineTitle, type MsgSender } from "./lines.js";
import type { MessageStore } from "./store.js";

export type SetupMessagesDeps = Omit<MessageDelivererDeps, "store" | "agents" | "senderOf"> & {
  agents: Pick<SessionStore, "load" | "exists" | "list">;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// The sender of a message header. Never throws: a sender whose record is deleted or cannot be
// read is a worker named by its id (the header still names who wrote it).
export function makeSenderOf(agents: Pick<SessionStore, "load">): (from: string) => Promise<MsgSender> {
  return async (from) => {
    if (from === "user") return { kind: "user" };
    let rec = null;
    try {
      rec = await agents.load(from);
    } catch {
      rec = null;
    }
    if (!rec || rec.id !== from) return { kind: "worker", id: from, title: from };
    const party = msgPartyOf(rec);
    return { kind: party.kind === "user" ? "worker" : party.kind, id: from, title: oneLineTitle(rec.label ?? "") || from };
  };
}

const HOUR_MS = 3_600_000;

// The purge of the month files past their keep time: once now, then each hour (the timer does not
// keep the process up). A failed purge is logged; the next hour tries again. Returns the stop.
export function startMessagePurge(store: Pick<MessageStore, "purge">, o: { log?: (s: string) => void } = {}): () => void {
  const log = o.log ?? ((s: string) => console.warn(s));
  const run = (): void => {
    store.purge().catch((e: unknown) => log(`[msg] purge failed: ${errText(e)}`));
  };
  run();
  const timer = setInterval(run, HOUR_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

export function setupMessages(
  app: FastifyInstance, chief: Pick<ChiefCore, "gate" | "messages"> | undefined, d: SetupMessagesDeps,
): MessageDeliverer | undefined {
  if (!chief) return undefined;
  const deliverer = new MessageDeliverer({ ...d, store: chief.messages, senderOf: makeSenderOf(d.agents) });
  registerMessagesApi(app, {
    gate: chief.gate, store: chief.messages, agents: d.agents, deliverer,
    inboxFor: d.inboxFor, isLive: d.isLive, areaKnown: d.areaKnown,
    ...(d.now ? { now: d.now } : {}), ...(d.log ? { log: d.log } : {}),
  });
  return deliverer;
}
