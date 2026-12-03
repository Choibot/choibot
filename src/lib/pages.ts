// src/lib/pages.ts — the pinned pages in the browser (spec item 2): the four person-only routes of
// server/pages/api.ts, and the words of a page's header (the same words as a widget box's head). A page
// is a widget that the person keeps in the sidebar; its content, refresh and actions use the widget
// routes (src/lib/widgets.ts).
import type { PageRecord } from "../../server/pages/store"; // type-only: store.ts has node imports
import { chiefFetch, refusalSentence } from "./chief";
import { ageText } from "./parts";
import type { WidgetInfo } from "./widgets";

// = server/pages/store.ts (a node module; pages.test.ts checks that they agree).
export const MAX_PAGES = 12;
export const PAGE_ID_RE = /^p[a-z0-9]{9}$/;
export const FULL_ERR = "You have 12 pages. Unpin one first.";
export const TITLE_MAX = 80;
export const NAME_ERR = "A page name is 1 to 80 characters on one line.";
// = server/widgets/api.ts: a kept widget's 409 answers.
export const AGENT_GONE = "The agent of this page is deleted.";
export const UNPIN_FIRST = "Unpin this page first.";

// widget null: the widget is gone, or the server could not read it. agentGone: the agent is deleted.
export type PageView = PageRecord & { agentGone: boolean; widget: WidgetInfo | null };
// = server/pages/api.ts: a widget of a worker that is not deleted and not pinned (GET /api/pages/all).
export type OtherPage = { agentId: string; agentTitle: string; widget: WidgetInfo };

// The console has no chief, so no paired device: no page and no Pin action.
export class PagesOff extends Error {
  constructor() {
    super("Pages need a paired device.");
    this.name = "PagesOff";
  }
}

// `signal`: stops the request (patchPage only; a move in the sidebar has a time limit).
type Deps = { fetch?: typeof fetch; storage?: Pick<Storage, "getItem"> | null; signal?: AbortSignal };
type Body = Record<string, unknown> | null;

const url = (id?: string): string => (id ? `/api/pages/${encodeURIComponent(id)}` : "/api/pages");
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function call<T>(path: string, init: RequestInit | undefined, deps: Deps): Promise<T> {
  const res = await chiefFetch(path, init, deps);
  const b = (await res.json().catch(() => null)) as Body;
  if (res.ok) return b as T;
  if (res.status === 403 && b?.error === "needs-chief") throw new PagesOff();
  throw new Error(refusalSentence(res.status, b as { error?: string } | null, "Pages") ?? (typeof b?.error === "string" ? b.error : `The console answered HTTP ${res.status}.`));
}

export async function listPages(deps: Deps = {}): Promise<PageView[]> {
  return (await call<{ pages: PageView[] }>(url(), undefined, deps)).pages;
}

export async function listOtherPages(deps: Deps = {}): Promise<OtherPage[]> {
  return (await call<{ others: OtherPage[] }>("/api/pages/all", undefined, deps)).others;
}

export async function pinPage(agentId: string, widgetId: string, deps: Deps = {}): Promise<PageView> {
  return (await call<{ page: PageView }>(url(), json("POST", { agentId, widgetId }), deps)).page;
}

export async function patchPage(id: string, p: { title?: string; order?: number }, deps: Deps = {}): Promise<PageView> {
  return (await call<{ page: PageView }>(url(id), { ...json("PATCH", p), signal: deps.signal }, deps)).page;
}

export async function unpinPage(id: string, deps: Deps = {}): Promise<void> {
  await call<{ ok: true }>(url(id), { method: "DELETE" }, deps);
}

export function pageOf(list: PageView[], agentId: string, widgetId: string): PageView | undefined {
  return list.find((p) => p.agentId === agentId && p.widgetId === widgetId);
}

// The list with the page `id` at `index` (clamped to the list); the others move to make room, as in
// the server's PATCH order. An unknown id, or a page already at that place: the same list.
export function moveTo<T extends { id: string }>(list: T[], id: string, index: number): T[] {
  const from = list.findIndex((p) => p.id === id);
  if (from < 0) return list;
  const to = Math.max(0, Math.min(index, list.length - 1));
  if (to === from) return list;
  const next = list.filter((_, i) => i !== from);
  next.splice(to, 0, list[from]);
  return next;
}

// The drag of a page row in the sidebar (desktop). `id`: the dragged page; `over`: the index of the
// row under the pointer. Null: no page drag (a drag from outside the group is not taken).
export type PageDrag = { id: string; over: number | null } | null;

// dragover on row i: taken (preventDefault) only during a page drag; row i is then `over`. The same
// state comes back when nothing changes (no new render).
export function dragOverRow(d: PageDrag, i: number): { take: boolean; next: PageDrag } {
  if (!d) return { take: false, next: d };
  return { take: true, next: d.over === i ? d : { ...d, over: i } };
}

// The pointer left row i: the mark goes only when row i has it.
export function dragLeaveRow(d: PageDrag, i: number): PageDrag {
  return d && d.over === i ? { ...d, over: null } : d;
}

// A drop on row i: the dragged page goes to the place of row i (movePage). Null: not a page drag.
export function dropOnRow(d: PageDrag, i: number): { id: string; index: number } | null {
  return d ? { id: d.id, index: i } : null;
}

// The line on row i under the pointer: above it when the page comes from below, under it when the
// page comes from above. None on the dragged page's own row.
export function dropSide(list: { id: string }[], d: PageDrag, i: number): "before" | "after" | undefined {
  if (!d || d.over !== i) return undefined;
  const from = list.findIndex((p) => p.id === d.id);
  return from < 0 || from === i ? undefined : i < from ? "before" : "after";
}

// The Pin item of a widget: "pinned" (its page is in the list), "full" (12 pages), else "off".
export type PinState = "off" | "pinned" | "full";
export function pinStateOf(list: PageView[], agentId: string, widgetId: string): PinState {
  return pageOf(list, agentId, widgetId) ? "pinned" : list.length >= MAX_PAGES ? "full" : "off";
}

// = pageTitle of server/pages/store.ts: a name the person types, trimmed, 1 to 80 characters, no
// control character. Null: refused (the server answers NAME_ERR).
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
export function pageName(v: string): string | null {
  const t = v.trim();
  return t.length >= 1 && t.length <= TITLE_MAX && !CONTROL_RE.test(t) ? t : null;
}

// The time of a widget's last update: its data, else its page (= server/pages/api.ts).
export const updatedAt = (w: WidgetInfo): number => w.dataMtime ?? w.htmlMtime;

// The widgets that are not pinned and are not in `list` (a pin can show in the pinned list one read
// before it leaves the other list).
export function othersOf(list: PageView[], others: OtherPage[]): OtherPage[] {
  return others.filter((o) => !pageOf(list, o.agentId, o.widget.id));
}

// The count on the sidebar's "All pages" row: the pinned pages and the other widgets.
export function allCount(list: PageView[], others: OtherPage[]): number {
  return list.length + othersOf(list, others).length;
}

// What the "page" view shows: the All pages list, a pinned page, or a widget that is not pinned.
// `fromAll`: the page was opened from the All pages list (the phone's back arrow goes to it).
export type PageSel = { kind: "all" } | { kind: "page"; id: string; fromAll?: boolean } | { kind: "widget"; agentId: string; widgetId: string };
export type PageShown = { kind: "all" } | { kind: "page"; page: PageView } | { kind: "widget"; other: OtherPage };

// A widget that is pinned shows as its page. Null: the page or the widget is not in the lists.
export function shownOf(sel: PageSel, list: PageView[], others: OtherPage[]): PageShown | null {
  if (sel.kind === "all") return sel;
  if (sel.kind === "page") {
    const page = list.find((p) => p.id === sel.id);
    return page ? { kind: "page", page } : null;
  }
  const page = pageOf(list, sel.agentId, sel.widgetId);
  if (page) return { kind: "page", page };
  const other = others.find((o) => o.agentId === sel.agentId && o.widget.id === sel.widgetId);
  return other ? { kind: "widget", other } : null;
}

// The age of a widget's last update, in the age format of the parts (lib/parts ageText): "12 s ago",
// "6 min ago". "" for no update yet.
export function updatedAgo(lastAt: number | null | undefined, now: number): string {
  return typeof lastAt === "number" && Number.isFinite(lastAt) ? `${ageText(now - lastAt)} ago` : "";
}

// The line after a widget's title, one wording for the box head (WidgetFrame) and the page head
// (byLine): "x · updated 12 s ago", "x · asked agent…", "x (deleted) · still updates". x is the
// console's title of the agent; with no name the line has no name part. `updated`: updatedAgo ("" for
// no update yet). A deleted agent's widget still runs its scripts (spec question 2, way a): its line
// says so, with no age and no "asked".
// headParts gives the line in three parts for the box head's drawing: the name, the mark " (deleted)"
// (its own span, which never gives way) and the rest. name + mark + rest = headLine.
export type HeadParts = { name: string; mark: string; rest: string };
export function headParts(agentName: string | undefined, updated: string, asked: boolean, agentGone = false): HeadParts {
  const name = agentName || "";
  const mark = name && agentGone ? " (deleted)" : "";
  const when = agentGone ? "still updates" : asked ? "asked agent…" : updated ? `updated ${updated}` : "";
  return { name, mark, rest: when && name ? ` · ${when}` : when };
}
export function headLine(agentName: string | undefined, updated: string, asked: boolean, agentGone = false): string {
  const p = headParts(agentName, updated, asked, agentGone);
  return p.name + p.mark + p.rest;
}

// The line under a page's title: headLine's words; "x (deleted)" when the agent is deleted and its
// widget is gone. `updated`: updatedAgo (null or "": no update yet).
export function byLine(p: Pick<PageView, "agentTitle" | "agentGone" | "widget">, updated: string | null, asked = false): string {
  if (p.agentGone && !p.widget) return `${p.agentTitle} (deleted)`;
  return headLine(p.agentTitle, updated ?? "", asked, p.agentGone);
}

// The line at the agent's Delete while it asks "Sure?": its pinned pages stay. Null: no page.
export function keepLine(list: PageView[], agentId: string): string | null {
  const n = list.filter((p) => p.agentId === agentId).length;
  if (n === 0) return null;
  return n === 1 ? "Its 1 page stays and keeps its updates." : `Its ${n} pages stay and keep their updates.`;
}

// The red dot: the last update of the page's widget failed.
export function pageFailed(p: PageView): boolean {
  return p.widget?.status?.ok === false;
}
