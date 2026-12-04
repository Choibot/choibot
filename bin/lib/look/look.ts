// bin/lib/look/look.ts — `widget look`: pictures of one widget as a person sees it (the box of the strip,
// the page at 1280 px and on a phone at 390 px, dark and light), and the faults that can be found.
// The widget is copied to a temp folder first and nothing of it runs on this machine: no refresh script, no
// action; its own folder gets no file. The copy is read by the console's WidgetStore and drawn by the
// console's components (host.tsx) in a Chromium (chromium.ts). The page has an invented address; this
// file answers each of its requests itself, and only the hosts of PAGE_POLICY may be asked for more.
import { cp, lstat, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { cleanFaults, faultLine } from "../../../server/widgets/faults.js";
import { readCapped } from "../../../server/widgets/files.js";
import { isWidgetId, LIMITS } from "../../../server/widgets/paths.js";
import { WidgetStore } from "../../../server/widgets/store.js";
import { findChromium, startChromium, type Browser } from "./chromium.js";
import { FONT_CSS, FONT_FILES } from "./fonts.js";
import type { LookSeen, LookView } from "./host";
import { tempFolder } from "./leave.js";
import { addressFaults, esbuild, kitFaults, openPageFaults, PAGE_HOSTS, partsFaults, refusedLine, scriptFaults } from "./report.js";

type Env = Record<string, string | undefined>;
export type LookOpts = { folder: string; appDir: string; env: Env; out: (line: string) => void; now?: number };
type Widget = { store: WidgetStore; wid: string; hasRefresh: boolean; close: () => void };

const AGENT = "agent";
const FILES: [name: string, max: number][] = [
  ["widget.html", LIMITS.html], ["parts.json", LIMITS.small], ["meta.json", LIMITS.small], ["ui.json", LIMITS.small], ["status.json", LIMITS.small],
  ["data.json", LIMITS.data], ["history.jsonl", LIMITS.history], ["state.json", LIMITS.state],
];
const isFile = (p: string): Promise<boolean> => stat(p).then((s) => s.isFile(), () => false);
const mtime = (p: string): Promise<number> => lstat(p).then((s) => s.mtimeMs, () => 0);
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300);

// The widget's files in a folder of its own; a file that the console would not take is named, not copied.
async function copyWidget(folder: string): Promise<{ widget: Widget; faults: string[] }> {
  const { path: root, remove } = tempFolder("look-widget-");
  const name = basename(folder), wid = isWidgetId(name) ? name : "widget";
  const dir = join(root, AGENT, wid), faults: string[] = [];
  try {
    await mkdir(dir, { recursive: true });
    for (const [file, max] of FILES) {
      const from = join(folder, file);
      if (!(await isFile(from))) continue;
      if ((await stat(from)).size > max) faults.push(`${file} is over ${max >= 1024 * 1024 ? `${max / 1024 / 1024} MB` : `${max / 1024} KB`}: the console does not read it`);
      else await cp(from, join(dir, file), { dereference: true, preserveTimestamps: true });
    }
    return { widget: { store: new WidgetStore(root), wid, hasRefresh: await isFile(join(folder, "refresh")), close: remove }, faults };
  } catch (e) {
    remove();
    throw e;
  }
}

// ---- the page that shows the widget ----

const HOST = "look.invalid"; // a name that no server can have
type Site = Map<string, { type: string; body: Buffer }>;

export async function buildSite(appDir: string): Promise<Site> {
  const { outputFiles } = await esbuild().build({
    entryPoints: [new URL("./host.tsx", import.meta.url).pathname], absWorkingDir: appDir, outdir: "/look", write: false,
    bundle: true, format: "iife", platform: "browser", target: "chrome120", jsx: "automatic", minify: false, logLevel: "silent",
    loader: { ".module.css": "local-css" }, define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    plugins: [{
      name: "fonts",
      setup(b: { onResolve(o: { filter: RegExp }, fn: () => { path: string }): void }) {
        b.onResolve({ filter: /\/app\/fonts$/ }, () => ({ path: new URL("./fonts.ts", import.meta.url).pathname }));
      },
    }],
  });
  const site: Site = new Map();
  for (const f of outputFiles) site.set(`/${basename(f.path)}`, { type: f.path.endsWith(".css") ? "text/css" : "text/javascript", body: Buffer.from(f.text) });
  for (const f of FONT_FILES) site.set(`/${f}`, { type: "font/woff2", body: await readFile(join(appDir, "src/app/fonts", f)) });
  return site;
}
const hostPage = (theme: string): string =>
  `<!doctype html><html lang="en" class="look-sans look-mono" data-theme="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
  `<style>${FONT_CSS}</style><link rel="stylesheet" href="/host.css"><body><div id="root"></div><script src="/host.js"></script></body></html>`;

// The answers of the console's API for this one widget, or null when there is none. Nothing runs and
// nothing is kept: each other call gets a refusal.
async function apiAnswer(w: Widget, method: string, url: URL): Promise<object | null> {
  const info = await w.store.info(AGENT, w.wid);
  const widget = info && { ...info, hasRefresh: w.hasRefresh, autoRefresh: null };
  const own = `/api/agents/${AGENT}/widgets`;
  if (method !== "GET") return null;
  if (url.pathname === "/api/pages/all") return { others: [] };
  if (url.pathname === "/api/pages") {
    return { pages: [{ id: "plook00000", agentId: AGENT, widgetId: w.wid, title: info?.title ?? w.wid, agentTitle: "Your agent", pinnedAt: 0, device: "", order: 0, agentGone: false, widget }] };
  }
  if (url.pathname === own) return { widgets: widget ? [widget] : [] };
  if (url.pathname === `${own}/${w.wid}`) return w.store.get(AGENT, w.wid, url.searchParams.has("since") ? Number(url.searchParams.get("since")) : undefined);
  return null;
}

// ---- one picture ----

const THEMES = ["dark", "light"] as const;
const VIEWS: { view: LookView; name: string; width: number; height: number; scale: number }[] = [
  { view: "box", name: "box", width: 1280, height: 900, scale: 2 },
  { view: "page", name: "page-1280", width: 1280, height: 800, scale: 1 },
  { view: "phone", name: "page-390", width: 390, height: 844, scale: 2 },
];
const WAIT_MS = 12_000; // for the widget to be drawn, and for the report of a page with the kit
const QUIET_MS = 1500; // a page with no kit and a parts widget: the time of their first motion
const LONGEST = 4000; // px of a picture's height
const NO_ANSWER = /\bno answer\b/;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(get: () => Promise<T | undefined | false> | T | undefined | false, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await pause(60)) {
    const v = await get();
    if (v) return v;
  }
  return undefined;
}

// notes: no fault, but a person must scroll to see all.
type Shot = { png: Buffer | null; faults: string[]; notes: string[]; refused: string[] };
async function shoot(browser: Browser, site: Site, w: Widget, kind: { kit: boolean; frame: boolean }, v: (typeof VIEWS)[number], theme: (typeof THEMES)[number]): Promise<Shot> {
  const faults: string[] = [], refused = new Set<string>();
  const add = (line: string) => { if (!faults.includes(line)) faults.push(line); };
  // An address that the page may not load, or its data from the console itself.
  const refuse = (url: string) => refused.add(url.startsWith(`https://${HOST}/`) ? "data of the console" : new URL(url).hostname);
  const { browserContextId } = await browser.send<{ browserContextId: string }>("Target.createBrowserContext");
  const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId: page } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  const sessions = new Set([page]);
  // The script worlds of frames inside the page: [session, context].
  let frames: [string, number][] = [];
  let report: ReturnType<typeof cleanFaults> = null;

  const listen = async (session: string) => {
    await browser.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session).catch(() => {});
    await browser.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session).catch(() => {});
    await browser.send("Runtime.enable", {}, session).catch(() => {});
    await browser.send("Log.enable", {}, session).catch(() => {});
  };
  const answer = async (session: string, p: { requestId: string; request: { url: string; method: string; postData?: string } }) => {
    const url = new URL(p.request.url);
    const give = (code: number, type: string, body: Buffer | string) => browser.send("Fetch.fulfillRequest", {
      requestId: p.requestId, responseCode: code, responseHeaders: [{ name: "content-type", value: type }], body: Buffer.from(body).toString("base64"),
    }, session);
    if (url.hostname !== HOST) {
      if (PAGE_HOSTS.includes(url.hostname) && url.protocol === "https:") return browser.send("Fetch.continueRequest", { requestId: p.requestId }, session);
      if (/^https?:$/.test(url.protocol)) refuse(p.request.url);
      return browser.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, session);
    }
    if (url.pathname === "/") return give(200, "text/html; charset=utf-8", hostPage(theme));
    const file = site.get(url.pathname);
    if (file) return give(200, file.type, file.body);
    if (p.request.method === "PUT" && url.pathname.endsWith("/faults")) {
      try { report = cleanFaults(JSON.parse(p.request.postData ?? ""), Date.now()); } catch { /* not a report */ }
      return give(200, "application/json", "{}");
    }
    const data = await apiAnswer(w, p.request.method, url);
    return data ? give(200, "application/json", JSON.stringify(data)) : give(403, "application/json", '{"error":"widget look runs nothing"}');
  };
  browser.on((ev) => {
    if (!ev.sessionId || !sessions.has(ev.sessionId)) return;
    const p = ev.params as never as {
      sessionId: string; context: { id: number; auxData?: { isDefault?: boolean; frameId?: string } };
      exceptionDetails: { text: string; exception?: { description?: string } }; entry: { source: string; level: string; text: string };
    };
    if (ev.method === "Fetch.requestPaused") void answer(ev.sessionId, ev.params as never).catch(() => {});
    else if (ev.method === "Target.attachedToTarget") {
      sessions.add(p.sessionId);
      void listen(p.sessionId).then(() => browser.send("Runtime.runIfWaitingForDebugger", {}, p.sessionId)).catch(() => {});
    } else if (ev.method === "Runtime.executionContextCreated" && p.context.auxData?.isDefault && p.context.auxData.frameId !== targetId) {
      frames = [[ev.sessionId, p.context.id], ...frames];
    } else if (ev.method === "Runtime.exceptionThrown" && kind.frame) {
      add(faultLine({ kind: "script", pageText: (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).split("\n")[0].replace(/^\w*Error: /, "").slice(0, 200) }));
    } else if (ev.method === "Log.entryAdded" && p.entry.source === "security" && p.entry.level === "error") {
      const url = /'(https?:\/\/[^'\s]+)' violates/.exec(p.entry.text)?.[1];
      if (url && URL.canParse(url)) refuse(url);
      else add(`the browser refused something of the page: ${JSON.stringify(p.entry.text.split("\n")[0].slice(0, 200))}`);
    }
  });
  const evaluate = async <T>(expression: string, at: [string, number] | null = null): Promise<T> => {
    const r = await browser.send<{ result: { value: T } }>("Runtime.evaluate", { expression, returnByValue: true, ...(at ? { contextId: at[1] } : {}) }, at?.[0] ?? page);
    return r.result.value;
  };
  const size = (height: number) => browser.send("Emulation.setDeviceMetricsOverride", { width: v.width, height, deviceScaleFactor: v.scale, mobile: v.view === "phone" }, page);

  try {
    await listen(page);
    await browser.send("Page.enable", {}, page);
    await size(v.height);
    await browser.send("Page.navigate", { url: `https://${HOST}/?view=${v.view}` }, page);
    if (!(await until(() => evaluate<boolean>("!!window.look && look.drawn()").catch(() => false), WAIT_MS))) throw new Error("no answer");
    if (kind.kit) { if (!(await until(() => report ?? undefined, WAIT_MS))) add(`the page did not finish its first drawing in ${WAIT_MS / 1000} s`); }
    else await pause(QUIET_MS);
    const seen = await evaluate<LookSeen>("look.seen()");
    for (const c of seen.cut) add(`part ${c.part}: a text is cut, ${c.over} px too long`);
    const notes = seen.wide.map((c) => `part ${c.part} is ${c.over} px wider than its place: a person scrolls it sideways`);
    if (v.view === "box" && !kind.frame && seen.scroll > 1) notes.push(`only the first parts show: ${seen.scroll} px are under the edge`);
    let longer = seen.scroll;
    // The frame of the page: the newest world that still answers.
    for (const at of kind.frame ? frames : []) {
      const got = await evaluate<number[] | undefined>("[document.documentElement.scrollHeight - innerHeight, document.documentElement.scrollWidth - document.documentElement.clientWidth]", at).catch(() => undefined);
      if (!got) continue;
      longer = Math.max(longer, got[0]);
      if (!kind.kit && got[1] > 1) add(faultLine({ kind: "wide", over: got[1] }));
      if (!kind.kit && v.view === "box" && got[0] > 1) add(faultLine({ kind: "tall", over: got[0] }));
      break;
    }
    for (const f of (report as ReturnType<typeof cleanFaults>)?.faults ?? []) add(faultLine(f));
    if (v.view !== "box" && longer > 1) {
      await size(Math.min(LONGEST, v.height + longer));
      await pause(QUIET_MS / 2);
    }
    const edge = 12, b = seen.box;
    const clip = b && { x: Math.max(0, b.x - edge), y: Math.max(0, b.y - edge), width: b.width + 2 * edge, height: b.height + 2 * edge, scale: 1 };
    const { data } = await browser.send<{ data: string }>("Page.captureScreenshot", { format: "png", ...(clip ? { clip } : {}) }, page);
    return { png: Buffer.from(data, "base64"), faults, notes, refused: [...refused] };
  } finally {
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

// ---- the command ----

export async function look(o: LookOpts): Promise<number> {
  const now = o.now ?? Date.now();
  const { widget, faults: files } = await copyWidget(o.folder);
  try {
    const info = await widget.store.info(AGENT, widget.wid);
    const payload = info && (await widget.store.get(AGENT, widget.wid));
    if (!info || !payload) { o.out(files[0] ?? `no widget.html or parts.json in ${o.folder}`); return 1; }
    const raw = await readCapped(join(widget.store.dir(AGENT, widget.wid), "data.json"), LIMITS.data);
    const notes: string[] = [], faults = [...files];
    if (raw === null) notes.push("There is no data.json: this is the state with no data.");
    else try { JSON.parse(raw); } catch { faults.push("data.json is not JSON: the page gets no data"); }
    const html = payload.kind === "html" ? payload.html ?? "" : null, kit = info.kit !== null;
    if (html !== null) faults.push(...kitFaults(html, kit));
    else if (payload.parts?.ok && raw !== null) faults.push(...partsFaults(payload.parts.parts, payload.data, payload.history, now));

    const pictures = await shootAll(o, widget, { kit, frame: html !== null });
    if ("files" in pictures) {
      if (pictures.files.length) o.out("Open each picture:");
      for (const p of pictures.files) o.out(`  ${p}`);
      faults.push(...pictures.faults);
      notes.push(...pictures.notes);
    } else {
      o.out(`${pictures.why}. So there are no pictures; this is what the files show.`);
      if (html !== null) faults.push(...scriptFaults(html), ...addressFaults(html, kit));
      if (html !== null && kit) {
        const text = await readCapped(join(o.folder, "faults.json"), LIMITS.faults, { noFollow: true }).catch(() => null);
        const changed = Math.max(...(await Promise.all(["widget.html", "meta.json"].map((f) => mtime(join(o.folder, f))))));
        const open = openPageFaults(text, changed, now);
        notes.push(open.note);
        faults.push(...open.faults);
      }
    }
    for (const n of notes) o.out(n);
    if (faults.length === 0) { o.out("files" in pictures ? "No fault found. Look at the pictures: only you see if they are good." : "No fault found in the files."); return 0; }
    o.out("Faults:");
    for (const f of new Set(faults)) o.out(`  ${f}`);
    return 1;
  } finally {
    widget.close();
  }
}

// "box-dark", "box-light" → "box"; "box-dark" alone stays.
export const places = (names: string[]): string =>
  [...new Set(names.map((n) => (THEMES.every((theme) => names.includes(n.replace(/-\w+$/, `-${theme}`))) ? n.replace(/-\w+$/, "") : n)))].join(", ");

// All pictures, or why there are none. The same fault in more than one picture is one line.
async function shootAll(o: LookOpts, w: Widget, kind: { kit: boolean; frame: boolean }): Promise<{ files: string[]; faults: string[]; notes: string[] } | { why: string }> {
  const found = findChromium(o.env);
  if ("missing" in found) return { why: found.missing };
  let browser: Browser;
  try { browser = await startChromium(found.path, o.env, PAGE_HOSTS); } catch (e) { return { why: `The Chromium at ${found.path} does not start: ${text(e).replace(`${found.path}: `, "")}` }; }
  try {
    const site = await buildSite(o.appDir);
    const jobs = VIEWS.flatMap((v) => THEMES.map((theme) => ({ v, theme, name: `${v.name}-${theme}` })));
    const shots = await Promise.all(jobs.map((j) => shoot(browser, site, w, kind, j.v, j.theme).catch((e: unknown): Shot => ({ png: null, faults: [`no picture: ${NO_ANSWER.test(text(e)) ? "the page gives no answer. Does its script end?" : text(e)}`], notes: [], refused: [] }))));
    const files: string[] = [], dir = shots.some((shot) => shot.png) ? await mkdtemp(join(tmpdir(), `look-${w.wid}-`)) : "";
    for (const [i, shot] of shots.entries()) {
      if (!shot.png) continue;
      files.push(join(dir, `${jobs[i].name}.png`));
      await writeFile(files[files.length - 1], shot.png);
    }
    const once = (of: (shot: Shot) => string[]): string[] => {
      const where = new Map<string, string[]>();
      for (const [i, shot] of shots.entries()) for (const line of of(shot)) where.set(line, [...(where.get(line) ?? []), jobs[i].name]);
      return [...where].map(([line, at]) => (at.length === jobs.length ? line : `${line} (${places(at)})`));
    };
    const refused = [...new Set(shots.flatMap((shot) => shot.refused))];
    return { files, faults: [...(refused.length ? [refusedLine(refused, kind.kit)] : []), ...once((shot) => shot.faults)], notes: once((shot) => shot.notes) };
  } catch (e) {
    return { why: `the pictures failed (${text(e)})` };
  } finally {
    await browser.close();
  }
}
