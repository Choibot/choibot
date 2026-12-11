// src/lib/richTicket.ts — the page of a ticket's rich part, as the Queue shows it. The agent wrote
// the content, and the Queue holds the user's device token and the answer and Merge buttons, so
// this file and the frame of QueueRich.tsx are the SECOND wall (the first: the server's check,
// server/chief/queue/rich.ts). This wall holds with any content at all:
//   - the frame is <iframe sandbox=""> (RICH_SANDBOX): no script runs, no form is sent, no popup
//     opens, the top page cannot be moved, the origin is opaque (no cookie, no storage, no parent),
//     and with no script allowed a <meta refresh> does nothing;
//   - the page's policy (RICH_CSP) allows no request at all: only inline CSS, data: images and
//     data: fonts (the console's own two fonts);
//   - the page sits in a second frame, inside a small page of the console with the same policy.
//     A policy cannot stop a page that moves ITSELF to an address (a link that got through), but
//     the policy of the page AROUND a frame can: the outer page allows no frame address at all,
//     so the agent's page cannot go anywhere, also not on a press of the user.
// No script of the console runs in the frame either, so nothing in it can post to the Queue.
// Pure: no DOM (the component reads the colours and the fonts).
import { chiefFetch } from "./chief";

/** The frame's sandbox: empty. Never add a keyword (allow-scripts, allow-same-origin, …). */
export const RICH_SANDBOX = "";
/** No request leaves the frame: no outside image, font, CSS, frame or connection. */
export const RICH_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

export type RichPageData = { css: string; html: string; height?: number };

// The console's colour tokens the page gets as CSS variables (globals.css), read at render time
// for the theme that shows: the page follows the theme with no second fetch.
export const RICH_TOKENS = [
  "--bg-0", "--bg-1", "--bg-2", "--bg-3", "--line", "--line-2", "--ink-0", "--ink-1", "--ink-2",
  "--ok", "--err", "--warn", "--turn", "--idle", "--add", "--del",
] as const;
const TOKEN_VALUE = /^[#\w\s.,()%/-]{1,80}$/;

// The base style: a ticket page looks like the console with little CSS of its own.
// Classes: .callout, .badge, .dot (.ok .warn .err .run), .cols (two columns, one under 520 px),
// .label, .muted, .num, .add, .del, ul.checks (li.done, li.todo, li.fail). A table scrolls
// sideways inside the frame. A link is text and its address (`[data-link]`, `.link-addr`).
export const RICH_BASE_CSS = `
*{box-sizing:border-box}
html{font:400 14px/1.6 "Console Sans",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--ink-1);background:var(--bg-1);-webkit-text-size-adjust:100%;letter-spacing:-0.003em}
body{margin:0;padding:18px 0 20px;overflow-wrap:break-word;text-align:left}
body>:first-child{margin-top:0}
body>:last-child{margin-bottom:0}
h1,h2,h3,h4,h5,h6{margin:22px 0 8px;color:var(--ink-0);font-weight:600;line-height:1.35;letter-spacing:-0.01em}
h1{font-size:20px;letter-spacing:-0.015em}
h2{font-size:16px}
h3{font-size:14px}
h4,h5,h6{font-size:13px;color:var(--ink-1)}
h1+p,h2+p,h3+p{margin-top:0}
p{margin:0 0 12px}
strong,b{color:var(--ink-0);font-weight:600}
small,.muted{color:var(--ink-2)}
small{font-size:12px}
.label{display:block;margin:0 0 6px;color:var(--ink-2);font-size:12px;font-weight:500}
ul,ol{margin:0 0 12px;padding-left:22px}
li{margin:4px 0;padding-left:2px}
li::marker{color:var(--ink-2)}
hr{border:none;border-top:1px solid var(--line);margin:18px 0}
blockquote{margin:0 0 12px;padding:2px 14px;border-left:3px solid var(--line-2);color:var(--ink-1)}
code,kbd,samp,pre{font-family:"Console Mono",ui-monospace,"SF Mono",Menlo,monospace;font-size:12px}
code,kbd{padding:1px 6px;border:1px solid var(--line);border-radius:5px;background:var(--bg-2);color:var(--ink-0);overflow-wrap:anywhere}
pre{margin:4px 0 14px;padding:12px 14px;border:1px solid var(--line);border-radius:8px;background:var(--bg-2);color:var(--ink-0);line-height:1.6;overflow-x:auto}
pre code{padding:0;border:none;background:none}
img{max-width:100%;height:auto;border-radius:6px}
table{width:100%;margin:4px 0 16px;border:1px solid var(--line-2);border-radius:8px;border-collapse:separate;border-spacing:0;overflow:hidden;font-size:13px;line-height:1.45}
th,td{padding:9px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:var(--bg-2);color:var(--ink-1);font-size:12px;font-weight:500;white-space:nowrap;border-bottom-color:var(--line-2)}
td{color:var(--ink-0)}
tr:last-child>td{border-bottom:none}
td code,th code{overflow-wrap:normal;white-space:nowrap}
caption{padding:0 0 6px;color:var(--ink-2);font-size:12px;text-align:left}
details{margin:0 0 12px;padding:8px 12px;border:1px solid var(--line);border-radius:8px}
summary{color:var(--ink-0);font-weight:500;cursor:pointer}
details[open]>summary{margin-bottom:6px}
[data-link]{color:var(--ink-0);text-decoration:underline;text-decoration-color:var(--line-2);text-underline-offset:2px}
.link-addr{color:var(--ink-2);font-size:12px;overflow-wrap:anywhere}
.callout{margin:0 0 14px;padding:12px 14px;border:1px solid color-mix(in srgb,var(--turn) 30%,transparent);border-radius:8px;background:color-mix(in srgb,var(--turn) 8%,var(--bg-1));color:var(--ink-0)}
.callout.warn{border-color:color-mix(in srgb,var(--warn) 35%,transparent);background:color-mix(in srgb,var(--warn) 9%,var(--bg-1))}
.callout.ok{border-color:color-mix(in srgb,var(--ok) 32%,transparent);background:color-mix(in srgb,var(--ok) 8%,var(--bg-1))}
.callout.err{border-color:color-mix(in srgb,var(--err) 32%,transparent);background:color-mix(in srgb,var(--err) 8%,var(--bg-1))}
.callout>:last-child{margin-bottom:0}
.callout>strong:first-child{display:block;margin-bottom:2px}
.badge{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:6px;background:var(--bg-2);color:var(--ink-1);font-size:12px;font-weight:500;line-height:1;white-space:nowrap;vertical-align:middle}
.dot{display:inline-block;flex:none;width:7px;height:7px;border-radius:50%;background:var(--idle);vertical-align:middle}
.dot.ok{background:var(--ok)}.dot.warn{background:var(--warn)}.dot.err{background:var(--err)}.dot.run{background:var(--turn)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:0 0 14px}
.cols>*{min-width:0;padding:12px 14px;border:1px solid var(--line-2);border-radius:8px;background:var(--bg-1)}
.cols>*>:last-child{margin-bottom:0}
@media (max-width:520px){.cols{grid-template-columns:1fr}}
@media (max-width:520px){table{display:block;max-width:100%;width:fit-content;overflow-x:auto}}
.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.add{color:var(--add)}.del{color:var(--del)}
ul.checks{padding-left:0;list-style:none}
ul.checks li{position:relative;padding-left:26px}
ul.checks li::before{content:"";position:absolute;left:0;top:4px;width:15px;height:15px;border:1.5px solid var(--line-2);border-radius:50%}
ul.checks li.done::before{border-color:var(--ok);background:var(--ok)}
ul.checks li.done::after{content:"";position:absolute;left:5.5px;top:7px;width:4px;height:7px;border:solid var(--bg-1);border-width:0 1.6px 1.6px 0;transform:rotate(45deg)}
ul.checks li.fail::before{border-color:var(--err);background:var(--err)}
ul.checks li.fail::after{content:"";position:absolute;left:4px;top:8px;width:8px;height:8px;background:linear-gradient(45deg,transparent 42%,var(--bg-1) 42% 58%,transparent 58%),linear-gradient(-45deg,transparent 42%,var(--bg-1) 42% 58%,transparent 58%)}
`;

const HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${RICH_CSP}">`;
const escapeAttr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const escapeText = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// The page alone in a tab (server/chief/queue/pageTab.ts): a column of the ticket's width, centred.
const TAB_CSS = "body{max-width:840px;margin:0 auto;padding:32px 24px 48px}@media (max-width:600px){body{padding:20px 16px 32px}}";

/**
 * The whole text for the `srcdoc` of the Queue's frame: the console's outer page, and in it the
 * frame with the agent's page. In both pages the policy is the first thing in the head, before
 * any text of the agent. `fontCss` is the console's own @font-face rules with data: addresses
 * ("" = the system's fonts). `tab`: the same two pages for a tab of their own (the server's
 * pageTab.ts), with the ticket's title as the tab's name and the page in a centred column.
 * In the Queue the inner frame is the page's full height (richFullHeight) also when the outer
 * frame is folded: the fold cuts the page and shows no scroll bar of its own.
 */
export function richDoc(page: RichPageData, o: { theme: "light" | "dark"; tokens: Record<string, string>; fontCss?: string; tab?: { title: string } }): string {
  const scheme = o.theme === "light" ? "light" : "dark";
  const tokens = RICH_TOKENS.map((t) => (TOKEN_VALUE.test(o.tokens[t] ?? "") ? `${t}:${o.tokens[t]!.trim()};` : "")).join("");
  const inner =
    `${HEAD}<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style>${o.fontCss ?? ""}:root{color-scheme:${scheme};${tokens}}${RICH_BASE_CSS}${o.tab ? TAB_CSS : ""}</style>` +
    `<style>${page.css}</style></head><body>${page.html}</body></html>`;
  const title = o.tab ? `<title>${escapeText(o.tab.title.replace(/\s+/g, " ").trim() || "Page from the agent")}</title>` : "";
  const frameHeight = o.tab ? "height:100%" : `height:100%;min-height:${richFullHeight(page.height)}px`;
  return (
    `${HEAD}${title}<style>:root{color-scheme:${scheme}}html,body{height:100%;margin:0;overflow:hidden}iframe{display:block;width:100%;${frameHeight};border:0}</style></head>` +
    `<body><iframe sandbox="${RICH_SANDBOX}" srcdoc="${escapeAttr(inner)}" title="Page from the agent"></iframe></body></html>`
  );
}

// The frame's height: the agent's wish or a default, with a cap until the user expands it. No
// script runs in the frame, so the console cannot measure the page: a taller page scrolls inside.
export const RICH_DEFAULT_HEIGHT = 360, RICH_CAP_HEIGHT = 480;
/** The page's whole height in px: the agent's wish (80 to 2000) or the default. */
export function richFullHeight(height: number | undefined): number {
  return typeof height === "number" && Number.isFinite(height) ? Math.min(Math.max(Math.round(height), 80), 2000) : RICH_DEFAULT_HEIGHT;
}
export function richHeight(height: number | undefined, expanded: boolean): string {
  const h = richFullHeight(height);
  return expanded ? `max(${h}px, 80vh)` : `${Math.min(h, RICH_CAP_HEIGHT)}px`;
}
/** The frame shows only the top of a page that is taller than the cap: the Queue draws a fade at the cut. */
export const richFolded = (height: number | undefined, expanded: boolean): boolean => !expanded && richFullHeight(height) > RICH_CAP_HEIGHT;

// = server/chief/queue/pageTab.ts: the one-use address of a page in a tab of its own.
const PAGE_TAB_URL_RE = /^\/page-tab\/[0-9a-f]{64}$/;
/** POST /api/queue/:id/page/tab (the person only): the address of a new tab with the page, or null.
 * The server builds the tab from its own checked copy: the browser sends only the theme. An answer
 * of another form is not used. */
export async function pageTabUrl(id: string, theme: "light" | "dark", deps: { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null } = {}): Promise<string | null> {
  try {
    const res = await chiefFetch(`/api/queue/${encodeURIComponent(id)}/page/tab`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ theme }),
    }, deps);
    if (!res.ok) return null;
    const url = ((await res.json().catch(() => null)) as { url?: unknown } | null)?.url;
    return typeof url === "string" && PAGE_TAB_URL_RE.test(url) ? url : null;
  } catch {
    return null;
  }
}

// GET /api/queue/:id/page: the checked page of an item, or null when it cannot be shown.
export async function fetchRichPage(id: string, deps: { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null } = {}): Promise<RichPageData | null> {
  const res = await chiefFetch(`/api/queue/${encodeURIComponent(id)}/page`, undefined, deps);
  if (!res.ok) return null;
  const b = (await res.json()) as Partial<RichPageData> | null;
  if (!b || typeof b.html !== "string" || typeof b.css !== "string") return null;
  return typeof b.height === "number" ? { css: b.css, html: b.html, height: b.height } : { css: b.css, html: b.html };
}
