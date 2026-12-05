"use client";
// src/components/CoordinatorPane.tsx — the Coordinator's thread. While it waits for the second
// sign-in (GET /api/coordinator: state "waits-sign-in"), the same card as a lead's is shown above
// the thread, with the in-place Approve. The card goes when the server says it waits no more.
import { useEffect, useState, type ComponentProps } from "react";
import { COORDINATOR_ID, fetchCoordinator, type CoordinatorView } from "../lib/coordinator";
import { AgentPane } from "./AgentPane";
import { WaitsForSignIn } from "./WaitsForSignIn";
import s from "./CoordinatorPane.module.css";
import { StoppedLine } from "./StoppedLine";

const POLL_MS = 5000;

// The pane's `headless` from the view's host: null until it is read; an older server has no host: a terminal.
export const coordinatorHeadless = (v: { host?: "headless" | "terminal" } | null): boolean | null => (v ? v.host === "headless" : null);

// onSettings: open Settings at a section (the way back to terminals, for an agent that stopped).
export function CoordinatorPane({ queue, onBack, onSettings }: Pick<ComponentProps<typeof AgentPane>, "queue" | "onBack"> & { onSettings?: (section: string) => void }) {
  const [view, setView] = useState<CoordinatorView | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => { void fetchCoordinator().then((v) => { if (live) setView(v); }).catch(() => {}); };
    load();
    const tick = setInterval(load, POLL_MS);
    return () => { live = false; clearInterval(tick); };
  }, []);
  const waits = view?.state === "waits-sign-in";
  return (
    <div className={s.col}>
      {waits && <WaitsForSignIn who="The Coordinator" login={view?.waitsLogin === true} />}
      {view?.stopped && <StoppedLine id={COORDINATOR_ID} stopped={view.stopped} onSettings={onSettings} />}
      <AgentPane agentId={COORDINATOR_ID} label="Coordinator" idleText="Waiting for events" queue={queue} onBack={onBack}
        headless={coordinatorHeadless(view)} leadHost={{}} />
    </div>
  );
}
