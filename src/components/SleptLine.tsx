"use client";
// src/components/SleptLine.tsx — a local edition only: one line under the header of an agent that
// was at work when the computer slept (server/wake.ts). A turn that was in the middle of an
// answer can end with a network error at wake; the person sends "go on". No button: the first
// version sends nothing by itself. The line goes at the agent's next turn start.
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchAgent } from "../lib/agents";
import { useEdition } from "../lib/edition";
import { useEvents } from "../lib/useEvents";
import s from "./LoginLimitLine.module.css";

export function SleptLine({ agentId }: { agentId: string }) {
  const local = useEdition() !== "server";
  const [slept, setSlept] = useState<number | null>(null);
  // The answer of an older read must not set the mark of another agent.
  const asked = useRef(agentId);

  const load = useCallback(() => {
    const id = agentId;
    asked.current = id;
    void fetchAgent(id).then((a) => { if (asked.current === id) setSlept(a.slept ?? null); }).catch(() => {});
  }, [agentId]);

  useEffect(() => {
    setSlept(null);
    if (local) load();
  }, [local, load]);

  // The stream breaks while the computer sleeps: at each new start of it the mark is read again.
  useEvents((e) => {
    if (e.type === "agent-slept" && e.agentId === agentId) setSlept(e.at);
  }, local, load);

  if (!local || slept === null) return null;
  return (
    <div className={s.line} role="status">
      <span className={s.text}>
        <span className={s.dot} aria-hidden />
        <span>This computer slept.</span>
        <span className={s.quiet}>If the agent stopped, send “go on”.</span>
      </span>
    </div>
  );
}
