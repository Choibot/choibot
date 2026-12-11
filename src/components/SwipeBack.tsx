// src/components/SwipeBack.tsx — the phone's swipe back. A one-finger swipe (left to right, see
// lib/swipeBack) presses the back arrow that the screen shows at the top left: the same onBack, by
// the same button. A screen with no arrow (home) does nothing. Put it once inside the phone's
// <main>: it reads the touches of its parent. The decision is pure (lib/swipeBack); this file only
// reads the DOM facts of a touch and draws the small sign that follows the finger.
"use client";
import { useEffect, useRef } from "react";
import { BackIcon } from "./SideIcons";
import {
  swipeStart, swipeMove, swipeEnd, swipeVerdict, atStartEdge,
  SWIPE_BACK_DIRECTION, SWIPE_BACK_MAX_MS, type SwipePoint, type SwipeState, type SwipeWhere,
} from "../lib/swipeBack";
import s from "./SwipeBack.module.css";

// A back control that the swipe may press carries data-back-arrow (PhoneHeader's arrow and the
// few other top-left back controls of the phone). A part with its own sideways gesture (a chart,
// a drag grip) carries data-swipe-back="off".
const ARROW = "[data-back-arrow]";
const OPT_OUT = '[data-swipe-back="off"]';
const COVERS = '[aria-modal="true"], dialog[open], [role="dialog"], [role="menu"]';
const TEXT = 'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="slider"]';

const SIZE = 40;  // the sign, px
const INSET = 14; // its gap to the screen edge when it is full
const OFF: SwipeState = { k: "off", why: "cancel" };

const shown = (el: Element) => el.getClientRects().length > 0;

// The back arrow that a person can see and tap now: drawn, and not under a cover (its centre hits
// itself). The last one in the page order wins: a screen over a screen (the Work task sheet).
function backArrow(host: HTMLElement): HTMLElement | null {
  const all = host.querySelectorAll<HTMLElement>(ARROW);
  for (let i = all.length - 1; i >= 0; i--) {
    const a = all[i];
    if ((a as HTMLButtonElement).disabled || !shown(a)) continue;
    const r = a.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (hit && a.contains(hit)) return a;
  }
  return null;
}

// A cover that is drawn and seen: a hidden menu that keeps its box (visibility: hidden) does not count.
function coverOpen(): boolean {
  for (const el of document.querySelectorAll(COVERS)) {
    if (shown(el) && getComputedStyle(el).visibility !== "hidden") return true;
  }
  return false;
}

// An element between the touch and the host that the person can scroll sideways. Its scroll
// position does not count: at its start a left-to-right swipe scrolls nothing and must still not go back.
function inSideScroll(from: Element, host: HTMLElement): boolean {
  for (let el: Element | null = from; el && el !== host; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") return true;
    }
  }
  return false;
}

function textSelected(): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && sel.toString().trim() !== "";
}

// `down`: the cover and the selection at pointerdown. A menu closes on pointerdown, before the
// touchstart: the touch that closes it must not also go back.
function where(e: TouchEvent, host: HTMLElement, down: { cover: boolean; selection: boolean }): SwipeWhere {
  const target = e.target instanceof Element ? e.target : host;
  const fingers = e.touches.length;
  // The cheap facts first: most touches stop here.
  const base = {
    fingers, edge: atStartEdge(e.touches[0].clientX, window.innerWidth),
    textField: !!target.closest(TEXT), optOut: !!target.closest(OPT_OUT), selection: down.selection || textSelected(),
  };
  if (fingers !== 1 || base.edge || base.textField || base.optOut || base.selection) {
    return { ...base, backArrow: false, cover: false, sideScroll: false };
  }
  return { ...base, backArrow: !!backArrow(host), cover: down.cover || coverOpen(), sideScroll: inSideScroll(target, host) };
}

export function SwipeBack() {
  const sign = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sign.current, host = el?.parentElement;
    if (!el || !host) return;
    let state: SwipeState = OFF;
    let limit = 0, clear = 0;
    const NONE = { cover: false, selection: false };
    let down = NONE;
    const at = (t: Touch, e: TouchEvent): SwipePoint => ({ x: t.clientX, y: t.clientY, t: e.timeStamp });

    // Track: the sign follows the finger 1:1, no easing. Its fill says "a release here goes back".
    const draw = (progress: number, armed: boolean) => {
      el.dataset.state = "track";
      el.toggleAttribute("data-armed", armed);
      el.style.opacity = String(progress);
      el.style.transform = `translate3d(${-SWIPE_BACK_DIRECTION * (SIZE - progress * (SIZE + INSET))}px, -50%, 0)`;
    };
    // Release: back = the sign shrinks and fades where it is; no back = it slides back out.
    const out = (back: boolean) => {
      if (el.dataset.state !== "track") return;
      el.dataset.state = "out";
      el.style.opacity = "0";
      el.style.transform = back
        ? `translate3d(${SWIPE_BACK_DIRECTION * INSET}px, -50%, 0) scale(0.8)`
        : `translate3d(${-SWIPE_BACK_DIRECTION * SIZE}px, -50%, 0)`;
      window.clearTimeout(clear);
      clear = window.setTimeout(() => { el.dataset.state = "idle"; el.removeAttribute("data-armed"); }, 220);
    };
    const stop = (back = false) => { window.clearTimeout(limit); state = OFF; out(back); };

    // Before the page's own pointerdown handlers (window, capture): what was open at touch down.
    const onDown = (e: PointerEvent) => {
      down = e.pointerType === "touch" && e.isPrimary ? { cover: coverOpen(), selection: textSelected() } : NONE;
    };
    const onStart = (e: TouchEvent) => {
      // A touch while one runs: a second finger (a zoom: swipeStart says "fingers"), or a touch
      // whose end never came here (its target left the page).
      if (state.k !== "off") stop();
      state = swipeStart(where(e, host, down), at(e.touches[0], e));
      if (state.k === "off") return;
      window.clearTimeout(clear);
      const y = Math.min(Math.max(e.touches[0].clientY, 72), window.innerHeight - 72);
      el.style.top = `${y}px`;
      // A finger that stays still past the time limit: the sign goes away, a release does nothing.
      limit = window.setTimeout(() => stop(), SWIPE_BACK_MAX_MS + 20);
    };
    const onMove = (e: TouchEvent) => {
      if (state.k === "off") return;
      state = swipeMove(state, at(e.touches[0], e), { fingers: e.touches.length, claimed: e.defaultPrevented });
      if (state.k === "off") { stop(); return; }
      if (state.k === "track") { const v = swipeVerdict(state); draw(v.progress, v.back); }
    };
    const onEnd = (e: TouchEvent) => {
      if (e.touches.length === 0) down = NONE;
      if (state.k === "off") return;
      const back = e.touches.length === 0 && swipeEnd(state, at(e.changedTouches[0], e), textSelected());
      stop(back);
      if (back) backArrow(host)?.click();
    };
    const onCancel = () => { down = NONE; if (state.k !== "off") stop(); };

    const opts = { passive: true } as const;
    window.addEventListener("pointerdown", onDown, { passive: true, capture: true });
    host.addEventListener("touchstart", onStart, opts);
    host.addEventListener("touchmove", onMove, opts);
    host.addEventListener("touchend", onEnd, opts);
    host.addEventListener("touchcancel", onCancel, opts);
    return () => {
      window.clearTimeout(limit);
      window.clearTimeout(clear);
      window.removeEventListener("pointerdown", onDown, { capture: true });
      host.removeEventListener("touchstart", onStart);
      host.removeEventListener("touchmove", onMove);
      host.removeEventListener("touchend", onEnd);
      host.removeEventListener("touchcancel", onCancel);
    };
  }, []);
  return (
    <div ref={sign} className={s.sign} data-side={SWIPE_BACK_DIRECTION < 0 ? "right" : "left"} data-state="idle" aria-hidden>
      <BackIcon size={18} />
    </div>
  );
}
