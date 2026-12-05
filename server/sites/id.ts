// server/sites/id.ts — the id of a site in the sites store: "s" + 8 base36, as the queue's "q" ids.
// Every route and every store call checks it before it makes a path from it.
import { randomInt } from "node:crypto";

export const SITE_ID_RE = /^s[0-9a-z]{8}$/;
export const isSiteId = (v: unknown): v is string => typeof v === "string" && SITE_ID_RE.test(v);

const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";
export function newSiteId(): string {
  let s = "s";
  for (let i = 0; i < 8; i++) s += B36[randomInt(36)];
  return s;
}
