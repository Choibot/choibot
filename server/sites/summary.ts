// server/sites/summary.ts — the words of a site's facts, the same in the Queue card, a ticket's
// Telegram text and Settings > Sites. Pure, no Node module: the UI imports it.
import type { SiteTicket, SiteWarning } from "../chief/queue/types.js";

type Facts = Pick<SiteTicket, "files" | "bytes" | "names" | "pictures" | "fonts">;
type Warned = Pick<SiteTicket, "warnings" | "checks" | "topLinks">;

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// "900 B", "340 KB", "1.2 MB".
export function siteSizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

// "12 files · 340 KB"
export const siteCountText = (s: Pick<Facts, "files" | "bytes">): string => `${plural(s.files, "file")} · ${siteSizeText(s.bytes)}`;

// "12 files · 340 KB · index.html, style.css, app.js, 9 pictures"
export function siteFilesLine(s: Facts): string {
  const more = s.files - s.names.length - s.pictures - s.fonts;
  const parts = [...s.names];
  if (s.pictures > 0) parts.push(plural(s.pictures, "picture"));
  if (s.fonts > 0) parts.push(plural(s.fonts, "font"));
  if (more > 0) parts.push(plural(more, "more file", "more files"));
  return `${siteCountText(s)} · ${parts.join(", ")}`;
}

const KIND_WORDS: Record<Exclude<SiteWarning["kind"], "top-links">, string> = {
  key: "a key", password: "a password", email: "an e-mail address",
};
const SHOWN = 3;

// One warning: "an e-mail address in about.html", "links from the top (/…) in index.html" (the share
// dialog's "I checked" boxes of Settings > Sites).
export function siteWarningLine(w: SiteWarning): string {
  return w.kind === "top-links" ? `links from the top (/…) in ${w.file}` : `${KIND_WORDS[w.kind]} in ${w.file}`;
}

function checksText(s: Warned, when: string): string | null {
  if (s.checks <= 0) return null;
  const shown = s.warnings.filter((w) => w.kind !== "top-links").slice(0, SHOWN)
    .map((w) => `${KIND_WORDS[w.kind as keyof typeof KIND_WORDS]} in ${w.file}`);
  const rest = s.checks - shown.length;
  return `${plural(s.checks, "thing")} to check${when}: ${shown.join("; ")}${rest > 0 ? `; and ${rest} more` : ""}`;
}

// "1 thing to check before you share: an e-mail address in about.html", or null.
export const siteChecksLine = (s: Warned): string | null => checksText(s, " before you share");

// A new version of a site that is shared now: one line in place of siteChecksLine. With no warning
// the share stays and the link opens the new files; with warnings Replace stops the share first
// (Sharing.replace). Links from the top keep their own line (siteTopLinksLine).
export function siteSharedReplaceLine(s: Warned): string {
  if (s.checks + s.topLinks <= 0) return "This site is shared: the link will open the new version.";
  const checks = checksText(s, "");
  return `This site is shared: Replace stops the sharing.${checks ? ` ${checks}` : ""}`;
}

// "This site uses links from the top (/…) in index.html. Build it with relative links.", or null.
export function siteTopLinksLine(s: Warned): string | null {
  if (s.topLinks <= 0) return null;
  const files = s.warnings.filter((w) => w.kind === "top-links").slice(0, SHOWN).map((w) => w.file);
  const rest = s.topLinks - files.length;
  return `This site uses links from the top (/…) in ${files.join(", ")}${rest > 0 ? ` and ${plural(rest, "more file")}` : ""}. Build it with relative links.`;
}

// The first line of a site ticket: "Site from agent "Shop front"", or for a new version of a kept
// site "New version of site "Landing page"".
export function siteHeadline(agentName: string, s: Pick<SiteTicket, "replaces" | "replacesTitle">): string {
  return s.replaces ? `New version of site "${s.replacesTitle ?? s.replaces}"` : `Site from agent "${agentName}"`;
}

// The second line: "Landing page: the new landing page, ready to look at." The body's first letter
// goes to lower case when the second one is lower case too (not for "API …" or "I …").
export function siteAskLine(title: string, body: string): string {
  const b = body.trim();
  if (!b) return title;
  const low = b.length > 1 && b[1] === b[1]!.toLowerCase() && b[1] !== b[1]!.toUpperCase() ? b[0]!.toLowerCase() + b.slice(1) : b;
  return `${title}: ${low}`;
}
