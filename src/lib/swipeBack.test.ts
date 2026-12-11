import { describe, it, expect } from "vitest";
import {
  swipeStart, swipeMove, swipeEnd, swipeVerdict,
  atStartEdge, SWIPE_BACK_DIRECTION, SWIPE_BACK_MIN_PX, SWIPE_BACK_SLOP_PX, SWIPE_BACK_MAX_ANGLE_DEG, SWIPE_BACK_MAX_MS,
  SWIPE_BACK_EDGE_PX,
  type SwipeWhere, type SwipePoint, type SwipeState,
} from "./swipeBack";

// A plain screen with a back arrow, one finger, nothing open.
const plain: SwipeWhere = {
  fingers: 1, backArrow: true, cover: false, textField: false, selection: false, sideScroll: false, optOut: false,
  edge: false,
};
const one = { fingers: 1, claimed: false };
const D = SWIPE_BACK_DIRECTION;

// A swipe from the middle of a 390 px screen: `dx` along the back direction, `dy` down, in `ms`.
function swipe(where: SwipeWhere, dx: number, dy = 0, ms = 250, steps = 6, selectionAtEnd = false): boolean {
  const from: SwipePoint = { x: 195, y: 400, t: 0 };
  let s: SwipeState = swipeStart(where, from);
  for (let i = 1; i < steps; i++) {
    const f = i / steps;
    s = swipeMove(s, { x: from.x + D * dx * f, y: from.y + dy * f, t: ms * f }, one);
  }
  return swipeEnd(s, { x: from.x + D * dx, y: from.y + dy, t: ms }, selectionAtEnd);
}

describe("swipe back: the direction", () => {
  it("is left to right, the owner's word (as the iPhone back swipe)", () => {
    expect(SWIPE_BACK_DIRECTION).toBe(1);
  });
  it("the limits are the ones of the pull request", () => {
    expect([SWIPE_BACK_MIN_PX, SWIPE_BACK_SLOP_PX, SWIPE_BACK_MAX_ANGLE_DEG, SWIPE_BACK_MAX_MS, SWIPE_BACK_EDGE_PX])
      .toEqual([80, 10, 30, 800, 32]);
  });
  it("the edge band is on the left side, where a left-to-right swipe starts", () => {
    expect(atStartEdge(0, 390)).toBe(true);
    expect(atStartEdge(SWIPE_BACK_EDGE_PX - 1, 390)).toBe(true);
    expect(atStartEdge(SWIPE_BACK_EDGE_PX, 390)).toBe(false);
    expect(atStartEdge(195, 390)).toBe(false);
    expect(atStartEdge(389, 390)).toBe(false); // the right edge: a left-to-right swipe does not start there
  });
});

describe("swipe back: goes back", () => {
  it("a one-finger swipe in the direction, past the distance, goes back", () => {
    expect(swipe(plain, 120)).toBe(true);
  });
  it("exactly the distance is enough", () => {
    expect(swipe(plain, SWIPE_BACK_MIN_PX)).toBe(true);
  });
  it("a swipe with a little drift up or down still goes back (inside the angle)", () => {
    expect(swipe(plain, 150, 60)).toBe(true);   // about 22°
    expect(swipe(plain, 150, -60)).toBe(true);
  });
  it("a fast swipe with no move event between down and up goes back", () => {
    expect(swipe(plain, 140, 0, 90, 1)).toBe(true);
  });
  it("a slow swipe inside the time limit goes back", () => {
    expect(swipe(plain, 120, 0, SWIPE_BACK_MAX_MS)).toBe(true);
  });
});

describe("swipe back: no false back", () => {
  it("the other direction (right to left) does nothing", () => {
    expect(swipe(plain, -150)).toBe(false);
  });
  it("a touch that starts in the edge band (the browser's or the phone's own back swipe) does nothing", () => {
    // iOS sends no touchcancel when it takes the touch: the page must not go back a second step.
    expect(swipe({ ...plain, edge: true }, 150)).toBe(false);
    expect(swipeStart({ ...plain, edge: true }, { x: 4, y: 400, t: 0 })).toEqual({ k: "off", why: "edge" });
  });
  it("a short swipe does nothing", () => {
    expect(swipe(plain, SWIPE_BACK_MIN_PX - 1)).toBe(false);
  });
  it("a tap does nothing", () => {
    expect(swipe(plain, 0, 0, 80)).toBe(false);
  });
  it("a screen with no back arrow (home) does nothing", () => {
    expect(swipe({ ...plain, backArrow: false }, 150)).toBe(false);
    expect(swipeStart({ ...plain, backArrow: false }, { x: 0, y: 0, t: 0 })).toEqual({ k: "off", why: "no-back" });
  });
  it("a touch in something that scrolls sideways (table, code, diff, tabs) does nothing", () => {
    // Also at the scroller's start (scrollLeft 0), where a left-to-right swipe has nothing to scroll:
    // the component reports sideScroll from the overflow, not from the scroll position.
    expect(swipe({ ...plain, sideScroll: true }, 150)).toBe(false);
  });
  it("a touch in a part with its own sideways gesture (a chart, a drag grip) does nothing", () => {
    expect(swipe({ ...plain, optOut: true }, 150)).toBe(false);
  });
  it("a move that a deeper part claims (the terminal's own scroll) stops the swipe", () => {
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    const s1 = swipeMove(s0, { x: 200 + D * 30, y: 400, t: 40 }, { fingers: 1, claimed: true });
    expect(s1).toEqual({ k: "off", why: "claimed" });
    expect(swipeEnd(s1, { x: 200 + D * 150, y: 400, t: 200 }, false)).toBe(false);
  });
  it("a mostly vertical move is a scroll: it stops the swipe for good", () => {
    expect(swipe(plain, 20, 200)).toBe(false);
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    const s1 = swipeMove(s0, { x: 200 + D * 8, y: 400 + 14, t: 30 }, one);
    expect(s1).toEqual({ k: "off", why: "vertical" });
    // Even a later sideways move does not bring it back.
    expect(swipeEnd(s1, { x: 200 + D * 200, y: 420, t: 300 }, false)).toBe(false);
  });
  it("a sideways start that ends too steep (beyond the angle) does nothing", () => {
    expect(swipe(plain, 100, 80)).toBe(false); // about 39°
  });
  it("two fingers (a zoom) do nothing", () => {
    expect(swipe({ ...plain, fingers: 2 }, 150)).toBe(false);
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    const s1 = swipeMove(s0, { x: 200 + D * 40, y: 400, t: 40 }, one);
    expect(s1.k).toBe("track");
    const s2 = swipeMove(s1, { x: 200 + D * 60, y: 400, t: 60 }, { fingers: 2, claimed: false });
    expect(s2).toEqual({ k: "off", why: "fingers" });
    expect(swipeEnd(s2, { x: 200 + D * 150, y: 400, t: 200 }, false)).toBe(false);
  });
  it("a touch that starts in a text field does nothing", () => {
    expect(swipe({ ...plain, textField: true }, 150)).toBe(false);
  });
  it("a touch while text is selected does nothing", () => {
    expect(swipe({ ...plain, selection: true }, 150)).toBe(false);
  });
  it("a long press that selected text during the touch does nothing", () => {
    expect(swipe(plain, 150, 0, 600, 6, true)).toBe(false);
  });
  it("a touch while a sheet, a dialog or a full cover is open does nothing", () => {
    expect(swipe({ ...plain, cover: true }, 150)).toBe(false);
  });
  it("a hold then a slow drag (past the time limit) does nothing", () => {
    expect(swipe(plain, 150, 0, SWIPE_BACK_MAX_MS + 1)).toBe(false);
  });
  it("a swipe that goes past the distance and comes back does nothing", () => {
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    const s1 = swipeMove(s0, { x: 200 + D * 120, y: 400, t: 120 }, one);
    expect(swipeVerdict(s1).back).toBe(true);
    const s2 = swipeMove(s1, { x: 200 + D * 30, y: 400, t: 260 }, one);
    expect(swipeEnd(s2, { x: 200 + D * 30, y: 400, t: 280 }, false)).toBe(false);
  });
});

describe("swipe back: the sign follows the verdict", () => {
  it("progress grows with the distance and is full at the distance", () => {
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    const half = swipeMove(s0, { x: 200 + D * SWIPE_BACK_MIN_PX / 2, y: 400, t: 60 }, one);
    expect(swipeVerdict(half)).toEqual({ back: false, progress: 0.5 });
    const full = swipeMove(half, { x: 200 + D * SWIPE_BACK_MIN_PX * 2, y: 400, t: 120 }, one);
    expect(swipeVerdict(full)).toEqual({ back: true, progress: 1 });
  });
  it("no progress before the axis is known, nor after the time limit", () => {
    const s0 = swipeStart(plain, { x: 200, y: 400, t: 0 });
    expect(swipeVerdict(s0)).toEqual({ back: false, progress: 0 });
    const s1 = swipeMove(s0, { x: 200 + D * 100, y: 400, t: 100 }, one);
    expect(swipeVerdict(s1, { x: 200 + D * 100, y: 400, t: SWIPE_BACK_MAX_MS + 1 })).toEqual({ back: false, progress: 0 });
  });
});
