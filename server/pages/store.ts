// server/pages/store.ts — the pin list: the widgets the person keeps as pages in the sidebar.
//
// One file, <pagesDataDir>/pages.json = { v: 1, pages: PageRecord[] }, private to the console
// account (folder 0700, file 0600), apart from the widgets folder: only the console writes it.
// Every read and write
// goes through one chain per file (server/chief/files.ts), so a pin and an unpin at the same time
// cannot lose each other.
//
// At most MAX_PAGES pages, one page per (agent, widget). The order is dense: 0..n-1.
//
// A missing file is no page. A file that is there but is not JSON, has no list of pages, or has a
// page record of a bad shape, is an error and is never written over: the widgets' keep set comes
// from this list, so a broken file must stop the delete of a kept folder, not allow it.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { atomicWrite, onChain } from "../chief/files.js";
import { isAgentId } from "../ids.js";
import { isWidgetId } from "../widgets/paths.js";

export const MAX_PAGES = 12;
export const PAGE_ID_RE = /^p[a-z0-9]{9}$/;
export const FULL_ERR = "You have 12 pages. Unpin one first.";
// A pin ticket for a widget that is a page already (server/pages/pin.ts, server/chief/queue/add.ts).
export const ALREADY_PAGE = "This widget is already a page.";
export const TITLE_MAX = 80;
export const NAME_ERR = `A page name is 1 to ${TITLE_MAX} characters on one line.`;

export type PageRecord = { id: string; agentId: string; widgetId: string; title: string; agentTitle: string; pinnedAt: number; device: string; order: number };
// A pin with an agent id or a widget id that is not valid (the list never holds such a record).
export const BAD_ID_ERR = "Not a valid agent or widget id.";

export type PinResult = { ok: true; page: PageRecord; created: boolean } | { ok: false; code: 400 | 409; error: string };

type PinFile = { v: 1; pages: PageRecord[] };

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_ALL_RE = /[\u0000-\u001f\u007f]/g;
const ID_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789";

// A title the person types: trimmed, 1 to 80 characters, no control character. Null: refused.
export function pageTitle(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= TITLE_MAX && !CONTROL_RE.test(t) ? t : null;
}

// A title that comes from the widget (its meta title): made fit for the list, never refused.
function cleanTitle(v: string, fallback: string): string {
  const t = v.replace(CONTROL_ALL_RE, " ").trim().slice(0, TITLE_MAX).trim();
  return t || fallback;
}

function randomId(): string {
  const bytes = randomBytes(9);
  let s = "p";
  for (const b of bytes) s += ID_CHARS[b % ID_CHARS.length];
  return s;
}

function isRecord(v: unknown): v is PageRecord {
  const r = v as Partial<PageRecord> | null;
  return !!r && typeof r === "object"
    && typeof r.id === "string" && PAGE_ID_RE.test(r.id)
    && isAgentId(r.agentId) && isWidgetId(r.widgetId)
    && typeof r.title === "string" && typeof r.agentTitle === "string" && typeof r.device === "string"
    && typeof r.pinnedAt === "number" && typeof r.order === "number";
}

const byOrder = (a: PageRecord, b: PageRecord) => a.order - b.order || a.pinnedAt - b.pinnedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// The order 0..n-1 in the list's sequence.
function renumber(pages: PageRecord[]): PageRecord[] {
  return pages.map((p, i) => (p.order === i ? p : { ...p, order: i }));
}

export class PinStore {
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly file: string, opts: { now?: () => number; newId?: () => string } = {}) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? randomId;
  }

  // Sorted by order. Throws when the file is there but cannot be read as { pages: [...] }, or when
  // a record has a bad shape (dropped, it would go from the file at the next write).
  private async read(): Promise<PageRecord[]> {
    let text: string;
    try { text = await readFile(this.file, "utf8"); }
    catch (e) {
      if ((e as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
      throw e;
    }
    let raw: unknown;
    try { raw = JSON.parse(text); }
    catch { throw new Error("the pin list cannot be read: it is not JSON"); }
    const pages = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<PinFile>).pages : undefined;
    if (!Array.isArray(pages)) throw new Error("the pin list cannot be read: it has no list of pages");
    if (!pages.every(isRecord)) throw new Error("the pin list cannot be read: a page record has a bad shape");
    return [...pages].sort(byOrder);
  }

  private write(pages: PageRecord[]): Promise<void> {
    const body: PinFile = { v: 1, pages };
    return atomicWrite(this.file, JSON.stringify(body, null, 2));
  }

  // fn gives the new list, or null for "no change" (then nothing is written).
  private change<T>(fn: (pages: PageRecord[]) => { pages: PageRecord[] | null; out: T }): Promise<T> {
    return onChain(this.file, async () => {
      const { pages, out } = fn(await this.read());
      if (pages) await this.write(pages);
      return out;
    });
  }

  list(): Promise<PageRecord[]> {
    return onChain(this.file, () => this.read());
  }

  async get(id: string): Promise<PageRecord | null> {
    return (await this.list()).find((p) => p.id === id) ?? null;
  }

  async find(agentId: string, widgetId: string): Promise<PageRecord | null> {
    return (await this.list()).find((p) => p.agentId === agentId && p.widgetId === widgetId) ?? null;
  }

  async isPinned(agentId: string, widgetId: string): Promise<boolean> {
    return (await this.find(agentId, widgetId)) !== null;
  }

  async pinnedOf(agentId: string): Promise<Set<string>> {
    return new Set((await this.list()).filter((p) => p.agentId === agentId).map((p) => p.widgetId));
  }

  pin(p: { agentId: string; widgetId: string; title: string; agentTitle: string; device: string }): Promise<PinResult> {
    // The store checks the ids itself: a record of a bad id is never written, whatever the caller.
    if (!isAgentId(p.agentId) || !isWidgetId(p.widgetId)) return Promise.resolve({ ok: false, code: 400, error: BAD_ID_ERR });
    return this.change<PinResult>((pages) => {
      const had = pages.find((x) => x.agentId === p.agentId && x.widgetId === p.widgetId);
      if (had) return { pages: null, out: { ok: true, page: had, created: false } };
      if (pages.length >= MAX_PAGES) return { pages: null, out: { ok: false, code: 409, error: FULL_ERR } };
      const used = new Set(pages.map((x) => x.id));
      let id = this.newId();
      for (let i = 0; used.has(id) || !PAGE_ID_RE.test(id); i += 1) {
        if (i >= 20) throw new Error("no free page id");
        id = this.newId();
      }
      const page: PageRecord = {
        id, agentId: p.agentId, widgetId: p.widgetId, title: cleanTitle(p.title, p.widgetId),
        agentTitle: p.agentTitle, pinnedAt: this.now(), device: p.device, order: pages.length,
      };
      return { pages: renumber([...pages, page]), out: { ok: true, page, created: true } };
    });
  }

  // order = the target index (a number past the end puts the page last); the others move to
  // make room and all are renumbered 0..n-1. Null: no page of this id.
  patch(id: string, p: { title?: string; order?: number }): Promise<PageRecord | null> {
    let title: string | undefined;
    if (p.title !== undefined) {
      const t = pageTitle(p.title);
      if (t === null) return Promise.reject(new Error(`a page title is 1 to ${TITLE_MAX} characters, with no control character`));
      title = t;
    }
    if (p.order !== undefined && (!Number.isInteger(p.order) || p.order < 0)) return Promise.reject(new Error("a page order is a whole number from 0"));
    return this.change((pages) => {
      const at = pages.findIndex((x) => x.id === id);
      if (at < 0) return { pages: null, out: null };
      const page = title === undefined ? pages[at] : { ...pages[at], title };
      const rest = pages.filter((_, i) => i !== at);
      const to = p.order === undefined ? at : Math.min(p.order, rest.length);
      rest.splice(to, 0, page);
      const next = renumber(rest);
      return { pages: next, out: next[to] };
    });
  }

  // The name of the agent as the pages show it. No write when every page has it already.
  setAgentTitle(agentId: string, title: string): Promise<void> {
    return this.change((pages) => {
      if (!pages.some((p) => p.agentId === agentId && p.agentTitle !== title)) return { pages: null, out: undefined };
      return { pages: pages.map((p) => (p.agentId === agentId ? { ...p, agentTitle: title } : p)), out: undefined };
    });
  }

  unpin(id: string): Promise<PageRecord | null> {
    return this.change((pages) => {
      const page = pages.find((p) => p.id === id);
      if (!page) return { pages: null, out: null };
      return { pages: renumber(pages.filter((p) => p.id !== id)), out: page };
    });
  }
}
