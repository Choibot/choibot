// server/sites/check.ts — the check of a site that an agent offers (spec item 4b). Pure: no I/O.
// - checkSiteNames: the file list before any copy (count, names, depth, types, index.html).
// - fileTooLarge / siteTooLarge: the lines of the size limits, which the copy enforces.
// - scanSiteFile: warnings in the text of a copied file, never a refusal.
// - siteContentType: the content type of a file by its ending, from the fixed list (4c and 4d
//   serve the copy with it).
// - siteSummary: the facts that the ticket's card shows.
// A refusal is one short line that names the file. A warning names the file and the kind, never
// the text that it found.
import type { SiteTicket, SiteWarning } from "../chief/queue/types.js";

export const SITE_MAX_FILES = 200;
export const SITE_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const SITE_MAX_BYTES = 25 * 1024 * 1024;
export const SITE_MAX_DEPTH = 8;
// The longest name of one file or folder, in bytes (the usual limit of a file system).
const NAME_MAX_BYTES = 255;
// The longest part of a name in a refusal line.
const SHOWN_NAME_MAX = 80;

type Group = "page" | "style" | "script" | "data" | "text" | "picture" | "font" | "pdf";
const TYPES: Record<string, { type: string; group: Group }> = {
  html: { type: "text/html; charset=utf-8", group: "page" },
  htm: { type: "text/html; charset=utf-8", group: "page" },
  css: { type: "text/css; charset=utf-8", group: "style" },
  js: { type: "text/javascript; charset=utf-8", group: "script" },
  mjs: { type: "text/javascript; charset=utf-8", group: "script" },
  json: { type: "application/json", group: "data" },
  webmanifest: { type: "application/manifest+json", group: "data" },
  txt: { type: "text/plain; charset=utf-8", group: "text" },
  md: { type: "text/markdown; charset=utf-8", group: "text" },
  png: { type: "image/png", group: "picture" },
  jpg: { type: "image/jpeg", group: "picture" },
  jpeg: { type: "image/jpeg", group: "picture" },
  gif: { type: "image/gif", group: "picture" },
  webp: { type: "image/webp", group: "picture" },
  avif: { type: "image/avif", group: "picture" },
  svg: { type: "image/svg+xml", group: "picture" },
  ico: { type: "image/x-icon", group: "picture" },
  woff: { type: "font/woff", group: "font" },
  woff2: { type: "font/woff2", group: "font" },
  ttf: { type: "font/ttf", group: "font" },
  otf: { type: "font/otf", group: "font" },
  pdf: { type: "application/pdf", group: "pdf" },
};

// The content type of each ending on the list (lower case). 4c and 4d serve a copy with this map.
export const SITE_CONTENT_TYPES: Readonly<Record<string, string>> =
  Object.freeze(Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, v.type])));

// The endings that are named in a refusal, so the line says what the file is.
const NAMED: [string, ReadonlySet<string>][] = [
  ["source maps are not part of a site", new Set(["map"])],
  ["archives are not part of a site", new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar"])],
  ["programs are not part of a site", new Set(["exe", "dll", "so", "dylib", "bin", "elf", "com", "msi", "dmg", "app", "apk", "deb", "rpm",
    "jar", "wasm", "sh", "bash", "zsh", "bat", "cmd", "ps1", "php", "py", "pl", "rb", "cgi"])],
  ["videos are not part of a site", new Set(["mp4", "webm", "mov", "avi", "mkv", "m4v", "ogv", "wmv", "flv", "mpg", "mpeg"])],
];

// The ending of the last name of a path, in lower case; null for a name with no ending or a name
// that starts with a dot.
function endingOf(path: string): string | null {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  return base.slice(dot + 1).toLowerCase();
}
const groupOf = (path: string): Group | null => {
  const e = endingOf(path);
  return e !== null && Object.hasOwn(TYPES, e) ? TYPES[e]!.group : null;
};

export function siteContentType(path: string): string | null {
  const e = endingOf(path);
  return e !== null && Object.hasOwn(TYPES, e) ? TYPES[e]!.type : null;
}

// A name as a refusal line shows it: in quotes, every character that is not printable ASCII as an
// escape, and at most SHOWN_NAME_MAX characters.
export function quoteName(name: string): string {
  let inner = JSON.stringify(name).slice(1, -1)
    .replace(/[^\x20-\x7e]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (inner.length > SHOWN_NAME_MAX) inner = `${inner.slice(0, SHOWN_NAME_MAX - 1)}…`;
  return `"${inner}"`;
}

const NAME_RE = /^[A-Za-z0-9._-]+$/;

// The refusal of one path, or null when it may be part of a site.
function nameRefusal(path: string): string | null {
  const parts = path.split("/");
  for (const p of parts) {
    if (p.startsWith(".")) return `${quoteName(path)}: a name that starts with a dot is not part of a site.`;
    if (!NAME_RE.test(p)) return `${quoteName(path)}: a name may have only letters, digits, ".", "_" and "-".`;
    if (Buffer.byteLength(p) > NAME_MAX_BYTES) return `${quoteName(path)}: a name is too long.`;
  }
  const depth = parts.length - 1;
  if (depth > SITE_MAX_DEPTH) return `${quoteName(path)} is ${depth} folders deep. The limit is ${SITE_MAX_DEPTH}.`;
  if (groupOf(path) !== null) return null;
  const e = endingOf(path);
  const named = e === null ? undefined : NAMED.find(([, set]) => set.has(e));
  return `${quoteName(path)}: ${named ? named[0] : "this type of file is not part of a site"}.`;
}

// The check of the list that `queue add` sends, before any file is read: null when it passes,
// else the line that says why not (the first problem found).
export function checkSiteNames(files: readonly string[]): string | null {
  if (files.length > SITE_MAX_FILES) return `The site has ${files.length} files. The limit is ${SITE_MAX_FILES}.`;
  const seen = new Set<string>();
  for (const f of files) {
    const why = nameRefusal(f);
    if (why !== null) return why;
    if (seen.has(f)) return `${quoteName(f)} is in the list twice.`;
    seen.add(f);
  }
  if (!seen.has("index.html")) return "The site has no index.html at the top of its folder.";
  return null;
}

export const fileTooLarge = (path: string): string => `${quoteName(path)} is larger than 5 MB, the limit for one file.`;
export const siteTooLarge = (): string => "The site is larger than 25 MB, the limit for one site.";

// ---- The scan ----

// Each quantifier has an upper bound, so a long run of one character costs a bounded amount of work
// at each place where a match can start. The scan is synchronous: no pattern may read a long run
// again from many places in it. The token (eyJ…) and the address patterns read past characters that
// \b counts as a start ("-", "."), so they start only where a run of their own characters starts
// (a lookbehind on the same class). Each other pattern either matches once its run is long, or reads
// a class in which no new start can be.
const KEY_RE = new RegExp([
  "-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----",
  "\\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,200}",
  "\\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,200}",
  "\\bgh[pousr]_[A-Za-z0-9]{36,200}",
  "\\bgithub_pat_[A-Za-z0-9_]{22,200}",
  "\\bAKIA[0-9A-Z]{16}\\b",
  "\\bxox[abposr]-[A-Za-z0-9-]{10,200}",
  "\\bglpat-[A-Za-z0-9_-]{20,200}",
  "\\bAIza[0-9A-Za-z_-]{35}",
  "\\bnpm_[A-Za-z0-9]{36}\\b",
  "(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,2000}\\.eyJ[A-Za-z0-9_-]{8,4000}\\.[A-Za-z0-9_-]{8,2000}",
].join("|"));
// password: "…", "password": "…", pwd = '…' (a quoted value of 4 or more characters), and
// password=… with no space (a text or a link; not a read of a field or a call).
const PASSWORD_RE = new RegExp([
  "\\b(?:password|passwd|pwd)[\"']?\\s{0,20}[:=]\\s{0,20}[\"'`][^\"'`\\s]{4,200}[\"'`]",
  "\\b(?:password|passwd|pwd)=[^\\s\"'`<>&;,(){}=.]{6,200}(?![(\\w])",
].join("|"), "i");
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.([A-Za-z]{2,24})\b/g;
// A picture name with "@2x" and a file ending (".png") is a file, not an address.
const FILE_ENDING_TLD = new Set([...Object.keys(TYPES), "map"]);
const TOP_LINK_RES = [
  /\b(?:href|src|srcset|action|formaction|poster|background)\s{0,20}=\s{0,20}["']?\s{0,20}\/(?!\/)/i,
  /\burl\(\s{0,20}["']?\s{0,20}\/(?!\/)/i,
  /@import\s{1,20}["']\/(?!\/)/i,
];

function hasEmail(text: string): boolean {
  EMAIL_RE.lastIndex = 0;
  for (let m = EMAIL_RE.exec(text); m !== null; m = EMAIL_RE.exec(text)) {
    if (!FILE_ENDING_TLD.has(m[1]!.toLowerCase())) return true;
  }
  return false;
}

// The kinds of warning in one copied file, in a fixed order, each once. Only text files are
// scanned (pages, styles, scripts, data, text, svg); links from the top only in pages and styles.
export function scanSiteFile(path: string, bytes: Uint8Array): SiteWarning["kind"][] {
  const g = groupOf(path);
  const svg = endingOf(path) === "svg";
  if (g === null || g === "font" || g === "pdf" || (g === "picture" && !svg)) return [];
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
  const out: SiteWarning["kind"][] = [];
  if (KEY_RE.test(text)) out.push("key");
  if (PASSWORD_RE.test(text)) out.push("password");
  if (hasEmail(text)) out.push("email");
  if ((g === "page" || g === "style") && TOP_LINK_RES.some((re) => re.test(text))) out.push("top-links");
  return out;
}

// ---- The card's facts ----

const NAMES_SHOWN = 3;

// The file count, the size, up to 3 names of pages, styles, scripts and other files (index.html
// first, then in the list's order), and the pictures and fonts by count.
export function siteSummary(files: readonly { path: string; size: number }[]): Pick<SiteTicket, "files" | "bytes" | "names" | "pictures" | "fonts"> {
  let pictures = 0, fonts = 0, bytes = 0;
  const others: string[] = [];
  for (const f of files) {
    bytes += f.size;
    const g = groupOf(f.path);
    if (g === "picture") pictures += 1;
    else if (g === "font") fonts += 1;
    else others.push(f.path);
  }
  const names = [...others.filter((p) => p === "index.html"), ...others.filter((p) => p !== "index.html")].slice(0, NAMES_SHOWN);
  return { files: files.length, bytes, names, pictures, fonts };
}
