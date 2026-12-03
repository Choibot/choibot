// src/lib/heldMedia.test.ts — a picture stays for a moment after its last <img> went.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeldMedia, HOLD_MS } from "./heldMedia";

const SRC = "/api/agents/a/upload/screenshot-1-0.png";
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe("HeldMedia", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const make = (answer: (n: number) => { url: string } | null = (n) => ({ url: `blob:${n}` })) => {
    const revoked: string[] = [];
    const signals: AbortSignal[] = [];
    const held = new HeldMedia(async (_src, signal) => {
      signals.push(signal);
      const r = answer(signals.length);
      return r && { url: r.url, revoke: () => revoked.push(r.url) };
    });
    return { held, revoked, signals };
  };

  it("the next row of the same picture has it at once, with no second load", async () => {
    const { held, revoked, signals } = make();
    const seen: (string | null)[] = [];
    expect(held.now(SRC)).toBeUndefined();
    const drop = held.use(SRC, (u) => seen.push(u));
    await flush();
    expect(seen).toEqual(["blob:1"]);
    // The old row goes and the new one comes in one commit.
    expect(held.now(SRC)).toBe("blob:1");
    drop();
    const next: (string | null)[] = [];
    const drop2 = held.use(SRC, (u) => next.push(u));
    vi.advanceTimersByTime(HOLD_MS * 3);
    expect(next).toEqual(["blob:1"]);
    expect([signals.length, revoked]).toEqual([1, []]);
    drop2();
    vi.advanceTimersByTime(HOLD_MS - 1);
    expect(held.now(SRC)).toBe("blob:1");
    vi.advanceTimersByTime(1);
    expect(held.now(SRC)).toBeUndefined();
    expect(revoked).toEqual(["blob:1"]);
  });

  it("a row that changes while the picture loads: the one load goes on", async () => {
    const { held, signals } = make();
    const old: unknown[] = [], now: unknown[] = [];
    held.use(SRC, (u) => old.push(u))();
    held.use(SRC, (u) => now.push(u));
    await flush();
    expect([old, now, signals.length, signals[0].aborted]).toEqual([[], ["blob:1"], 1, false]);
  });

  it("no row any more while it loads: the load stops after the moment, and a late answer is released", async () => {
    let done: (v: { url: string; revoke: () => void }) => void = () => {};
    const revoke = vi.fn();
    let signal: AbortSignal | undefined;
    const held = new HeldMedia((_s, sig) => { signal = sig; return new Promise((r) => { done = r; }); });
    held.use(SRC, () => { throw new Error("must not be called"); })();
    vi.advanceTimersByTime(HOLD_MS);
    expect(signal?.aborted).toBe(true);
    done({ url: "blob:late", revoke });
    await flush();
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(held.now(SRC)).toBeUndefined();
  });

  it("a picture that is not there is known for the same moment, then it is asked for again", async () => {
    const { held, signals } = make((n) => (n === 1 ? null : { url: "blob:2" }));
    const seen: unknown[] = [];
    const drop = held.use(SRC, (u) => seen.push(u));
    await flush();
    expect([seen, held.now(SRC)]).toEqual([[null], null]);
    drop();
    vi.advanceTimersByTime(HOLD_MS);
    held.use(SRC, (u) => seen.push(u));
    await flush();
    expect([seen, signals.length]).toEqual([[null, "blob:2"], 2]);
  });
});
