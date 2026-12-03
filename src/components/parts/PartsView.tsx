// src/components/parts/PartsView.tsx — a parts widget drawn by the console (look B): the grid of the
// file's columns, one cell per part (a card on a page, a bare part in the strip box), and the fixed
// lines of a wrong file and of a wrong part. There is no agent HTML and no iframe: the layout is the
// checked parts.json (server/widgets/parts), the values come from data.json and its history.
// Two boundaries keep an error inside: one per part (PartBoundary), one for the widget (PartsBoundary,
// set by the frame around this view). The widget line (a wrong file, the widget boundary) is in the
// view's root, so it has the room of the parts: the strip box's padding, or none on a page.
// useNow is also the clock of the frame head's age (WidgetFrame).
"use client";
import { Component, useEffect, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { NOT_SHOWN, PART_NOT_SHOWN, type CheckedParts, type PartSlot } from "../../../server/widgets/parts";
import { narrowSpans } from "../../lib/parts";
import type { ActCtx } from "../../lib/partsActions";
import type { HistoryEntry } from "../../lib/widgets";
import { useActions } from "./Actions";
import { PartBody } from "./Parts";
import s from "./parts.module.css";

// A fixed line; the problem (for the agent's owner) is its tooltip.
function Note({ text, problem }: { text: string; problem?: string }): ReactElement {
  return <p className={s.note} title={problem}>{text}</p>;
}
// The root of the view: cards on a page, bare parts in the strip box.
const rootClass = (cards: boolean): string => `${s.root} ${cards ? s.cards : s.bare}`;
// The widget line in the view's root.
function WidgetNote({ cards, problem }: { cards: boolean; problem?: string }): ReactElement {
  return <div className={rootClass(cards)}><Note text={NOT_SHOWN} problem={problem} /></div>;
}

// ---- boundaries ----

type Failed = { failed: boolean };
type WidgetProps = { children: ReactNode; resetKey: string; cards: boolean };
type PartProps = { children: ReactNode; watch: readonly unknown[] };

// The widget's boundary. After an error it shows the widget line until resetKey changes.
export class PartsBoundary extends Component<WidgetProps, Failed> {
  state: Failed = { failed: false };
  static getDerivedStateFromError(): Failed {
    return { failed: true };
  }
  componentDidUpdate(prev: WidgetProps): void {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }
  render(): ReactNode {
    return this.state.failed ? <WidgetNote cards={this.props.cards} /> : this.props.children;
  }
}

// One part's boundary. After an error it shows the part line until one of the watched values changes
// (the part, data.json, the history). The clock is not watched: a tick alone draws nothing new.
export class PartBoundary extends Component<PartProps, Failed> {
  state: Failed = { failed: false };
  static getDerivedStateFromError(): Failed {
    return { failed: true };
  }
  componentDidUpdate(prev: PartProps): void {
    const next = this.props.watch;
    const same = prev.watch.length === next.length && prev.watch.every((v, i) => Object.is(v, next[i]));
    if (this.state.failed && !same) this.setState({ failed: false });
  }
  render(): ReactNode {
    return this.state.failed ? <Note text={PART_NOT_SHOWN} /> : this.props.children;
  }
}

// ---- the clock ----

// True when a part shows an age: only then the view draws again each second.
function showsAge(slots: PartSlot[]): boolean {
  return slots.some((slot) => {
    if (!slot.ok) return false;
    const part = slot.part;
    if (part.type === "stats") return part.items.some((item) => item.format === "age");
    if (part.type === "table") return part.columns.some((col) => col.format === "age");
    if (part.type === "kv") return (part.items ?? []).some((item) => item.format === "age");
    return false;
  });
}

// The time of this draw. A given time is fixed (tests); else the clock, and a draw each second while `ticks`.
export function useNow(fixed: number | undefined, ticks: boolean): number {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (fixed !== undefined || !ticks) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [fixed, ticks]);
  return fixed ?? Date.now();
}

// ---- the view ----

// act: the agent and the send of the action parts; with none, their controls are off. One controller per view.
export function PartsView(p: { parts: CheckedParts; data: unknown; history: HistoryEntry[]; cards: boolean; now?: number; act?: ActCtx }): ReactElement {
  const now = useNow(p.now, p.parts.ok && showsAge(p.parts.parts));
  const act = useActions(p.act);
  if (!p.parts.ok) return <WidgetNote cards={p.cards} problem={p.parts.problem} />;
  const { columns, parts } = p.parts;
  const narrow = narrowSpans(parts);
  const ctx = { data: p.data, history: p.history, now, act };
  return (
    <div className={rootClass(p.cards)}>
      <div className={s.grid} style={{ "--cols": columns } as CSSProperties}>
        {parts.map((slot, i) => {
          const span = Math.min(slot.ok ? slot.part.span ?? 1 : slot.span, columns);
          return (
            <div key={i} className={p.cards ? `${s.cell} ${s.card}` : s.cell} data-part="" style={{ "--span": span, "--nspan": narrow[i] } as CSSProperties}>
              {slot.ok ? (
                <PartBoundary watch={[slot, p.data, p.history]}>
                  <PartBody part={slot.part} ctx={ctx} slot={i} />
                </PartBoundary>
              ) : (
                <Note text={PART_NOT_SHOWN} problem={slot.problem} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
