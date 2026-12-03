// src/components/ComposerCommands.tsx — the commands that fit the text of the message box, above the
// box (lib/composerCommands). The focus stays in the text area (a phone's keyboard stays open): it says
// which row is marked, and the keys are its own (components/Composer.tsx).
"use client";
import type { ComposerCommand } from "../lib/composerCommands";
import s from "./ComposerCommands.module.css";

export const rowId = (listId: string, index: number): string => `${listId}-${index}`;

export function CommandList({ id, rows, index, onPick, onIndex }: {
  id: string; rows: readonly ComposerCommand[]; index: number; onPick: (c: ComposerCommand) => void; onIndex: (index: number) => void;
}) {
  return (
    <div id={id} className={s.list} role="listbox" aria-label="Commands" onMouseDown={(e) => e.preventDefault()}>
      {rows.map((c, i) => (
        // A move of the pointer marks a row, not the list that opens under it.
        <div key={c.name} id={rowId(id, i)} className={s.row} role="option" aria-selected={i === index} onMouseMove={() => onIndex(i)} onClick={() => onPick(c)}>
          <span className={s.name}>{c.name}</span><span className={s.what}>{c.what}</span>
        </div>
      ))}
    </div>
  );
}
