// Pure helpers for widget parts: text cleaning, formats, safe links, value views, chart series, narrow spans.
// The React components draw the results as text nodes. No node: imports, no Buffer.
import type { Format, PartSlot, Tone } from "../../server/widgets/parts";
import { PARTS_CAPS, readFrom } from "../../server/widgets/parts";
import type { HistoryEntry } from "./widgets";

const DASH = "—";

// \n \r \t become a space; other C0/C1 controls, bidi marks, embeddings, isolates and the BOM go away.
const SPACE_CONTROLS = /[\n\r\t]/g;
const STRIPPED = /[\u0000-\u001F\u007F-\u009F؜​-‏‪-‮⁦-⁩﻿]/g;

export function cleanText(s: string, cap: number): string {
  if (cap < 1) return "";
  const clean = s.replace(SPACE_CONTROLS, " ").replace(STRIPPED, "");
  const chars = Array.from(clean);
  if (chars.length <= cap) return clean;
  return chars.slice(0, Math.max(0, cap - 1)).join("") + "…";
}

// The same shape the server check accepts: a date, or a date and time with a zone.
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

export function toMs(at: unknown): number | null {
  if (typeof at === "number") return Number.isFinite(at) ? at : null;
  if (typeof at === "string") {
    if (!ISO_TIME_RE.test(at)) return null;
    const ms = Date.parse(at);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h`;
  return `${Math.floor(h / 24)} d`;
}

const timeFormat = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

// The number formatters, one per kind (number or percent) and digits: a draw formats many values.
const numberFormats = new Map<string, Intl.NumberFormat>();

function numberFormat(percent: boolean, digits: number | undefined): Intl.NumberFormat {
  const key = `${percent ? "percent" : "number"}:${digits ?? ""}`;
  let f = numberFormats.get(key);
  if (!f) {
    const range = digits === undefined ? { maximumFractionDigits: percent ? 2 : 20 } : { minimumFractionDigits: digits, maximumFractionDigits: digits };
    f = new Intl.NumberFormat("en-US", { ...(percent ? { style: "percent" as const } : {}), ...range });
    numberFormats.set(key, f);
  }
  return f;
}

// digits given: that many fixed decimals. Absent: as given (up to 20 decimals); percent up to 2 decimals.
export function formatValue(n: number, opts: { format?: Format; digits?: number }, now: number): string {
  if (!Number.isFinite(n)) return DASH;
  const { format, digits } = opts;
  if (format === "age") return ageText(now - n);
  if (format === "time") {
    const d = new Date(n);
    return Number.isFinite(d.getTime()) ? timeFormat.format(d) : DASH;
  }
  return numberFormat(format === "percent", digits).format(n);
}

export type LinkView = { href: string; host: string; path: string };

export function safeLink(href: unknown): LinkView | null {
  if (typeof href !== "string") return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port !== "") return null;
  return { href: url.href, host: url.hostname, path: cleanText(url.pathname, 60) };
}

export type ValueView = { text: string; tone: Tone | null; link: LinkView | null; since: number | null };

const TONES: readonly string[] = ["ok", "warn", "err", "run", "idle"];

function timeText(at: unknown, format: Format, now: number): string | null {
  const ms = toMs(at);
  return ms === null ? null : formatValue(ms, { format }, now);
}

export function valueView(v: unknown, opts: { format?: Format; digits?: number; cap: number }, now: number): ValueView {
  const view: ValueView = { text: DASH, tone: null, link: null, since: null };
  if (typeof v === "number") {
    view.text = formatValue(v, opts, now);
  } else if (typeof v === "string") {
    const timed = opts.format === "age" || opts.format === "time" ? timeText(v, opts.format, now) : null;
    view.text = timed ?? cleanText(v, opts.cap);
  } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.text === "string") view.text = cleanText(o.text, opts.cap);
    else {
      const at = o.at === undefined ? null : toMs(o.at);
      if (at !== null) view.text = formatValue(at, { format: opts.format ?? "time", digits: opts.digits }, now);
    }
    if (typeof o.tone === "string" && TONES.includes(o.tone)) view.tone = o.tone as Tone;
    view.link = safeLink(o.href);
    view.since = o.since === undefined ? null : toMs(o.since);
  }
  return view;
}

// `now` is the browser clock; the time of a history point is the server clock. When the browser clock is
// behind, the newest point has a time a little after `now`: up to this slack it is kept.
export const FUTURE_SLACK_MS = 60_000;

// The [time, value] points of a line: the finite numbers in the window from `hours` before `now` up to
// `now` + FUTURE_SLACK_MS (a later time is left out), sorted by time, thinned to the chart cap with the
// last point kept.
export function seriesPoints(history: HistoryEntry[], path: string, hours: number, now: number): { points: [number, number][]; first: number | null } {
  const from = now - hours * 3_600_000;
  const to = now + FUTURE_SLACK_MS;
  const all: [number, number][] = [];
  for (const entry of history) {
    if (!(entry.at >= from && entry.at <= to)) continue;
    const v = readFrom(entry.data, path);
    if (typeof v === "number" && Number.isFinite(v)) all.push([entry.at, v]);
  }
  all.sort((a, b) => a[0] - b[0]);
  const max = PARTS_CAPS.chartPoints;
  let points = all;
  if (all.length > max) {
    const step = Math.ceil(all.length / max);
    points = all.filter((_, i) => i % step === 0);
    const last = all[all.length - 1];
    if (points[points.length - 1] !== last) {
      if (points.length >= max) points[points.length - 1] = last;
      else points.push(last);
    }
  }
  return { points, first: points.length ? points[0][0] : null };
}

function isSingle(slot: PartSlot): boolean {
  return slot.ok && slot.part.type === "stats" && slot.part.items.length === 1 && slot.part.items[0].spark === undefined;
}

// The narrow fold: 2 = full row, 1 = half row. Runs of single stats pair up; an odd one out gets a full row.
export function narrowSpans(slots: PartSlot[]): (1 | 2)[] {
  const out: (1 | 2)[] = slots.map(() => 2);
  let i = 0;
  while (i < slots.length) {
    if (!isSingle(slots[i])) {
      i++;
      continue;
    }
    let j = i;
    while (j < slots.length && isSingle(slots[j])) j++;
    const paired = (j - i) - ((j - i) % 2);
    for (let k = i; k < i + paired; k++) out[k] = 1;
    i = j;
  }
  return out;
}

// A text column of a table whose label and values are all short (at most KEEP_CHARS characters)
// keeps one line when another text column is longer: that one takes the free width and the wrap.
// A table of short text columns only stays as it is. A right column has its own rule (.right).
export const KEEP_CHARS = 16;
export function keptColumns(cols: { right: boolean; lens: number[] }[]): boolean[] {
  const short = cols.map((c) => !c.right && c.lens.every((n) => n <= KEEP_CHARS));
  const wraps = cols.some((c, i) => !c.right && !short[i]);
  return short.map((s) => s && wraps);
}
