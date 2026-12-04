// bin/lib/look/report.ts — what can be wrong with a widget and shows with no browser: the files are read,
// nothing in them is run. `widget look` prints these lines next to the pictures, and on a machine with no
// Chromium in place of them (then with what the page told the console when a person last had it open).
import { createRequire } from "node:module";
import { Script } from "node:vm";
import { DASH, seriesPoints, valueView } from "../../../src/lib/parts.js";
import { PAGE_POLICY, type HistoryEntry } from "../../../src/lib/widgets.js";
import { cleanFaults, faultLine } from "../../../server/widgets/faults.js";
import { KIT_NAMES } from "../../../server/widgets/kit.js";
import { readFrom, type PartSlot } from "../../../server/widgets/parts.js";

type Esbuild = {
  transformSync(code: string, o: { loader: "js"; logLevel: "silent" }): unknown;
  build(o: object): Promise<{ outputFiles: { path: string; text: string }[] }>;
};
// esbuild comes with tsx, which runs this command: no package of its own.
export function esbuild(): Esbuild {
  const here = createRequire(import.meta.url);
  return createRequire(here.resolve("tsx/package.json"))("esbuild") as Esbuild;
}

// esbuild puts the words of a fault in its list of errors.
const message = (e: unknown): string =>
  ((e as { errors?: { text: string }[] } | null)?.errors?.[0]?.text ?? (e instanceof Error ? e.message : String(e))).split("\n")[0].trim().slice(0, 200);
const hostOf = (url: string): string | null => { try { return new URL(url, "https://none.invalid/").hostname; } catch { return null; } };

// The hosts that the policy of a page lets a frame load from.
export const PAGE_HOSTS = [...new Set([...PAGE_POLICY.matchAll(/https:\/\/([\w.-]+)/g)].map((m) => m[1]))];

type Block = { attrs: string; code: string };
const scripts = (html: string): Block[] =>
  [...html.replace(/<!--[\s\S]*?-->/g, "").matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map((m) => ({ attrs: m[1], code: m[2] }));
const typeOf = (b: Block): string => (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(b.attrs)?.[1] ?? "").toLowerCase();
const isCode = (b: Block): boolean => ["", "module", "text/javascript", "application/javascript"].includes(typeOf(b));

// Scripts that do not parse. They are compiled and never run.
export function scriptFaults(html: string): string[] {
  return scripts(html).flatMap((b, i) => {
    if (!isCode(b) || !b.code.trim()) return [];
    try {
      if (typeOf(b) === "module") esbuild().transformSync(b.code, { loader: "js", logLevel: "silent" });
      else new Script(b.code);
      return [];
    } catch (e) {
      return [`script ${i + 1} of widget.html does not parse: ${message(e)}`];
    }
  });
}

// Addresses that the console does not let a page load, as one line for all of them. With the kit that is
// so in the box and on the page; with no kit the box has no such rule.
export const refusedLine = (hosts: string[], kit: boolean): string =>
  `the page asks for ${hosts.join(", ")}: refused${kit ? "" : " when a person opens it as a page"}. Only ${PAGE_HOSTS.slice(0, 3).join(", ")} and Google Fonts load; put the rest in the page. Its data comes from data.json`;

// Addresses and requests that the script or the html names. With pictures no one has to read for them: the
// browser says what it refused (look.ts).
export function addressFaults(html: string, kit: boolean): string[] {
  const asks = new Set<string>(), code = scripts(html).filter(isCode).map((b) => b.code).join("\n");
  for (const [, tag, url] of html.matchAll(/<(script|link|img|iframe|video|audio|source)\b[^>]*?\b(?:src|href)\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)/gi)) {
    const host = hostOf(url);
    if (host && (!PAGE_HOSTS.includes(host) || !/^(script|link)$/i.test(tag))) asks.add(host);
  }
  const call = /(?<![\w$.])(fetch|XMLHttpRequest|WebSocket|EventSource)\b(?=\s*\()/.exec(code)?.[1];
  if (call) asks.add(`data with ${call}`);
  return asks.size ? [refusedLine([...asks], kit)] : [];
}

// The names of the kit that a page uses.
export function kitFaults(html: string, kit: boolean): string[] {
  const code = scripts(html).filter(isCode).map((b) => b.code).join("\n");
  const used = new Set([...code.matchAll(/(?<![\w$./-])kit\s*\.\s*([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(?:window\s*\.\s*)?kit\b/g)) {
    for (const name of m[1].split(",")) used.add(name.split(/[:=]/)[0].trim());
  }
  const names = [...used].filter((n) => n && !n.startsWith("..."));
  if (!kit) return names.length ? ['the script uses the kit, but meta.json has no "kit": 1'] : [];
  const unknown = names.filter((n) => !(KIT_NAMES as readonly string[]).includes(n));
  return unknown.length ? [`the kit has no ${unknown.join(", ")}. See \`widget html\``] : [];
}

// A parts widget: values that are not in the data, and charts and tables with nothing to show.
export function partsFaults(parts: PartSlot[], data: unknown, history: HistoryEntry[], now: number): string[] {
  const out: string[] = [];
  const blank = (v: unknown): boolean => [DASH, ""].includes(valueView(v, { cap: 80 }, now).text);
  const none = (o: { from?: string }): boolean => o.from !== undefined && blank(readFrom(data, o.from));
  parts.forEach((slot, i) => {
    if (!slot.ok) return;
    const part = slot.part, add = (text: string) => out.push(`part ${i + 1} (${part.type}): ${text}`);
    const empty = (from: string | undefined) => `no value at "${from}" in data.json`;
    const points = (from: string, hours: number) => seriesPoints(history, from, hours, now).points.length;
    if (part.type === "state" || part.type === "text") { if (none(part)) add(empty(part.from)); }
    else if (part.type === "stats") {
      for (const item of part.items) {
        if (none(item)) add(empty(item.from));
        else if (item.spark !== undefined && item.from !== undefined && points(item.from, item.spark) < 2) add(`the line of "${item.from}" has fewer than 2 points in the last ${item.spark} h`);
      }
    } else if (part.type === "chart") {
      const n = points(part.from, part.hours);
      if (n < 2) add(`${n ? "only 1 point" : "no number"} at "${part.from}" in the last ${part.hours} h of the history`);
    } else if (part.type === "table") {
      const rows = readFrom(data, part.from);
      if (!Array.isArray(rows) || rows.length === 0) add(`no rows at "${part.from}" in data.json`);
      else for (const col of part.columns) if (rows.every((row) => blank(readFrom(row, col.key)))) add(`no row has a value at "${col.key}"`);
    } else if (part.type === "kv") {
      if (part.items) { for (const item of part.items) if (none(item)) add(empty(item.from)); }
      else if (part.from !== undefined) {
        const v = readFrom(data, part.from);
        if (v === null || typeof v !== "object" || Array.isArray(v) || Object.keys(v).length === 0) add(`no names and values at "${part.from}" in data.json`);
      }
    }
  });
  return out;
}

const ago = (ms: number): string => {
  const min = Math.round(ms / 60_000);
  return min < 1 ? "less than 1 min ago" : min < 60 ? `${min} min ago` : min < 48 * 60 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
};

// What an open page with the kit told the console (faults.json). `changed`: when the page's files were last
// changed; an older report is about another page. The agent can write the file, so it is checked again.
export function openPageFaults(text: string | null, changed: number, now: number): { note: string; faults: string[] } {
  let report = null;
  try {
    const v = JSON.parse(text ?? "null") as { at?: unknown } | null;
    if (typeof v?.at === "number" && Number.isFinite(v.at)) report = cleanFaults(v, v.at);
  } catch { /* not a report */ }
  if (!report) return { note: "No person has opened this page yet. When one does, the page checks itself: ask for that, then run this again.", faults: [] };
  if (report.at < changed) return { note: `A person last opened this page ${ago(now - report.at)}, before its last change. Ask for a new look, then run this again.`, faults: [] };
  const where = `${report.size === "box" ? "the box" : "the page"}, ${report.width} x ${report.height} px, ${report.theme}`;
  return { note: `A person opened it ${ago(now - report.at)} (${where}). The page checked itself then.`, faults: report.faults.map(faultLine) };
}
