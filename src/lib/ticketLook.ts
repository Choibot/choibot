// src/lib/ticketLook.ts — the colour of a Queue ticket: the tone of its kind (its tag in the pane's
// head, its mark in the list: QueueView), and the Work item that the ticket belongs to (its Work
// kind tag). The word of the kind always shows next to its colour.
"use client";
import { useMemo } from "react";
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import type { KindRef, OwnKind } from "../../server/chief/work/types"; // type-only
import { isNotice } from "../../server/chief/queue/notice";
import { useAllWork } from "./useAllWork";

export type KindTone = "choice" | "question" | "pr" | "preview" | "site" | "doc" | "console";

/** The colour of a ticket's kind (globals.css --q-*). The console's own tickets and a notice are grey. */
export function kindTone(i: QueueItem): KindTone {
  if (isNotice(i) || i.kind === "deploy" || i.kind === "limit" || i.kind === "service") return "console";
  return i.kind;
}

export type TicketWork = { kind: KindRef; kinds: readonly OwnKind[] };

/** The Work kind of each ticket that a Work item links to (GET /api/work). */
export function useTicketWork(): ReadonlyMap<string, TicketWork> {
  const { all } = useAllWork(true);
  return useMemo(() => {
    const m = new Map<string, TicketWork>();
    const kinds = all?.kinds ?? [];
    for (const v of all?.areas ?? []) {
      for (const r of [...v.waits, ...v.work, ...v.next]) {
        const kind = r.kind;
        if (kind) for (const t of r.links.tickets) if (!m.has(t.id)) m.set(t.id, { kind, kinds });
      }
    }
    return m;
  }, [all]);
}
