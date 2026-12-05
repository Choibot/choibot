// server/sites/preview.chromium.test.ts — "Look at it" in a real browser (spec 4c): the console's
// page (no cookie) frames a site's copy as the overlay does (sandbox="allow-scripts", no referrer),
// and every part of the site works under the headers of server/sites/serve.ts: a style sheet, a
// classic script, a module that imports a second module, a picture, a font, a fetch of JSON, and a
// link to a second page. Each part reports to the console's page by postMessage.
//
// It runs only when CHOIBOT_TEST_PLAYWRIGHT names a playwright-core folder, e.g.
//   CHOIBOT_TEST_PLAYWRIGHT=/home/dev/workspace/app-shop/node_modules/playwright-core
// (Chromium's headless shell from ~/.cache/ms-playwright, with its libraries from
// ~/.local/share/headless-libs). Made-up folders and keys only.
import Fastify, { type FastifyInstance } from "fastify";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerAuth } from "../auth.js";
import { registerOriginGuard } from "../origin.js";
import { PreviewKeys } from "./preview.js";
import { DOOR_SESSION_HEADER, previewFrameworkErrors, registerSitePreview, registerSitePreviewGuards } from "./previewRoutes.js";
import { SITE_CSP } from "./serve.js";
import { SiteStore } from "./store.js";

const PLAYWRIGHT = process.env.CHOIBOT_TEST_PLAYWRIGHT;
// The person's home, not the test HOME of vitest.setup.ts.
const HOME = userInfo().homedir;
const SHELL = join(HOME, ".cache/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-linux64/chrome-headless-shell");
const LIBS = ["usr/lib/x86_64-linux-gnu", "lib/x86_64-linux-gnu"].map((p) => join(HOME, ".local/share/headless-libs", p)).join(":");

// A real small font: Next's Geist (latin), from the repo's node_modules. With no such file, only
// the font part is left out (its test says so).
function fontBytes(): Buffer | null {
  try {
    const next = dirname(createRequire(import.meta.url).resolve("next/package.json"));
    const p = join(next, "dist/next-devtools/server/font/geist-latin.woff2");
    return existsSync(p) ? readFileSync(p) : null;
  } catch {
    return null;
  }
}
const FONT = fontBytes();

// A 1×1 PNG.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
// "var": the classic scripts share one global scope.
const POST = `var post=(p,v)=>parent.postMessage(JSON.stringify({p,v}),"*");`;
const SITE: Record<string, string | Buffer> = {
  "index.html": `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="css/style.css">
<script src="js/classic.js"></script><script type="module" src="js/app.mjs"></script></head>
<body><p id="t" style="font-family:F">text</p><img id="i" src="img/pic.png" alt=""><a id="a" href="about/">About</a>
<script>${POST}
addEventListener("load", async () => {
  post("css", getComputedStyle(document.body).backgroundColor);
  const img = document.getElementById("i");
  post("img", img.complete && img.naturalWidth === 1 ? "ok" : "fail");
  try { const faces = await document.fonts.load("16px F"); post("font", faces.length > 0 && faces.every((f) => f.status === "loaded") ? "ok" : "fail"); }
  catch { post("font", "fail"); }
  try { const j = await (await fetch("data/a.json")).json(); post("fetch", j.a === 1 ? "ok" : "bad"); }
  catch { post("fetch", "fail"); }
  post("done", "index");
  setTimeout(() => document.getElementById("a").click(), 50);
});
</script></body></html>`,
  "about/index.html": `<!doctype html><meta charset="utf-8"><p>About</p><script>${POST}post("page2","ok")</script>`,
  "css/style.css": `body{background:rgb(1,2,3)}${FONT ? `@font-face{font-family:F;src:url(../fonts/f.woff2) format("woff2")}` : ""}`,
  "js/classic.js": `${POST}post("classic","ok")`,
  "js/app.mjs": `import { x } from "./dep.mjs";${POST}post("module",x)`,
  "js/dep.mjs": `export const x = "ok";`,
  "data/a.json": `{"a":1}`,
  "img/pic.png": PNG,
  ...(FONT ? { "fonts/f.woff2": FONT } : {}),
};

type Seen = { url: string; status: number; setCookie: boolean; csp: string | null };
type Run = { parts: Record<string, string>; seen: Seen[] };

type PwPage = {
  goto(url: string): Promise<unknown>;
  waitForFunction(fn: string, arg?: unknown, o?: { timeout: number }): Promise<unknown>;
  evaluate<T>(fn: string): Promise<T>;
  route(url: string, h: (route: { request(): { headers(): Record<string, string> }; continue(o: { headers: Record<string, string> }): Promise<void> }) => Promise<void>): Promise<void>;
  on(ev: "response", h: (r: { url(): string; status(): number; allHeaders(): Promise<Record<string, string>> }) => void): void;
  context(): { cookies(): Promise<unknown[]> };
  close(): Promise<void>;
};
type PwBrowser = { newPage(): Promise<PwPage>; close(): Promise<void> };

describe.skipIf(!PLAYWRIGHT)("Look at it in Chromium (runs with CHOIBOT_TEST_PLAYWRIGHT set)", () => {
  let base: string;
  let app: FastifyInstance;
  let browser: PwBrowser;
  let origin: string;
  let url: string;
  const heard: { url: string; cookie: boolean; origin: string | null }[] = [];
  const runs: Record<"plain" | "door", Run> = { plain: { parts: {}, seen: [] }, door: { parts: {}, seen: [] } };

  // The console's page: no cookie, the frame as the overlay makes it, the reports in window.OUT.
  const parentPage = (src: string) => `<!doctype html><meta charset="utf-8"><title>console</title>
<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" src="${src}"></iframe>
<script>window.OUT={};addEventListener("message",(e)=>{try{const m=JSON.parse(e.data);window.OUT[m.p]=m.v}catch{}})</script>`;

  async function run(door: boolean): Promise<Run> {
    const out: Run = { parts: {}, seen: [] };
    const page = await browser.newPage();
    const pending: Promise<void>[] = [];
    page.on("response", (r) => {
      if (!r.url().includes("/site-preview/")) return;
      pending.push(r.allHeaders().then((h) => {
        out.seen.push({ url: r.url(), status: r.status(), setCookie: "set-cookie" in h, csp: h["content-security-policy"] ?? null });
      }));
    });
    // The hosted door's mark on the frame's requests (its caller has no door session).
    if (door) {
      await page.route("**/site-preview/**", async (route) => {
        await route.continue({ headers: { ...route.request().headers(), [DOOR_SESSION_HEADER]: "none" } });
      });
    }
    await page.goto(`${origin}/test-parent`);
    await page.waitForFunction("window.OUT && window.OUT.page2 === 'ok'", null, { timeout: 15_000 }).catch(() => {});
    out.parts = await page.evaluate<Record<string, string>>("window.OUT || {}");
    expect(await page.context().cookies()).toEqual([]);
    await page.close();
    await Promise.all(pending);
    return out;
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), "preview-chromium-"));
    const sites = new SiteStore(join(base, "sites"));
    const d = await sites.begin();
    for (const [p, v] of Object.entries(SITE)) await d.add(p, typeof v === "string" ? Buffer.from(v) : v);
    const site = await d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings: [] });
    const keys = new PreviewKeys();
    url = `/site-preview/${keys.mint(site.id)}/`;

    // The app's order (server/index.ts): the preview's guards, the origin hook, the outer gate,
    // the routes. A test-only page stands for the console's page.
    process.env.CONSOLE_COOKIE_SECRET ??= "x".repeat(32);
    app = Fastify({ frameworkErrors: previewFrameworkErrors });
    registerSitePreviewGuards(app);
    app.addHook("onRequest", async (req) => {
      if ((req.raw.url ?? "").startsWith("/site-preview/")) {
        heard.push({ url: req.raw.url ?? "", cookie: req.headers.cookie !== undefined, origin: (req.headers.origin as string | undefined) ?? null });
      }
    });
    registerOriginGuard(app);
    registerAuth(app);
    registerSitePreview(app, { sites, keys });
    app.get("/test-parent", async (_req, reply) => reply.type("text/html; charset=utf-8").send(parentPage(`${url}index.html`)));
    await app.listen({ host: "127.0.0.1", port: 0 });
    const addr = app.server.address();
    origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    const pw = (await import(/* @vite-ignore */ `${PLAYWRIGHT}/index.mjs`)) as { chromium: { launch(o: object): Promise<PwBrowser> } };
    browser = await pw.chromium.launch({ executablePath: SHELL, args: ["--no-sandbox"], env: { ...process.env, LD_LIBRARY_PATH: LIBS } });
    runs.plain = await run(false);
    runs.door = await run(true);
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await app?.close();
    if (base) rmSync(base, { recursive: true, force: true });
  });

  for (const which of ["plain", "door"] as const) {
    const what = which === "door" ? "with the door's 'none' on each request" : "from the console's page";
    it(`${what}: the style sheet, the classic script, the module and its import, the picture, the fetch, the second page`, () => {
      const p = runs[which].parts;
      expect(p).toMatchObject({ classic: "ok", module: "ok", css: "rgb(1, 2, 3)", img: "ok", fetch: "ok", done: "index", page2: "ok" });
    });

    it.skipIf(!FONT)(`${what}: the font loads`, () => {
      expect(runs[which].parts.font).toBe("ok");
    });

    it(`${what}: every answer has the site's headers and sets no cookie`, () => {
      const seen = runs[which].seen;
      const names = seen.map((s) => s.url.slice(origin.length + url.length));
      for (const n of ["index.html", "css/style.css", "js/classic.js", "js/app.mjs", "js/dep.mjs", "img/pic.png", "data/a.json", "about/", ...(FONT ? ["fonts/f.woff2"] : [])]) {
        expect(names, n).toContain(n);
      }
      for (const s of seen) {
        expect(s.status, s.url).toBe(200);
        expect(s.csp, s.url).toBe(SITE_CSP);
        expect(s.setCookie, s.url).toBe(false);
      }
    });
  }

  it("no request of the frame carried a cookie; the frame's own requests have no origin of their own", () => {
    expect(heard.length).toBeGreaterThan(0);
    for (const h of heard) expect(h.cookie, h.url).toBe(false);
    // The module, the font and fetch() are sent with Origin: null.
    expect(heard.filter((h) => h.origin !== null).every((h) => h.origin === "null")).toBe(true);
    expect(heard.some((h) => h.origin === "null")).toBe(true);
  });
});
