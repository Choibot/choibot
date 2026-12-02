// src/components/setup/StepHead.tsx — a part of a step card can change the head of its card (the
// title and its one line) while the part shows, in place: no new box. The card (Stage StageCard,
// SetupList StepRow) holds the head and gives the setter; the part says its head with useStepHead.
// Example: "Connect GitHub" becomes "Keep the code on your server" after a press on that link.
"use client";
import { createContext, useContext, useEffect } from "react";

// `why`: null shows no line under the title.
export type StepHeadView = { title: string; why: string | null };

const Head = createContext<(h: StepHeadView | null) => void>(() => {});
export const StepHeadProvider = Head.Provider;

// `head`: the head while this part shows; null keeps the head of the step.
export function useStepHead(head: StepHeadView | null): void {
  const set = useContext(Head);
  const on = head !== null;
  const title = head?.title ?? "";
  const why = head?.why ?? null;
  useEffect(() => {
    if (!on) return;
    set({ title, why });
    return () => set(null);
  }, [set, on, title, why]);
}
