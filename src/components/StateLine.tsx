// src/components/StateLine.tsx — the small state line under an action: a pulse while it waits
// (or a dot), the state in a few words, and the quiet actions as text links on the same line
// ("Waiting for your code · New link · Cancel"). One part for every set-up step that waits.
"use client";
import type { ReactNode } from "react";
import { Dot } from "./settings/kit";
import s from "./StateLine.module.css";

export type LineAct = { label: string; onClick?: () => void; href?: string; disabled?: boolean };

// `wait`: a pulse (the step waits for the person or for a check). `tone`: a dot instead.
// No text and no pulse or dot: the line is only its quiet actions, and the first has no "·".
export function StateLine({ wait = false, tone, text, acts = [] }: { wait?: boolean; tone?: string; text?: ReactNode; acts?: LineAct[] }) {
  const said = text !== undefined && text !== null && text !== "" && text !== false;
  const mark = wait || !!tone;
  return (
    <p className={s.line} data-part="state-line">
      {wait ? <i className={s.pulse} aria-hidden /> : tone ? <Dot tone={tone} /> : null}
      {(said || mark) && <span role="status">{text}</span>}
      {acts.map((a, i) => (
        <span key={a.label} className={s.pair}>
          {(i > 0 || said || mark) && <span className={s.sep} aria-hidden>·</span>}
          {a.href
            ? <a className={s.act} href={a.href} target="_blank" rel="noopener noreferrer">{a.label}</a>
            : <button type="button" className={s.act} disabled={a.disabled} onClick={a.onClick}>{a.label}</button>}
        </span>
      ))}
    </p>
  );
}
