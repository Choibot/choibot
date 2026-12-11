// src/components/WorkQuick.tsx — the frame of the quick view of a lead's work list: a panel on the
// right of the chat (or a sheet over it in a narrow pane) with a head row, a body slot and a dim layer.
// The head is the word "Work" and the close button: no count and no wait words (the first card says it).
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { CloseIcon } from "./SideIcons";
import s from "./WorkQuick.module.css";

export type QuickClose = "escape" | "button" | "dim";

export function WorkQuick({ open, mode, animate, onClose, panelRef, children }: {
  open: boolean; mode: "side" | "sheet"; animate: boolean;
  onClose: (how: QuickClose) => void; panelRef: RefObject<HTMLElement | null>; children: ReactNode;
}) {
  // Escape closes the panel only when it comes from inside it and no inner field took it first.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape" && !e.defaultPrevented) { e.stopPropagation(); onClose("escape"); }
  };
  return (
    <div className={s.quick} data-mode={mode} data-open={open ? "" : undefined} data-animate={animate ? "" : undefined}>
      {mode === "sheet" && <div className={s.dim} aria-hidden="true" onClick={() => onClose("dim")} />}
      <aside
        className={s.panel} role="complementary" aria-label="Quick view of the work list" tabIndex={-1}
        inert={!open || undefined} ref={panelRef} onKeyDown={onKeyDown}
      >
        <div className={s.head}>
          <span className={s.title}>Work</span>
          <button type="button" className={s.close} aria-label="Close the quick view" onClick={() => onClose("button")}>
            <CloseIcon />
          </button>
        </div>
        <div className={s.body}>{children}</div>
      </aside>
    </div>
  );
}
