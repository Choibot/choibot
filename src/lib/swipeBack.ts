// src/lib/swipeBack.ts
// Pure decision logic of the phone's swipe back (see components/SwipeBack.tsx). A one-finger swipe
// on a phone screen does what the back arrow at the top left does. The component reads the DOM
// facts of a touch (SwipeWhere) and feeds the points here; this file says "back" or "not back".

// The direction of the swipe: 1 = left to right (the owner's word, as the iPhone back swipe),
// -1 = right to left.
export const SWIPE_BACK_DIRECTION: -1 | 1 = 1;

// A touch that starts this close to the screen edge it comes from belongs to the browser or the
// phone: iOS Safari, an installed iOS web app and Android all go back by a swipe from the left
// edge, and iOS sends no touchcancel when it takes the touch. One swipe must never go back two
// steps, so the page leaves that band alone.
export const SWIPE_BACK_EDGE_PX = 32;

// The finger must travel this far along the direction.
export const SWIPE_BACK_MIN_PX = 80;
// Below this move, the axis is not known yet (a tap, or a jitter of the finger).
export const SWIPE_BACK_SLOP_PX = 10;
// At most this angle from the horizontal line, from the start to the end of the touch.
export const SWIPE_BACK_MAX_ANGLE_DEG = 30;
// From touch down to touch up. A longer touch is a hold (a long press selects text), not a swipe.
export const SWIPE_BACK_MAX_MS = 800;

const MAX_SLOPE = Math.tan((SWIPE_BACK_MAX_ANGLE_DEG * Math.PI) / 180);

export type SwipePoint = { x: number; y: number; t: number };

// What the touch starts on. The component reads these facts from the DOM at touch down.
export type SwipeWhere = {
  fingers: number;     // touches on the screen
  backArrow: boolean;  // the screen shows a back arrow
  cover: boolean;      // a sheet, a dialog, a menu or a full cover is open
  textField: boolean;  // the touch starts in a text field (caret moves)
  selection: boolean;  // text is selected (selection handles move)
  sideScroll: boolean; // the touch starts in something that scrolls sideways
  optOut: boolean;     // the touch starts in a part with its own sideways gesture
  edge: boolean;       // the touch starts in the edge band of the system's back swipe (atStartEdge)
};

export type SwipeOff =
  | "fingers" | "edge" | "no-back" | "cover" | "text-field" | "selection" | "side-scroll" | "opt-out"
  | "vertical" | "wrong-way" | "claimed" | "cancel";

export type SwipeState =
  | { k: "off"; why: SwipeOff }
  | { k: "wait"; from: SwipePoint }                    // inside the slop: no axis yet
  | { k: "track"; from: SwipePoint; at: SwipePoint };  // a sideways move in the back direction

// The first reason that keeps a touch from being a swipe back, or null.
function refusal(w: SwipeWhere): SwipeOff | null {
  if (w.fingers !== 1) return "fingers";
  if (w.edge) return "edge";
  if (!w.backArrow) return "no-back";
  if (w.cover) return "cover";
  if (w.textField) return "text-field";
  if (w.selection) return "selection";
  if (w.optOut) return "opt-out";
  if (w.sideScroll) return "side-scroll";
  return null;
}

// The touch starts at `x` on a screen `width` wide: is it in the edge band that the swipe comes from?
export function atStartEdge(x: number, width: number): boolean {
  return SWIPE_BACK_DIRECTION > 0 ? x < SWIPE_BACK_EDGE_PX : x > width - SWIPE_BACK_EDGE_PX;
}

export function swipeStart(where: SwipeWhere, p: SwipePoint): SwipeState {
  const why = refusal(where);
  return why ? { k: "off", why } : { k: "wait", from: p };
}

// One move of the finger. `claimed`: a deeper part took the move (it called preventDefault, as
// the terminal does for its own scroll).
export function swipeMove(s: SwipeState, p: SwipePoint, m: { fingers: number; claimed: boolean }): SwipeState {
  if (s.k === "off") return s;
  if (m.fingers !== 1) return { k: "off", why: "fingers" };
  if (m.claimed) return { k: "off", why: "claimed" };
  if (s.k === "track") return { ...s, at: p };
  const dx = p.x - s.from.x, dy = p.y - s.from.y;
  if (Math.hypot(dx, dy) < SWIPE_BACK_SLOP_PX) return s;
  // The first clear move decides the axis: mostly up or down is a scroll of the page.
  if (Math.abs(dy) > Math.abs(dx)) return { k: "off", why: "vertical" };
  if (Math.sign(dx) !== SWIPE_BACK_DIRECTION) return { k: "off", why: "wrong-way" };
  return { k: "track", from: s.from, at: p };
}

// Where the swipe is now: `back` = a release here goes back; `progress` = 0..1 toward the distance
// (0 when the angle or the time is out). The sign on the screen shows exactly this.
export function swipeVerdict(s: SwipeState, at?: SwipePoint): { back: boolean; progress: number } {
  if (s.k !== "track") return { back: false, progress: 0 };
  const p = at ?? s.at;
  const along = (p.x - s.from.x) * SWIPE_BACK_DIRECTION;
  const across = Math.abs(p.y - s.from.y);
  const inAngle = along > 0 && across <= along * MAX_SLOPE;
  const inTime = p.t - s.from.t <= SWIPE_BACK_MAX_MS;
  if (!inAngle || !inTime) return { back: false, progress: 0 };
  const progress = Math.min(1, along / SWIPE_BACK_MIN_PX);
  return { back: along >= SWIPE_BACK_MIN_PX, progress };
}

// The finger goes up at `p`. `selection`: text is selected now (a long press during the touch).
export function swipeEnd(s: SwipeState, p: SwipePoint, selection: boolean): boolean {
  if (selection) return false;
  return swipeVerdict(swipeMove(s, p, { fingers: 1, claimed: false }), p).back;
}
