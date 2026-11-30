"use client";
// src/components/CoordinatorPane.tsx — the Coordinator's thread. While it waits for the second
// sign-in (GET /api/coordinator: state "waits-sign-in"), the same card as a lead's is shown above
// the thread, with the in-place Approve. The card goes when the server says it waits no more.
import { useEffect, useState, type ComponentProps } from "react";
import { COORDINATOR_ID, fetchCoordinator, type CoordinatorView } from "../lib/coordinator";
import { AgentPane } from "./AgentPane";
import { WaitsForSignIn } from "./WaitsForSignIn";

const POLL_MS = 5000;

export function CoordinatorPane({ queue, onBack }: Pick<ComponentProps<typeof AgentPane>, "queue" | "onBack">) {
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
    <>
      {waits && <WaitsForSignIn who="The Coordinator" login={view?.waitsLogin === true} />}
      <AgentPane agentId={COORDINATOR_ID} label="Coordinator" idleText="Waiting for events" queue={queue} onBack={onBack} />
    </>
  );
}
