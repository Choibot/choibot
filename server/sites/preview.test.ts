// server/sites/preview.test.ts — the preview keys of "Look at it" (spec 4c): their form, the check
// against every live key, the end after one hour, the cap of 20, and the one test of a preview
// request that the outer gate and the device gate share.
import * as crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

// Counts the constant-time compares (serve.ts findKey) without changing them.
vi.mock("node:crypto", async (orig) => {
  const real = await orig<typeof import("node:crypto")>();
  return { ...real, timingSafeEqual: vi.fn(real.timingSafeEqual) };
});

const { PREVIEW_MAX_KEYS, PREVIEW_TTL_MS, PreviewKeys, findPreview, isSitePreviewRequest, mintPreviewKey } = await import("./preview.js");

afterEach(() => { vi.useRealTimers(); vi.mocked(crypto.timingSafeEqual).mockClear(); });

const HEX64 = /^[0-9a-f]{64}$/;

describe("a preview key", () => {
  it("is 32 random bytes as 64 lower-case hex, new each time", () => {
    const keys = new PreviewKeys();
    const a = keys.mint("s00000001");
    const b = keys.mint("s00000001");
    expect(a).toMatch(HEX64);
    expect(b).toMatch(HEX64);
    expect(a).not.toBe(b);
    expect(keys.find(a)).toMatchObject({ siteId: "s00000001" });
  });

  it("a key of another form is no key: upper case, short, long, not hex", () => {
    const keys = new PreviewKeys();
    const k = keys.mint("s00000001");
    for (const bad of [k.toUpperCase(), k.slice(1), `${k}0`, `${k.slice(0, 63)}g`, "", `${k.slice(0, 32)}`]) {
      expect(keys.find(bad), bad).toBeNull();
    }
    expect(keys.find(k)).not.toBeNull();
  });

  it("is compared with every live key, in constant time, also after a match", () => {
    const keys = new PreviewKeys();
    const all = Array.from({ length: 5 }, (_, i) => keys.mint(`s0000000${i}`));
    const compare = vi.mocked(crypto.timingSafeEqual);
    compare.mockClear();
    expect(keys.find(all[0]!)).toMatchObject({ siteId: "s00000000" });
    expect(compare).toHaveBeenCalledTimes(5);
    compare.mockClear();
    expect(keys.find("0".repeat(64))).toBeNull();
    expect(compare).toHaveBeenCalledTimes(5);
  });

  it("ends after one hour", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 5, 9, 0));
    const keys = new PreviewKeys();
    const k = keys.mint("s00000001");
    vi.advanceTimersByTime(PREVIEW_TTL_MS - 1);
    expect(keys.find(k)).not.toBeNull();
    vi.advanceTimersByTime(1);
    expect(keys.find(k)).toBeNull();
    expect(keys.size()).toBe(0);
    expect(PREVIEW_TTL_MS).toBe(60 * 60 * 1000);
  });

  it("at most 20 live keys: a new key past the cap ends the oldest", () => {
    const keys = new PreviewKeys();
    const all = Array.from({ length: PREVIEW_MAX_KEYS + 1 }, (_, i) => keys.mint(`s${String(i).padStart(8, "0")}`));
    expect(PREVIEW_MAX_KEYS).toBe(20);
    expect(keys.size()).toBe(20);
    expect(keys.find(all[0]!)).toBeNull();
    for (const k of all.slice(1)) expect(keys.find(k)).not.toBeNull();
  });

  it("an ended key leaves first: then no live key goes for a new one", () => {
    let now = 1_000;
    const keys = new PreviewKeys({ now: () => now });
    const old = keys.mint("s00000000");
    now += PREVIEW_TTL_MS;
    const live = Array.from({ length: PREVIEW_MAX_KEYS }, (_, i) => keys.mint(`s${String(i + 1).padStart(8, "0")}`));
    expect(keys.find(old)).toBeNull();
    for (const k of live) expect(keys.find(k)).not.toBeNull();
  });

  it("the console's one store: mint, then find", () => {
    const k = mintPreviewKey("s00000009");
    expect(findPreview(k)).toMatchObject({ siteId: "s00000009", key: k });
    expect(findPreview("f".repeat(64))).toBeNull();
  });
});

describe("a preview request (the outer gate and the device gate use this one test)", () => {
  const K = "a".repeat(64);
  it("GET or HEAD, and /site-preview/<64 lower-case hex>/ first", () => {
    for (const url of [`/site-preview/${K}/`, `/site-preview/${K}/index.html`, `/site-preview/${K}/a/b.css`, `/site-preview/${K}/data.json?v=2`, `/site-preview/${K}/?x`]) {
      expect(isSitePreviewRequest("GET", url), url).toBe(true);
      expect(isSitePreviewRequest("HEAD", url), url).toBe(true);
    }
  });

  it("no other method, no other form", () => {
    for (const m of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS", "get"]) expect(isSitePreviewRequest(m, `/site-preview/${K}/index.html`), m).toBe(false);
    for (const url of [
      `/site-preview/${K}`, `/site-preview/${K}?x`, `/site-preview/${K.toUpperCase()}/`, `/site-preview/${K.slice(1)}/`, `/site-preview/${K}0/`,
      `/%73ite-preview/${K}/`, `//site-preview/${K}/`, `/api/site-preview/${K}/`, `/site-preview/`, `/site-preview`, `/site-previews/${K}/`,
    ]) expect(isSitePreviewRequest("GET", url), url).toBe(false);
  });
});
