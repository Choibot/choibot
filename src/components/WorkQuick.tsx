// src/components/WorkQuick.tsx — the frame of the quick view of a lead's work list: a panel on the
// right of the chat (or a sheet over it in a narrow pane) with a head row, a body slot and a dim layer.
// The head is the word "Work" and the close button: no count and no wait words (the first card says it).
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { CloseIcon } from "./SideIcons";
import s from "./WorkQuick.module.css";

export type QuickClose = "escape" | "button" | "dim";

// `title`, `label` (the region's name) and `closeLabel` default to the Work panel's words; the
// sub-agents panel uses the same frame with its own.
export function WorkQuick({ open, mode, animate, onClose, panelRef, children, title = "Work", label = "Quick view of the work list", closeLabel = "Close the quick view" }: {
  open: boolean; mode: "side" | "sheet"; animate: boolean; title?: string; label?: string; closeLabel?: string;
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
        className={s.panel} role="complementary" aria-label={label} tabIndex={-1}
        inert={!open || undefined} ref={panelRef} onKeyDown={onKeyDown}
      >
        <div className={s.head}>
          <span className={s.title}>{title}</span>
          <button type="button" className={s.close} aria-label={closeLabel} onClick={() => onClose("button")}>
            <CloseIcon />
          </button>
        </div>
        <div className={s.body}>{children}</div>
      </aside>
    </div>
  );
}
