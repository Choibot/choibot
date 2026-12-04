// The small rate limit of the secrets routes (rate.ts): a count per key in a moving window, in memory,
// with a bound on the keys.
import { describe, expect, it } from "vitest";
import { RATE_KEYS_MAX, makeRate } from "./rate.js";

const clock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t };
  return c;
};

describe("makeRate", () => {
  it("allows `max` hits of a key in the window, then refuses; each key counts on its own", () => {
    const c = clock();
    const r = makeRate(3, 60_000, c.now);
    expect([r.hit("a"), r.hit("a"), r.hit("a"), r.hit("a")]).toEqual([true, true, true, false]);
    expect(r.hit("b")).toBe(true);
    expect(r.hit("a")).toBe(false);
  });

  it("the window moves: a hit is free again when the oldest one is one window old", () => {
    const c = clock();
    const r = makeRate(2, 60_000, c.now);
    expect(r.hit("a")).toBe(true);
    c.t += 30_000;
    expect(r.hit("a")).toBe(true);
    expect(r.hit("a")).toBe(false);
    c.t += 29_999;
    expect(r.hit("a")).toBe(false);
    c.t += 1;
    expect(r.hit("a")).toBe(true);
    expect(r.hit("a")).toBe(false);
  });

  it("a refused hit does not count", () => {
    const c = clock();
    const r = makeRate(1, 1_000, c.now);
    expect(r.hit("a")).toBe(true);
    for (let i = 0; i < 50; i++) {
      c.t += 10;
      expect(r.hit("a")).toBe(false);
    }
    c.t = 1_000_000 + 1_000;
    expect(r.hit("a")).toBe(true);
  });

  it("memory has a bound: old keys go; with the bound full of live keys a new key is refused, the known ones go on", () => {
    expect(RATE_KEYS_MAX).toBeGreaterThanOrEqual(100);
    const c = clock();
    const r = makeRate(2, 1_000, c.now);
    for (let i = 0; i < RATE_KEYS_MAX; i++) expect(r.hit(`k${i}`)).toBe(true);
    expect(r.hit("new")).toBe(false);
    expect(r.hit("k0")).toBe(true);
    // One window later every key is old: they go, and a new key has room.
    c.t += 1_000;
    expect(r.hit("new")).toBe(true);
    for (let i = 1; i < RATE_KEYS_MAX; i++) expect(r.hit(`n${i}`)).toBe(true);
    expect(r.hit("one-more")).toBe(false);
  });

  it("uses Date.now with no clock", () => {
    const r = makeRate(1, 60_000);
    expect(r.hit("a")).toBe(true);
    expect(r.hit("a")).toBe(false);
  });
});
