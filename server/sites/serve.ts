// server/sites/serve.ts — what the preview route (preview.ts) and the share listener (listener.ts)
// have in common: the headers of every answer, the path of a file in a site's copy, the check of a
// key, and the cap on requests for each key.
//
// The headers: the site's page has no origin of its own (CSP sandbox, no allow-same-origin), so its
// script cannot act as the person in the console; only a page of the same host may frame it; any
// origin may read its files (the frame's requests have the origin "null": a module script, a font
// and fetch() need Access-Control-Allow-Origin). No answer sets a cookie. The hosted door passes an
// answer to a caller with no door session only when it carries the sandbox policy, so every answer,
// also an empty "not found", carries the same set.
import { timingSafeEqual } from "node:crypto";

export const SITE_CSP = "sandbox allow-scripts; frame-ancestors 'self'";

export function siteHeaders(contentType?: string): Record<string, string> {
  return {
    "content-security-policy": SITE_CSP,
    "x-frame-options": "SAMEORIGIN",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-robots-tag": "noindex, nofollow",
    ...(contentType ? { "content-type": contentType } : {}),
  };
}

// A copy in a tab of its own ("Open in a new tab", a tab key of preview.ts): the sandbox of the
// frame (an opaque origin, script runs) and also no fetch and no outside file. The page loads only
// files of the console's own host ('self': its copy, and other paths that refuse it with no key)
// and data: pictures and fonts; fetch, forms, frames and every outside file are refused. No page
// may frame it. A CSP cannot stop all traffic: the page can still move its own tab to another
// address (as in the frame), and the browser can look up names; no cookie and no referrer go.
export const SITE_TAB_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; connect-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

export function siteTabHeaders(contentType?: string): Record<string, string> {
  return { ...siteHeaders(contentType), "content-security-policy": SITE_TAB_CSP, "x-frame-options": "DENY", "x-dns-prefetch-control": "off" };
}

// A site at the top of an own name (sharing.ts, spec item 5): the page has its own origin (the
// name), so no sandbox and no Access-Control-Allow-Origin. Only a page of the same name may frame
// it. Search engines are told not to list it unless the person ticked "Let search engines find it".
// No copy in a cache (a stopped name shows nothing at once).
export function ownSiteHeaders(contentType: string, index: boolean): Record<string, string> {
  return {
    "content-security-policy": "frame-ancestors 'self'",
    "x-frame-options": "SAMEORIGIN",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    ...(index ? {} : { "x-robots-tag": "noindex, nofollow" }),
    "content-type": contentType,
  };
}

// The file of a request: the part of the address after the key (no first slash), with an optional
// query. The query is not part of the name. The rest is decoded one time; a folder ("" or a last
// slash) means its index.html. Only an exact entry of the copy's file list is served: the path is
// never joined onto a folder. A dot segment, an empty segment, a back slash or a NUL is refused.
export function resolveSitePath(rest: string, files: { has(path: string): boolean }): string | null {
  const q = rest.indexOf("?");
  const raw = q === -1 ? rest : rest.slice(0, q);
  let path: string;
  try { path = decodeURIComponent(raw); } catch { return null; }
  if (path.includes("\0") || path.includes("\\")) return null;
  if (path === "" || path.endsWith("/")) path = `${path}index.html`;
  const segs = path.split("/");
  if (segs.some((s) => s === "" || s.startsWith("."))) return null;
  return files.has(path) ? path : null;
}

// The entry of a key, compared in constant time with every live key (no early exit). A key of
// another form (not `hexLength` lower-case hex) is no key.
export function findKey<T extends { key: string }>(presented: string, live: Iterable<T>, hexLength: number): T | null {
  if (presented.length !== hexLength || !/^[0-9a-f]+$/.test(presented)) return null;
  const want = Buffer.from(presented, "hex");
  let found: T | null = null;
  for (const e of live) {
    if (e.key.length !== hexLength) continue;
    const have = Buffer.from(e.key, "hex");
    if (have.length === want.length && timingSafeEqual(have, want) && found === null) found = e;
  }
  return found;
}

// A token bucket for each key: `burst` requests at once (the largest site has 200 files), then
// `perSecond`. A key whose bucket is full again is forgotten.
export class RateCap {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly now: () => number;
  constructor(private readonly o: { burst: number; perSecond: number; now?: () => number }) {
    this.now = o.now ?? Date.now;
  }
  take(key: string): boolean {
    const t = this.now();
    this.sweep(t);
    const b = this.buckets.get(key) ?? { tokens: this.o.burst, at: t };
    b.tokens = Math.min(this.o.burst, b.tokens + ((t - b.at) / 1000) * this.o.perSecond);
    b.at = t;
    const ok = b.tokens >= 1;
    if (ok) b.tokens -= 1;
    this.buckets.set(key, b);
    return ok;
  }
  size(): number { return this.buckets.size; }
  private sweep(t: number): void {
    for (const [k, b] of this.buckets) {
      if (b.tokens + ((t - b.at) / 1000) * this.o.perSecond >= this.o.burst) this.buckets.delete(k);
    }
  }
}

// The caps of the preview and of the share listener: each key may load the largest site at once.
export const SITE_RATE = { burst: 250, perSecond: 25 } as const;
