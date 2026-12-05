import { describe, expect, it } from "vitest";
import { RateCap, SITE_CSP, findKey, resolveSitePath, siteHeaders } from "./serve.js";

const FILES = new Set(["index.html", "style.css", "about/index.html", "img/a b.png", "js/app.mjs"]);

describe("resolveSitePath", () => {
  it("maps an empty path and a path with a last slash to index.html", () => {
    expect(resolveSitePath("", FILES)).toBe("index.html");
    expect(resolveSitePath("about/", FILES)).toBe("about/index.html");
  });
  it("serves only an exact entry of the file list", () => {
    expect(resolveSitePath("style.css", FILES)).toBe("style.css");
    expect(resolveSitePath("js/app.mjs", FILES)).toBe("js/app.mjs");
    expect(resolveSitePath("js/", FILES)).toBeNull();
    expect(resolveSitePath("js", FILES)).toBeNull();
    expect(resolveSitePath("missing.css", FILES)).toBeNull();
  });
  it("decodes the path one time and ignores the query", () => {
    expect(resolveSitePath("img/a%20b.png", FILES)).toBe("img/a b.png");
    expect(resolveSitePath("style.css?v=2", FILES)).toBe("style.css");
    expect(resolveSitePath("?x=1", FILES)).toBe("index.html");
    expect(resolveSitePath("img/a%2520b.png", FILES)).toBeNull();
  });
  it("refuses dot segments, back slashes, NUL and a bad escape", () => {
    for (const p of ["../index.html", "%2e%2e/index.html", "about/../style.css", "./style.css", ".env", "about/.x",
      "about%2f..%2fstyle.css", "about\\index.html", "style.css%00", "%E0%A4%A", "//style.css", "about//index.html"]) {
      expect(resolveSitePath(p, new Set([...FILES, ".env", "about/.x"]))).toBeNull();
    }
  });
});

describe("siteHeaders", () => {
  it("has the frame rules, the open read and no cookie", () => {
    const h = siteHeaders("text/css; charset=utf-8");
    expect(h["content-security-policy"]).toBe(SITE_CSP);
    expect(SITE_CSP).toMatch(/^sandbox allow-scripts;/);
    expect(SITE_CSP).not.toMatch(/allow-same-origin/);
    expect(SITE_CSP).toContain("frame-ancestors 'self'");
    expect(h["x-frame-options"]).toBe("SAMEORIGIN");
    expect(h["access-control-allow-origin"]).toBe("*");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("no-referrer");
    expect(h["cache-control"]).toBe("no-store");
    expect(h["x-robots-tag"]).toBe("noindex, nofollow");
    expect(h["content-type"]).toBe("text/css; charset=utf-8");
    expect(Object.keys(h).some((k) => k.toLowerCase() === "set-cookie")).toBe(false);
  });
  it("has no content type when none is given (an empty not-found)", () => {
    expect(siteHeaders()["content-type"]).toBeUndefined();
    expect(siteHeaders()["content-security-policy"]).toBe(SITE_CSP);
  });
});

describe("findKey", () => {
  const a = "a".repeat(64), b = "0123456789abcdef".repeat(4);
  const live = [{ key: a, v: 1 }, { key: b, v: 2 }];
  it("finds a live key by its full value", () => {
    expect(findKey(b, live, 64)?.v).toBe(2);
    expect(findKey(a, live, 64)?.v).toBe(1);
  });
  it("refuses a key of another form or length", () => {
    expect(findKey(b.toUpperCase(), live, 64)).toBeNull();
    expect(findKey(b.slice(0, 63), live, 64)).toBeNull();
    expect(findKey(`${b}0`, live, 64)).toBeNull();
    expect(findKey("z".repeat(64), live, 64)).toBeNull();
    expect(findKey(`${b.slice(0, 63)}0`, live, 64)).toBeNull();
  });
  it("works with 32-character keys too", () => {
    expect(findKey("f".repeat(32), [{ key: "f".repeat(32), v: 3 }], 32)?.v).toBe(3);
    expect(findKey("f".repeat(32), [{ key: "f".repeat(32), v: 3 }], 64)).toBeNull();
  });
});

describe("RateCap", () => {
  it("lets a burst pass, then refuses, then refills by time", () => {
    let now = 0;
    const cap = new RateCap({ burst: 5, perSecond: 2, now: () => now });
    for (let i = 0; i < 5; i++) expect(cap.take("k")).toBe(true);
    expect(cap.take("k")).toBe(false);
    expect(cap.take("other")).toBe(true);
    now += 1000;
    expect(cap.take("k")).toBe(true);
    expect(cap.take("k")).toBe(true);
    expect(cap.take("k")).toBe(false);
  });
  it("forgets a key that is full again", () => {
    let now = 0;
    const cap = new RateCap({ burst: 2, perSecond: 1, now: () => now });
    cap.take("k");
    now += 10_000;
    cap.take("j");
    expect(cap.size()).toBe(1);
  });
});
