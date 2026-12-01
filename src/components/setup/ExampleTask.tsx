// src/components/setup/ExampleTask.tsx — the first task of the tour: one example, shown in full,
// with "Send" and "Write my own". It shows in the lead's view above its message box and on the
// stage card of the step "agent", while the next-step line is in its "first-task" phase for this
// lead. "Send" queues the whole example for the lead (the composer's queue: the same route and
// retries as a typed message). "Write my own" puts the cursor in the lead's message box.
"use client";
import { useState } from "react";
import { composer } from "../../lib/composer";
import { cx as k } from "../settings/kit";
import { useNextStep } from "./NextStepLine";
import s from "./ExampleTask.module.css";

export const EXAMPLE_TITLE = "Try this first task";
const SEND_FAILED = "Could not send. Try again.";

// The lead of the first-task phase, and the example to send; null when the card does not show.
export function useExampleTask(area?: string): { area: string; example: string } | null {
  const { line } = useNextStep();
  if (!line || line.phase !== "first-task" || !line.example || line.target.kind !== "lead") return null;
  if (area !== undefined && line.target.area !== area) return null;
  return { area: line.target.area, example: line.example };
}

// The leads whose card is done, for the page session: a remount (the hop from the stage card to
// the lead's view, a return to the lead) never shows a sent card again, so the task is not sent
// twice. Module state, on purpose: it survives the components.
const done = new Set<string>();
export const exampleDone = (area: string): boolean => done.has(area);
export const forgetExampleTasks = (): void => { done.clear(); };

// Queue the example for the lead (the composer's path), mark it done, then ask for a re-read.
// False when it could not be queued: the card stays.
export function sendExample(area: string, example: string, then: { refresh?: () => void; go?: () => void } = {}): boolean {
  if (done.has(area)) return true;
  if (!composer().add(`lead-${area}`, example)) return false;
  done.add(area);
  then.refresh?.();
  then.go?.();
  return true;
}

// The box of the lead's view may not be there yet (the view just opened): look for a short while.
function focusBox(tries = 20): void {
  const box = document.querySelector<HTMLTextAreaElement>("[data-composer] textarea");
  if (box) box.focus();
  else if (tries > 0) requestAnimationFrame(() => focusBox(tries - 1));
}

export function ExampleTask({ area, onWriteOwn, onSent }: { area?: string; onWriteOwn?: () => void; onSent?: () => void }) {
  const task = useExampleTask(area);
  const { refresh } = useNextStep();
  const [, bump] = useState(0);
  const [error, setError] = useState(false);
  if (!task || exampleDone(task.area)) return null;
  const send = () => {
    if (!sendExample(task.area, task.example, { refresh, go: onSent })) { setError(true); return; }
    setError(false);
    bump((n) => n + 1);
  };
  const own = () => {
    done.add(task.area);
    bump((n) => n + 1);
    onWriteOwn?.();
    focusBox();
  };
  return (
    <section className={s.card} data-box="" aria-label={EXAMPLE_TITLE} data-example-task="">
      <h4 className={s.title}>{EXAMPLE_TITLE}</h4>
      <p className={s.text}>{task.example}</p>
      {error && <p className={s.error} role="alert">{SEND_FAILED}</p>}
      <div className={s.acts}>
        <button type="button" className={`${k.btn} ${k.primary}`} onClick={send}>Send</button>
        <button type="button" className={`${k.btn} ${k.quiet}`} onClick={own}>Write my own</button>
      </div>
    </section>
  );
}
