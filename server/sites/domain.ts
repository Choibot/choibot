// server/sites/domain.ts — the own domain (spec item 5): the token file of the person's tunnel, the
// names, and the tunnel's own log.
//
//   <sites data>/tunnel/token       the tunnel token (0600, in the 0700 folder; only the console's
//                                   account reads it). Written to token.new first ("wx"), then moved
//                                   over token once Cloudflare accepted it. The program reads it by
//                                   its path (tunnel.ts startOwn); the console reads it never again.
//   <sites data>/domain.json        {names: [{host, site, until, index?, addedAt, device}]}: site is a
//                                   site id or "links" (the name for links); until null = until the
//                                   person stops it (site names only); index: search engines may list
//                                   the site (site names only).
//   <sites data>/domain.jsonl       the tunnel's events: connected, replaced, disconnected, with the
//                                   device. Never the token.
// The token is never in an answer, a log line, a ticket, a message to an agent or the clean-up audit
// (the Files page refuses the whole sites data folder: server/files/refused.ts).
import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { appendJsonl, readJson, writeJson } from "../chief/files.js";
import { isSiteId } from "./id.js";

// The longest token the console takes (a real one is near 200 characters).
export const TOKEN_MAX = 4096;
// Names in all, the name for links included.
export const MAX_NAMES = 5;
export const LINKS = "links";

export type NameUntil = "24h" | "7d" | "30d" | "stop";
export type DomainName = {
  host: string;
  // A site id, or LINKS.
  site: string;
  // ms; null: until the person stops it (a site name only; the name for links has no end).
  until: number | null;
  index?: true;
  addedAt: number;
  device: string;
};
export type TunnelEvent = "connected" | "replaced" | "disconnected";

// A tunnel token as Cloudflare gives it: base64 of a JSON object with the account tag (a), the
// tunnel id (t) and the secret (s). Only its form: Cloudflare says if it is accepted.
export function tokenFormatOk(token: string): boolean {
  if (token.length === 0 || token.length > TOKEN_MAX || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(token)) return false;
  let obj: unknown;
  try {
    obj = JSON.parse(Buffer.from(token, "base64").toString("utf8"));
  } catch {
    return false;
  }
  if (!obj || typeof obj !== "object") return false;
  const o = obj as Record<string, unknown>;
  return ["a", "t", "s"].every((k) => typeof o[k] === "string" && (o[k] as string).length > 0);
}

// A DNS name: trimmed and in lower case. Null unless it has at least one dot, labels of a-z, 0-9
// and "-" (not at a label's ends, at most 63 characters), at most 253 characters, and a last label
// that is not all digits (no IP address). No port, no wildcard, no path.
export function dnsName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const host = input.trim().toLowerCase();
  if (host.length === 0 || host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2) return null;
  for (const l of labels) if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) return null;
  // The last label starts with a letter: the URL parser reads a name such as "0x7f.0x1" (or four
  // numbers) as an IPv4 address, and no top-level domain starts with a digit.
  if (/^[0-9]/.test(labels.at(-1)!)) return null;
  return host;
}

const quickName = (host: string): boolean => host === "trycloudflare.com" || host.endsWith(".trycloudflare.com");

// A name that a person writes (for links or for one site): a DNS name (dnsName) that is not a
// trycloudflare.com name.
export function hostOf(input: unknown): string | null {
  const host = dnsName(input);
  return host && !quickName(host) ? host : null;
}

// The Host header of a request to the listener: lower case, no port, no last dot. Null when it is
// not a DNS name (dnsName), so it matches no name. A quick tunnel's name passes here: the listener
// takes it only in the quick mode (sharing.ts route).
export function requestHost(header: string | undefined): string | null {
  if (!header) return null;
  let h = header.trim().toLowerCase();
  const colon = h.lastIndexOf(":");
  if (colon !== -1) {
    if (!/^[0-9]{1,5}$/.test(h.slice(colon + 1))) return null;
    h = h.slice(0, colon);
  }
  if (h.endsWith(".")) h = h.slice(0, -1);
  return dnsName(h) === h ? h : null;
}

// The hosts that a request names (host, :authority, x-forwarded-host; a list of several), each as
// requestHost gives it. The console's port refuses a saved name (previewRoutes.ts); the names route
// refuses the name of this console (api.ts).
export const HOST_HEADERS = ["host", ":authority", "x-forwarded-host"] as const;
export function headerHosts(headers: Record<string, string | string[] | undefined>): string[] {
  const out: string[] = [];
  for (const h of HOST_HEADERS) {
    const v = headers[h];
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) {
      for (const part of one.split(",")) {
        const host = requestHost(part);
        if (host) out.push(host);
      }
    }
  }
  return out;
}

export function tokenPaths(sitesDir: string): { dir: string; file: string; next: string } {
  const dir = join(resolve(sitesDir), "tunnel");
  return { dir, file: join(dir, "token"), next: join(dir, "token.new") };
}

// The 0700 folder of the tunnel (also when it was there with other rights): a real folder.
async function tunnelDir(sitesDir: string): Promise<string> {
  const { dir } = tokenPaths(sitesDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory()) throw new Error("the tunnel folder is not a folder");
  await chmod(dir, 0o700);
  return dir;
}

// The new token, to token.new (0600; a new file: never through a link or an old file).
export async function writeTokenNext(sitesDir: string, token: string): Promise<string> {
  await tunnelDir(sitesDir);
  const { next } = tokenPaths(sitesDir);
  await rm(next, { force: true });
  await writeFile(next, token, { mode: 0o600, flag: "wx" });
  return next;
}

// token.new becomes the token (Cloudflare accepted it).
export async function commitToken(sitesDir: string): Promise<void> {
  const { next, file } = tokenPaths(sitesDir);
  await rename(next, file);
}

export async function dropTokenNext(sitesDir: string): Promise<void> {
  await rm(tokenPaths(sitesDir).next, { force: true });
}

// Disconnect: the token file goes (and a token.new that a stop left).
export async function deleteToken(sitesDir: string): Promise<void> {
  const p = tokenPaths(sitesDir);
  await rm(p.next, { force: true });
  await rm(p.file, { force: true });
}

// A token is saved: a regular file (a link or another kind of file does not count).
export async function tokenSaved(sitesDir: string): Promise<boolean> {
  try {
    return (await lstat(tokenPaths(sitesDir).file)).isFile();
  } catch {
    return false;
  }
}

// The names (domain.json). A bad entry is left out.
export async function readNames(sitesDir: string): Promise<DomainName[]> {
  const raw = await readJson<{ names?: unknown }>(join(resolve(sitesDir), "domain.json")).catch(() => null);
  if (!raw || !Array.isArray(raw.names)) return [];
  const out: DomainName[] = [];
  for (const n of raw.names as Record<string, unknown>[]) {
    if (!n || typeof n !== "object") continue;
    const host = hostOf(n.host);
    if (!host || host !== n.host || typeof n.site !== "string" || typeof n.addedAt !== "number" || typeof n.device !== "string") continue;
    if (n.site !== LINKS && !isSiteId(n.site)) continue;
    const until = n.until === null ? null : typeof n.until === "number" ? n.until : undefined;
    if (until === undefined || (n.site === LINKS && until !== null)) continue;
    if (out.some((o) => o.host === host)) continue;
    out.push({ host, site: n.site, until, ...(n.index === true && n.site !== LINKS ? { index: true as const } : {}), addedAt: n.addedAt, device: n.device });
  }
  return out;
}

export async function writeNames(sitesDir: string, names: readonly DomainName[]): Promise<void> {
  await writeJson(join(resolve(sitesDir), "domain.json"), { names });
}

export async function logTunnel(sitesDir: string, event: TunnelEvent, device: string, at: number): Promise<void> {
  await appendJsonl(join(resolve(sitesDir), "domain.jsonl"), { at, event, device });
}

// The path of a name's check: /.well-known/sites-check/<32 hex>.
export const CHECK_PREFIX = "/.well-known/sites-check/";
export const newCheckNonce = (): string => randomBytes(16).toString("hex");
