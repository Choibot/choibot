import { afterEach, describe, expect, it, vi } from "vitest";
import { fitBox, watchWidths } from "./composerForm";

// A box with a text area that wraps as a browser does: `narrow` letters on a line beside the
// buttons, `wide` with the full width. A line is 20 px high.
const LINE = 20, NARROW = 10, WIDE = 16;
function box(value: string) {
  const attrs = new Map<string, string>();
  const seen: string[] = [];
  const tall = () => attrs.has("data-tall");
  const lines = () => Math.max(1, Math.ceil(ta.value.length / (tall() ? WIDE : NARROW)));
  const field = {
    offsetWidth: 300, offsetHeight: 50, style: { minHeight: "" },
    setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    removeAttribute: (k: string) => { attrs.delete(k); },
  };
  let top = 0;
  const ta = {
    value, style: { height: "", overflowY: "" },
    get clientHeight() { return ta.style.height === "auto" || ta.style.height === "" ? LINE : Math.min(Number.parseInt(ta.style.height, 10), 6 * LINE); },
    get scrollHeight() { seen.push(`${tall() ? "tall" : "compact"}${field.style.minHeight ? "+held" : ""}`); return Math.max(lines() * LINE, ta.clientHeight); },
    get scrollTop() { return top; },
    // A browser keeps it in the range of the text.
    set scrollTop(v: number) { top = Math.max(0, Math.min(v, lines() * LINE - ta.clientHeight)); },
  };
  return { field, ta, tall, seen, fit: () => fitBox(field as never, ta as never) };
}

describe("the form of the message box (fitBox)", () => {
  it("one line: compact, one line high", () => {
    const b = box("x".repeat(NARROW));
    b.fit();
    expect([b.tall(), b.ta.style.height]).toEqual([false, "20px"]);
  });
  it("a text that does not fit on the compact line gets the full width, and its height is the one of that width", () => {
    const b = box("x".repeat(NARROW + 1));
    b.fit();
    expect([b.tall(), b.ta.style.height]).toEqual([true, "20px"]); // one line at the full width
    b.ta.value = "x".repeat(WIDE * 3);
    b.fit();
    expect([b.tall(), b.ta.style.height]).toEqual([true, "60px"]);
  });
  it("one text has one form: it does not matter which form it had before", () => {
    for (const n of [0, 1, NARROW, NARROW + 1, WIDE, WIDE + 1, 90]) {
      const fresh = box("x".repeat(n)), was = box("x".repeat(90));
      fresh.fit();
      was.fit();
      expect(was.tall()).toBe(true);
      was.ta.value = fresh.ta.value;
      for (let i = 0; i < 3; i++) { was.fit(); expect([was.tall(), was.ta.style.height], `${n} letters`).toEqual([fresh.tall(), fresh.ta.style.height]); }
    }
  });
  it("the first measure is always the compact one, and the field holds its height meanwhile (the chat above does not move)", () => {
    const b = box("x".repeat(90));
    b.fit();
    b.seen.length = 0;
    b.fit();
    expect(b.seen[0]).toBe("compact+held");
    expect(b.seen.every((x) => x.endsWith("+held"))).toBe(true);
    expect(b.field.style.minHeight).toBe("");
    expect(b.ta.style.overflowY).toBe("");
  });
  it("an empty text is compact, also when its hint would need two lines", () => {
    const b = box("");
    Object.defineProperty(b.ta, "scrollHeight", { get: () => 2 * LINE });
    b.fit();
    expect(b.tall()).toBe(false);
  });
  it("the place in a long text stays", () => {
    const b = box("x".repeat(WIDE * 12));
    b.fit();
    b.ta.scrollTop = 55;
    b.fit();
    expect(b.ta.scrollTop).toBe(55);
  });
  it("a box that does not show (the Work tab) has no size: it keeps its form and its height", () => {
    const b = box("x".repeat(90));
    b.fit();
    b.field.offsetWidth = 0;
    b.ta.value = "x";
    b.fit();
    expect([b.tall(), b.ta.style.height]).toEqual([true, "120px"]);
    b.field.offsetWidth = 300;
    b.fit();
    expect([b.tall(), b.ta.style.height]).toEqual([false, "20px"]);
  });
});

describe("a new width (watchWidths)", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("runs in the next frame after a change of a width, not after a change of a height, and stops", () => {
    let tell = () => {};
    const frames = new Map<number, () => void>();
    let n = 0;
    const off = vi.fn();
    vi.stubGlobal("ResizeObserver", class { constructor(fn: () => void) { tell = fn; } observe = vi.fn(); disconnect = off; });
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => { frames.set(++n, f); return n; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    const frame = () => { const now = [...frames.values()]; frames.clear(); for (const f of now) f(); };
    const field = { offsetWidth: 300, offsetHeight: 40 }, end = { offsetWidth: 90, offsetHeight: 30 };
    const fit = vi.fn();
    const stop = watchWidths([field, end] as never, fit);
    tell(); frame(); // the first call of a browser: nothing changed
    field.offsetHeight = 140; tell(); frame();
    expect(fit).not.toHaveBeenCalled();
    field.offsetWidth = 500; tell();
    expect(fit).not.toHaveBeenCalled();
    frame();
    expect(fit).toHaveBeenCalledTimes(1);
    end.offsetWidth = 120; tell(); field.offsetWidth = 501; tell(); frame(); // two changes in one frame: one run
    expect(fit).toHaveBeenCalledTimes(2);
    field.offsetWidth = 300; tell(); stop(); frame();
    expect(fit).toHaveBeenCalledTimes(2);
    expect(off).toHaveBeenCalled();
  });
  it("a browser with no ResizeObserver: nothing", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    expect(() => watchWidths([], () => {})()).not.toThrow();
  });
});
