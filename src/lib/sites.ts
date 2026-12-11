// src/lib/sites.ts — the page's side of the kept sites (Settings, "Sites"): the list and Remove of
// server/sites/api.ts, the status line and the words of a row, "Look at it" (the preview key of
// server/sites/previewRoutes.ts and the words of the preview's bar), and sharing with a link (the
// switch, Share, Stop sharing, Stop all sharing, and their words), and the own domain of spec item 5
// (Connect, the name for links, the names for one site, and their words). Keep, Replace and No are
// the answer of a site ticket in the Queue (lib/useQueueRun pin), not calls of this file.
import { chiefFetch } from "./chief";
import { actionError, LOADING, plural, type ActionResult, type Read, type SectionStatus } from "./settings";
import { fmtDay } from "./thread";
import { siteCountText, siteWarningLine } from "../../server/sites/summary";
// Types only from the server modules (no node import reaches the browser).
import type { DomainView, SharingView, SiteListRow } from "../../server/sites/api";
import type { SiteWarning } from "../../server/chief/queue/types";

// A kept site's row; a shared site has its end date and its link (`share`).
export type SiteRow = SiteListRow;
export type { DomainView, SharingView, SiteWarning };
// The list, the sharing switch and the own domain. No `sharing`: this console has no sharing (no
// button shows). No `domain`: an older server (no own-domain block).
export type SitesRead = { rows: SiteRow[]; sharing?: SharingView; domain?: DomainView } | { off: true } | { error: string } | null;

const NO_ANSWER = "The console did not answer";
// = server/sites/id.ts: "s" and 8 base36 characters.
const SITE_ID_RE = /^s[0-9a-z]{8}$/;

// The list, or off, or the error. Off: the console has no such routes (404), no chief (403
// needs-chief), or keeps no sites (503: the folder of the sites is not in its place).
export async function fetchSites(): Promise<SitesRead> {
  try {
    const res = await chiefFetch("/api/sites");
    if (res.status === 404 || res.status === 503) return { off: true };
    if (res.status === 403) {
      const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
      if (body?.error === "needs-chief") return { off: true };
    }
    if (!res.ok) return { error: await actionError(res, "Reading the sites") };
    const body = (await res.json()) as { sites?: SiteRow[]; sharing?: { on?: unknown; ready?: unknown; error?: unknown; cause?: unknown }; domain?: unknown };
    const rows = Array.isArray(body.sites) ? body.sites : [];
    const sh = body.sharing;
    if (!sh || typeof sh.on !== "boolean" || typeof sh.ready !== "boolean") return { rows };
    // Sharing did not start at the console start: its two lines.
    const notStarted = typeof sh.error === "string" && sh.error && typeof sh.cause === "string" && sh.cause ? { error: sh.error, cause: sh.cause } : {};
    const domain = domainOf(body.domain);
    return { rows, sharing: { on: sh.on, ready: sh.ready, ...notStarted }, ...(domain ? { domain } : {}) };
  } catch {
    return { error: NO_ANSWER.toLowerCase() };
  }
}

// Is the kept site `id` shared now? False with no list (off, an error, not read yet).
export const isSharedIn = (r: SitesRead, id: string): boolean =>
  r !== null && "rows" in r && r.rows.some((row) => row.id === id && row.share !== undefined);

// The person's Remove of a kept site. A bad id is not sent.
export async function removeSite(id: string): Promise<ActionResult> {
  if (!SITE_ID_RE.test(id)) return { ok: false, error: "This site is not known" };
  try {
    const res = await chiefFetch(`/api/sites/${id}/remove`, { method: "POST" });
    return res.ok ? { ok: true } : { ok: false, error: await actionError(res, "Removing a site") };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

export function sitesStatus(r: Read<SiteRow>): SectionStatus {
  if (r === null) return LOADING;
  if ("off" in r) return { tone: "off", text: "Not set up: sites are off on this console" };
  if ("error" in r) return { tone: "err", text: `Cannot read the sites: ${r.error}` };
  return r.rows.length ? { tone: "ok", text: plural(r.rows.length, "site") } : { tone: "off", text: "No sites" };
}

// The facts of a row: "12 files · 340 KB · by "Shop front" · kept 29 Nov".
export function siteRowFacts(r: Pick<SiteRow, "files" | "bytes" | "agentName" | "agentId" | "keptAt">): string {
  const who = r.agentName.trim() || r.agentId;
  const kept = r.keptAt === null ? "" : ` · kept ${fmtDay(r.keptAt)}`;
  return `${siteCountText(r)} · by "${who}"${kept}`;
}

// The Remove button of a row, in two presses. `text` is on the button; `label` names the site for
// a screen reader, and after the first press it says what the second press does.
export function removeWords(title: string, asking: boolean): { text: string; label: string } {
  return asking ? { text: "Yes, remove", label: `Confirm remove ${title}` } : { text: "Remove", label: `Remove ${title}` };
}

// "Look at it": on a site ticket and on each row of Settings > Sites.
export const LOOK_AT_IT = "Look at it";
// = server/sites/previewRoutes.ts: the address of the copy's folder, with a key of 64 hex.
const PREVIEW_URL_RE = /^\/site-preview\/[0-9a-f]{64}\/$/;

// The preview key of a site (POST /api/sites/:id/preview, the person only). The answer is the
// address of the copy's folder; an answer of another form is not used. A bad id is not sent.
export function previewSite(id: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  return siteKey(id, "preview", "Opening the preview");
}

// The tab key of a site (POST /api/sites/:id/tab, the person only) for "Open in a new tab": 5
// minutes, its page opens one time, and the server adds no fetch and no outside file to the
// frame's limits (server/sites/serve.ts SITE_TAB_CSP).
export function tabSite(id: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  return siteKey(id, "tab", "Opening the new tab");
}

async function siteKey(id: string, kind: "preview" | "tab", doing: string): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  if (!SITE_ID_RE.test(id)) return { ok: false, error: "This site is not known" };
  try {
    const res = await chiefFetch(`/api/sites/${id}/${kind}`, { method: "POST" });
    if (!res.ok) return { ok: false, error: await actionError(res, doing) };
    const body = (await res.json().catch(() => null)) as { url?: unknown } | null;
    const url = body?.url;
    return typeof url === "string" && PREVIEW_URL_RE.test(url) ? { ok: true, url } : { ok: false, error: NO_ANSWER };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

// The bar of the preview: "Preview: <title>" and "by agent "<name>" · <n> files".
export type PreviewFacts = { title: string; agentName: string; files: number };
export function previewBarWords(f: PreviewFacts): { title: string; by: string } {
  return { title: `Preview: ${f.title}`, by: `by agent "${f.agentName}" · ${plural(f.files, "file")}` };
}

// ---------------------------------------------------------------- sharing with a link (spec 4d)

export const SHARING_TEXT = "A shared site is public for people with its link.";
// Without strong protection: this line, and "See the Server page." (a link when the page has one).
export const SHARING_NEEDS = "Sharing needs strong protection.";
export const SEE_SERVER_PAGE = "See the Server page.";
export const GETTING_PROGRAM = "Getting the tunnel program…";
export const SHARE_TEXT = "People with the link can open this site. No login.";
export const TEST_LINK_TEXT = "A test link. It changes when your server starts again.";
export const STOP_ALL_SHARING = "Stop all sharing";

// = server/sites/domain.ts dnsName: a DNS name in lower case with at least one dot; labels of a-z,
// 0-9 and "-" (not at a label's ends, at most 63 characters); at most 253 characters; a last label
// that is not all digits. No port, no path.
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function isDnsName(v: unknown): v is string {
  if (typeof v !== "string" || v.length === 0 || v.length > 253) return false;
  const labels = v.split(".");
  return labels.length >= 2 && labels.every((l) => LABEL_RE.test(l)) && !/^[0-9]+$/.test(labels.at(-1)!);
}

// = server/sites/sharing.ts linkOf: the address of the links, "/", a key of 32 hex, "/". The
// address is a test link's (https://<words>.trycloudflare.com) or the name for links in the own
// mode (https://sites.example.com).
const LINK_RE = /^https:\/\/([^/]+)\/[0-9a-f]{32}\/$/;
export function isShareLink(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = LINK_RE.exec(v);
  return m !== null && isDnsName(m[1]);
}

const pad = (n: number): string => String(n).padStart(2, "0");
// "30 Nov 14:00" (local time).
const dayTime = (t: number): string => {
  const d = new Date(t);
  return `${fmtDay(t)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
// "Shared until 30 Nov 14:00".
export const sharedUntilText = (until: number): string => `Shared until ${dayTime(until)}`;

// The Server page's line: "1 site is shared." / "3 sites are shared.".
export const sharedCountLine = (n: number): string => (n === 1 ? "1 site is shared." : `${n} sites are shared.`);

// The box of one warning in the share dialog.
export const checkedLine = (w: SiteWarning): string => `I checked: ${siteWarningLine(w)}`;

// Share is on when the warnings are read and each box is on (no warning: on).
export const canShare = (checked: boolean[] | null): boolean => checked !== null && checked.every(Boolean);

const post = (url: string, body?: unknown): Promise<Response> =>
  chiefFetch(url, body === undefined ? { method: "POST" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

// The person's switch. On gets the tunnel program first (it can take a minute). A tunnel error: the
// error ("Sharing did not start.") and its cause, for two lines.
export async function setSharing(on: boolean): Promise<{ ok: true } | { ok: false; error: string; cause?: string }> {
  try {
    const res = await post("/api/sites/sharing", { on });
    if (res.ok) return { ok: true };
    const body = (await res.clone().json().catch(() => null)) as { cause?: unknown } | null;
    const error = await actionError(res, on ? "Turning sharing on" : "Turning sharing off");
    return typeof body?.cause === "string" && body.cause ? { ok: false, error, cause: body.cause } : { ok: false, error };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

// Share a kept site until 24 hours, 7 days or 30 days from now (30 days: the own mode only,
// shareUntilChoices). `checked`: each warning's box is on.
export async function shareSite(id: string, until: ShareUntil, checked: boolean): Promise<{ ok: true; until: number; link: string } | { ok: false; error: string }> {
  if (!SITE_ID_RE.test(id)) return { ok: false, error: "This site is not known" };
  try {
    const res = await post(`/api/sites/${id}/share`, { until, checked });
    if (!res.ok) return { ok: false, error: await actionError(res, "Sharing a site") };
    const body = (await res.json().catch(() => null)) as { until?: unknown; link?: unknown } | null;
    return typeof body?.until === "number" && isShareLink(body.link)
      ? { ok: true, until: body.until, link: body.link }
      : { ok: false, error: NO_ANSWER };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

export async function stopSharing(id: string): Promise<ActionResult> {
  if (!SITE_ID_RE.test(id)) return { ok: false, error: "This site is not known" };
  return act(`/api/sites/${id}/stop`, "Stopping the share");
}

export function stopAllSharing(): Promise<ActionResult> {
  return act("/api/sites/stop-all", "Stopping all sharing");
}

async function act(url: string, action: string): Promise<ActionResult> {
  try {
    const res = await post(url);
    return res.ok ? { ok: true } : { ok: false, error: await actionError(res, action) };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

// The warnings of one site's check (GET /api/sites/:id): one box each in the share dialog.
export async function fetchSiteWarnings(id: string): Promise<{ ok: true; warnings: SiteWarning[] } | { ok: false; error: string }> {
  if (!SITE_ID_RE.test(id)) return { ok: false, error: "This site is not known" };
  try {
    const res = await chiefFetch(`/api/sites/${id}`);
    if (!res.ok) return { ok: false, error: await actionError(res, "Reading the site") };
    const body = (await res.json().catch(() => null)) as { warnings?: unknown } | null;
    return Array.isArray(body?.warnings) ? { ok: true, warnings: body.warnings as SiteWarning[] } : { ok: false, error: NO_ANSWER };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

// ---------------------------------------------------------------- the own domain (spec item 5)

// The end of a share: 30 days only in the own mode. The end of a name of one site: also "stop"
// (until the person stops it).
export type ShareUntil = "24h" | "7d" | "30d";
export type NameUntil = ShareUntil | "stop";
export type DomainName = DomainView["names"][number];
// = server/sites/domain.ts LINKS: the site of the name for links.
const LINKS = "links";

export const OWN_DOMAIN_TITLE = "Your own domain";
export const OWN_DOMAIN_TEXT = "Use a tunnel of your Cloudflare account. Then your links do not change.";
export const TOKEN_STEP = "In Cloudflare, make a tunnel and copy its token.";
// "How": the steps in Cloudflare's dashboard, with its own menu names. Step 5 is for row 3.
export const HOW_STEPS: readonly string[] = Object.freeze([
  "Open Networking > Tunnels > Create a tunnel.",
  "Give the tunnel a name. Press Create Tunnel.",
  "The page shows an install command. Copy it: the token is in it. Paste the whole command or only the token.",
  "Later, the token is on the tunnel's Overview tab, under \"Tunnel token\".",
  "For a name: on the tunnel's Routes tab, press Add route > Published application. Write your subdomain and domain. As Service URL, paste the address of step 3.",
]);
export const ADDRESS_STEP = "In Cloudflare, send your name to this address:";
export const TOKEN_SAVED = "Token saved.";
export const CONNECTED = "Connected.";
export const LINKS_NAME = "Name for links";
export const SITE_NAMES_TITLE = "Names for one site";
export const SEARCH_ENGINES = "Let search engines find it";
export const PUBLIC_AT = "Public at";
// The lines of the second press (the confirm pattern of Settings > Sites).
export const TEST_LINKS_STOP = "Your test links stop.";
export const DELETE_IN_CLOUDFLARE = "Delete the tunnel in Cloudflare too.";
export const SHARED_LINKS_STOP = "Your shared links stop.";
// = server/sites/sharing.ts SHARE_LINES["not-token"]: an empty field is not sent.
const NOT_TOKEN = "This is not a tunnel token.";

// The words of an end choice (the share dialog's Until, the Until select of a site's name).
export const UNTIL_WORDS: Readonly<Record<NameUntil, string>> = Object.freeze({ "24h": "24 hours", "7d": "7 days", "30d": "30 days", stop: "I stop it" });
export const NAME_UNTILS: readonly NameUntil[] = Object.freeze(["24h", "7d", "30d", "stop"]);

// The domain of GET /api/sites, or undefined (another form: an older server; no block shows). A
// name that is not a DNS name is dropped (its host goes into a link).
const TUNNEL_STATES: ReadonlySet<unknown> = new Set(["connected", "stopped", "off"]);
function domainOf(v: unknown): DomainView | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.token !== "boolean" || !TUNNEL_STATES.has(o.tunnel) || typeof o.address !== "string" || !Array.isArray(o.names)) return undefined;
  const names: DomainName[] = [];
  for (const n of o.names as unknown[]) {
    const x = (n ?? {}) as Record<string, unknown>;
    if (!isDnsName(x.host) || typeof x.site !== "string" || !(x.site === LINKS || SITE_ID_RE.test(x.site))) continue;
    if (!(x.until === null || typeof x.until === "number")) continue;
    names.push({ host: x.host, site: x.site, until: x.until, index: x.index === true });
  }
  return {
    token: o.token, tunnel: o.tunnel as DomainView["tunnel"], address: o.address, names,
    ...(typeof o.error === "string" && o.error ? { error: o.error } : {}),
  };
}

// The name for links (only with a saved token), or null.
export const linksNameOf = (d: DomainView | undefined): string | null =>
  (d?.token ? d.names.find((n) => n.site === LINKS)?.host : undefined) ?? null;
// The own mode of a share: a saved token and a name for links. Only then is the link on the name,
// and "30 days" a choice.
export const ownMode = (d: DomainView | undefined): boolean => linksNameOf(d) !== null;
export const shareUntilChoices = (d: DomainView | undefined): ShareUntil[] => (ownMode(d) ? ["24h", "7d", "30d"] : ["24h", "7d"]);
// The names of one site each (only with a saved token), in the server's order.
export const siteNamesOf = (d: DomainView | undefined): DomainName[] => (d?.token ? d.names.filter((n) => n.site !== LINKS) : []);
// The names that show one site: "Public at https://<name> · until …" on its row, one line each.
export const namesOfSite = (d: DomainView | undefined, siteId: string): DomainName[] => siteNamesOf(d).filter((n) => n.site === siteId);
export const nameUrl = (host: string): string => `https://${host}`;
// Test links are live (a share and no saved token): Connect ends them, so it asks first.
export const testLinksLive = (rows: Pick<SiteRow, "share">[], d: DomainView | undefined): boolean => !d?.token && rows.some((r) => r.share !== undefined);

// "until 30 Nov 14:00" or "until you stop it".
export const nameUntilText = (until: number | null): string => (until === null ? "until you stop it" : `until ${dayTime(until)}`);
// A line of a site's row: "Public at https://www.example.com · until you stop it".
export const publicAtLine = (n: Pick<DomainName, "host" | "until">): string => `${PUBLIC_AT} ${nameUrl(n.host)} · ${nameUntilText(n.until)}`;

// The answer of a domain route: ok, or the server's line.
async function send(url: string, body: unknown, action: string): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const res = await post(url, body);
    if (!res.ok) return { ok: false, error: await actionError(res, action) };
    const b = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return b && b.ok === true ? { ok: true, body: b } : { ok: false, error: NO_ANSWER };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}
const done = (r: { ok: true } | { ok: false; error: string }): ActionResult => (r.ok ? { ok: true } : { ok: false, error: r.error });

// Connect (no token saved) or Replace (a token saved). The token goes in the body only; an empty
// field is not sent. The server takes the token also inside Cloudflare's install command.
export async function connectTunnel(token: string, replace: boolean): Promise<ActionResult> {
  const t = token.trim();
  if (!t) return { ok: false, error: NOT_TOKEN };
  return done(await send("/api/sites/tunnel", { action: replace ? "replace" : "connect", token: t }, "Connecting the tunnel"));
}

// "Connect again": the saved token, after the tunnel stopped.
export async function tunnelAgain(): Promise<ActionResult> {
  return done(await send("/api/sites/tunnel", { action: "again" }, "Connecting the tunnel"));
}

// Disconnect: the shares and the names of one site stop, the token is deleted.
export async function disconnectTunnel(): Promise<ActionResult> {
  return done(await send("/api/sites/tunnel", { action: "disconnect" }, "Disconnecting the tunnel"));
}

// The name for links (no end date, no search engines).
export async function saveLinksName(host: string): Promise<ActionResult> {
  return done(await send("/api/sites/names", { host: host.trim(), site: LINKS }, "Saving the name"));
}

// A name of one kept site. `checked`: each warning's box is on (a site with warnings needs it).
export async function addSiteName(o: { host: string; site: string; until: NameUntil; index: boolean; checked: boolean }): Promise<ActionResult> {
  if (!SITE_ID_RE.test(o.site)) return { ok: false, error: "This site is not known" };
  return done(await send("/api/sites/names", { host: o.host.trim(), site: o.site, until: o.until, index: o.index, checked: o.checked }, "Adding the name"));
}

// The routes of one saved name: a name that is not a DNS name is not sent.
const nameRoute = (host: string, what: "remove" | "check"): string | null => (isDnsName(host) ? `/api/sites/names/${encodeURIComponent(host)}/${what}` : null);

// The stop of a name: a site's name ("Stop sharing"), or the name for links (every share stops).
export async function removeName(host: string): Promise<ActionResult> {
  const url = nameRoute(host, "remove");
  if (!url) return { ok: false, error: "This name is not saved." };
  return done(await send(url, {}, "Removing the name"));
}

// "Check": the server asks the name for the listener's test file. The line is the server's.
export async function checkName(host: string): Promise<{ ok: true; reaches: boolean; line: string } | { ok: false; error: string }> {
  const url = nameRoute(host, "check");
  if (!url) return { ok: false, error: "This name is not saved." };
  const r = await send(url, {}, "Checking the name");
  if (!r.ok) return r;
  const { reaches, line } = r.body;
  return typeof reaches === "boolean" && typeof line === "string" && line ? { ok: true, reaches, line } : { ok: false, error: NO_ANSWER };
}
