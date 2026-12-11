// server/sites/preview.ts — the keys of the person's "Look at it" (spec 4c). The person's press
// (POST /api/sites/:id/preview, previewRoutes.ts) makes a key; the frame then loads the copy's files
// from /site-preview/<key>/<path> with no cookie and no device token: the key is the check.
//
// A key: 32 random bytes as 64 lower-case hex, valid for one hour, kept in memory only (a restart
// ends every key). At most PREVIEW_MAX_KEYS live keys: a new key past the cap ends the oldest. A key
// is never in a log line, a ticket or an answer other than the press's own.
//
// A tab key ("Open in a new tab", POST /api/sites/:id/tab) is shorter: 5 minutes, and its pages
// (an HTML file, or any file the browser opens as the page of a tab) open one time only; the other
// files of the copy load while the key lives. Its answers carry serve.ts SITE_TAB_CSP: the limits
// of the frame, and no fetch and no outside file.
//
// No import of the console's gates here: server/auth.ts and server/frontproxy.ts import this file.
import { randomBytes } from "node:crypto";
import { findKey } from "./serve.js";

export const PREVIEW_KEY_HEX = 64;
export const PREVIEW_TTL_MS = 60 * 60 * 1000;
export const PREVIEW_MAX_KEYS = 20;
export const SITE_TAB_TTL_MS = 5 * 60 * 1000;
// The route of the files (Fastify's pattern), and the start of its addresses.
export const SITE_PREVIEW_ROUTE = "/site-preview/:key/*";
export const SITE_PREVIEW_PREFIX = "/site-preview/";

// `tab`: a key of a tab of its own; `opened` once its page was sent.
export type PreviewEntry = { key: string; siteId: string; until: number; tab?: { opened: boolean } };

export class PreviewKeys {
  // In the order of making: the first is the oldest.
  private readonly keys = new Map<string, PreviewEntry>();
  private readonly now: () => number;

  constructor(o: { now?: () => number } = {}) {
    this.now = o.now ?? (() => Date.now());
  }

  mint(siteId: string, o: { tab?: boolean } = {}): string {
    const t = this.now();
    this.sweep(t);
    while (this.keys.size >= PREVIEW_MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    const key = randomBytes(PREVIEW_KEY_HEX / 2).toString("hex");
    this.keys.set(key, o.tab ? { key, siteId, until: t + SITE_TAB_TTL_MS, tab: { opened: false } } : { key, siteId, until: t + PREVIEW_TTL_MS });
    return key;
  }

  // The entry of a live key, else null (another form, no such key, or an ended key). The compare is
  // serve.ts findKey: constant time, with every live key.
  find(presented: string): PreviewEntry | null {
    const t = this.now();
    this.sweep(t);
    const e = findKey(presented, this.keys.values(), PREVIEW_KEY_HEX);
    return e !== null && e.until > t ? e : null;
  }

  size(): number {
    this.sweep(this.now());
    return this.keys.size;
  }

  private sweep(t: number): void {
    for (const [k, e] of this.keys) if (e.until <= t) this.keys.delete(k);
  }
}

// The console's one store of keys.
export const previewKeys = new PreviewKeys();
export const mintPreviewKey = (siteId: string): string => previewKeys.mint(siteId);
export const findPreview = (key: string): PreviewEntry | null => previewKeys.find(key);

// A request for a file of a preview: GET or HEAD, and an address that starts with
// /site-preview/<64 lower-case hex>/. The outer gate (server/auth.ts: no session cookie) and the
// device gate (server/frontproxy.ts allowedWithoutDevice: no device, and so strong protection's
// open list) let only this through; the route still checks the key.
const PREVIEW_PATH = /^\/site-preview\/[0-9a-f]{64}\//;
export function isSitePreviewRequest(method: string, url: string): boolean {
  return (method === "GET" || method === "HEAD") && PREVIEW_PATH.test(url);
}
