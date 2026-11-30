"use client";
// A button that opens a small menu. With `onDirect` a press calls it and no menu shows: the
// button then keeps the old "New agent" words and opens a dialog.
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { menuKey } from "../lib/menuKey";
import { MOBILE_QUERY } from "../lib/useIsMobile";
import s from "./MenuButton.module.css";

// On the desktop the menu is fixed at the button's place, with its left edge at the button's left
// edge: so it shows over the main pane, and the sidebar (overflow hidden) does not cut it. On the
// phone (null) it hangs from the button, as the CSS says.
function desktopSpot(btn: HTMLElement, placement: "below" | "above"): CSSProperties | null {
  if (window.matchMedia(MOBILE_QUERY).matches || btn.closest("[data-mobile]")) return null;
  const b = btn.getBoundingClientRect();
  return placement === "below"
    ? { position: "fixed", left: b.left, right: "auto", top: b.bottom + 6, bottom: "auto" }
    : { position: "fixed", left: b.left, right: "auto", top: "auto", bottom: window.innerHeight - b.top + 6 };
}

export type MenuItem = { key: string; label: string; hint: string; onPick: () => void };

export function MenuButton({ items, label, className, children, placement, onDirect }: {
  items: MenuItem[]; label: string; className: string; children: ReactNode; placement: "below" | "above"; onDirect?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [spot, setSpot] = useState<CSSProperties | null>(null);
  const wrap = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const rows = useRef<(HTMLButtonElement | null)[]>([]);

  // The first row has the focus on open.
  useEffect(() => { if (open) rows.current[0]?.focus(); }, [open]);
  // A press outside closes the menu; so does a resize (the fixed place of the menu is then old).
  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const resize = () => setOpen(false);
    document.addEventListener("pointerdown", down);
    window.addEventListener("resize", resize);
    return () => { document.removeEventListener("pointerdown", down); window.removeEventListener("resize", resize); };
  }, [open]);

  const close = (refocus: boolean) => { setOpen(false); if (refocus) button.current?.focus(); };
  const pick = (it: MenuItem) => { close(false); it.onPick(); };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const at = rows.current.findIndex((r) => r === document.activeElement);
    const act = menuKey(e.key, Math.max(at, 0), items.length);
    if (act === null) return;
    // Tab: the menu closes and the focus goes back to the button; the browser's Tab then moves on
    // from there. No preventDefault here, so the focus never drops to the page body.
    if (act === "leave") { close(true); return; }
    e.preventDefault();
    if (act === "close") close(true);
    else if (act === "activate") { if (at >= 0) pick(items[at]); }
    else rows.current[act]?.focus();
  };

  if (onDirect) {
    return <button type="button" className={className} onClick={onDirect} title="New agent" aria-label="New agent" aria-haspopup="dialog">{children}</button>;
  }
  return (
    <span ref={wrap} className={s.wrap}>
      <button
        ref={button} type="button" className={className} title={label} aria-label={label} aria-haspopup="menu" aria-expanded={open}
        onClick={() => { if (!open && button.current) setSpot(desktopSpot(button.current, placement)); setOpen(!open); }}
      >{children}</button>
      {open && (
        <span className={`${s.menu} ${s[placement]}`} style={spot ?? undefined} role="menu" aria-label={label} onKeyDown={onKeyDown}>
          {items.map((it, n) => (
            <button key={it.key} ref={(el) => { rows.current[n] = el; }} type="button" role="menuitem" className={s.item} onClick={() => pick(it)}>
              <span className={s.label}>{it.label}</span>
              <span className={s.hint}>{it.hint}</span>
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
