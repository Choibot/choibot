// src/lib/useEvents.ts
"use client";
import { useEffect, useRef } from "react";
import type { QueueItem } from "../../server/chief/queue/types";
import { openEventStream } from "./sse";
import type { BgTask } from "./bgWork";

export type ConsoleEvent =
  | { type: "service-status"; serviceId: string; status: "stopped" | "running" | "crashed"; restartCount?: number; lastExitCode?: number | null; autoRestartDisabled?: boolean }
  | { type: "cron-run"; name: string; ok: boolean; summary: string }
  // Mirror AgentEvent, AgentTurnEndEvent and AgentHookEvent in server/events.ts.
  | { type: "agent-status"; agentId: string; status: "running" | "idle" | "done" | "error"; bg?: BgTask[] }
  | { type: "agent-bg"; agentId: string; bg: BgTask[] }
  | { type: "agent-error"; agentId: string; message: string }
  | { type: "agent-notify"; agentId: string; level: "info" | "attention" | "error"; text: string }
  | { type: "agent-reopened"; agentId: string }
  | { type: "agent-closed"; agentId: string }
  | { type: "agent-renamed"; agentId: string; label: string }
  // The agent has another model: the word that the page shows.
  | { type: "agent-model"; agentId: string; model: string }
  | { type: "agent-turn-end"; agentId: string; lastMessage: string }
  | { type: "agent-slept"; agentId: string; at: number | null }
  | { type: "agent-hook"; agentId: string; event: string; source?: string }
  // Mirrors AgentPromptEvent in server/events.ts. A terminal dialog appeared,
  // changed (new rev) or went away (kind null, rev ""). The event has no screen
  // text: the card then reads GET /api/agents/:id/prompt.
  | { type: "agent-prompt"; agentId: string; kind: "folder-trust" | "login-method" | "picker" | "unknown" | null; rev: string }
  // Mirrors BrainEvent in server/events.ts.
  | { type: "brain"; updatedAt: number; proposed: boolean }
  // Mirrors QueueEvent in server/events.ts (type-only import of the item).
  | { type: "queue"; item: QueueItem }
  // Mirrors RemindersEvent in server/events.ts: reminders.json changed.
  | { type: "reminders" }
  // Mirrors WorkEvent in server/events.ts: the work list of a lead area changed.
  | { type: "work"; area: string }
  // Mirrors TourEvent in server/events.ts: the rooms of the tour changed (lib/useRooms reads them).
  | { type: "tour" }
  // Mirrors LeadsEvent in server/events.ts: a lead was removed or brought back.
  | { type: "leads-changed" }
  // Mirrors BacklogEvent in server/events.ts: the user's ideas in the Backlog changed.
  | { type: "backlog" }
  // Mirrors WorkGoalsEvent in server/events.ts: the goals of the user changed (the Work page).
  | { type: "work-goals" }
  // Mirrors WorkKindsEvent in server/events.ts: the added kinds changed (the Work page).
  | { type: "work-kinds" };

export type EventListener = { event: (e: ConsoleEvent) => void; open: () => void };

function safely(fn: () => void): void {
  try { fn(); } catch (e) { console.error(e); }
}

// One stream of /api/events for all the listeners of a page. Over HTTP/1.1 a browser holds at most
// 6 connections to one host: a stream for each hook took them all, and every other request of the
// page (a write too) waited. The stream opens with the first listener and closes with the last.
// A listener that comes when the stream is already open gets its `open` at once: it would have
// had it from a stream of its own. A listener that throws does not stop the others.
export function eventHub(open: typeof openEventStream = openEventStream) {
  const listeners = new Set<EventListener>();
  let stream: { close: () => void } | null = null;
  let live = false;
  const say = (e: ConsoleEvent): void => { for (const x of [...listeners]) if (listeners.has(x)) safely(() => x.event(e)); };
  return {
    // An event that this page knows first (the answer to its own request), for each listener.
    say,
    add(l: EventListener): () => void {
      listeners.add(l);
      if (!stream) {
        // A fetch reader in place of EventSource (src/lib/sse.ts): it sends the paired device's token.
        stream = open("/api/events", {
          open: () => {
            live = true;
            for (const x of [...listeners]) if (listeners.has(x)) safely(x.open);
          },
          event: (data) => {
            let e: ConsoleEvent;
            try { e = JSON.parse(data) as ConsoleEvent; } catch { return; }
            say(e);
          },
        });
      } else if (live) {
        queueMicrotask(() => { if (listeners.has(l)) safely(l.open); });
      }
      return () => {
        if (!listeners.delete(l) || listeners.size || !stream) return;
        stream.close();
        stream = null;
        live = false;
      };
    },
    size: () => listeners.size,
  };
}

const hub = eventHub();
export const sayEvent = hub.say;

// `enabled` false adds no listener (a view that is off must not hold a stream).
// `onOpen` fires when the stream opens, including each automatic reconnect.
export function useEvents(onEvent: (e: ConsoleEvent) => void, enabled = true, onOpen?: () => void) {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const open = useRef(onOpen);
  open.current = onOpen;
  useEffect(() => {
    if (!enabled) return;
    return hub.add({ event: (e) => cb.current(e), open: () => open.current?.() });
  }, [enabled]);
}
