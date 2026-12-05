// server/sites/copy.test.ts — the copy of a site at `queue add`: the names first, then each file
// through the boundary of a doc ticket's file (media.ts), the limits, the time limit, and no part
// copy left after a refusal.
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AsAgent } from "../chief/queue/media.js";
import { SITE_MAX_FILE_BYTES } from "./check.js";
import { copySite, SITE_TOO_SLOW, siteTicketOf } from "./copy.js";
import { SiteStore } from "./store.js";

let tmp: string, ws: string, cwd: string, site: string, store: SiteStore;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sites-copy-"));
  ws = join(tmp, "ws");
  cwd = join(ws, "agent");
  site = join(cwd, "site");
  mkdirSync(site, { recursive: true });
  store = new SiteStore(join(tmp, "sites"));
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const meta = { title: "Landing page", agentId: "a1", agentName: "Shop front" };
const put = (rel: string, text: string | Buffer, under = site) => {
  mkdirSync(join(under, rel, ".."), { recursive: true });
  writeFileSync(join(under, rel), text);
};
// The copies in the store: no folder but the log stays after a refusal.
const copies = () => (existsSync(store.root) ? readdirSync(store.root).filter((n) => n !== "log.jsonl") : []);
const copy = (files: string[], o: Partial<Parameters<typeof copySite>[0]> = {}) =>
  copySite({ store, roots: [ws], cwd, dir: "site", files, meta, ...o });

describe("the copy of a site, no strong protection", () => {
  it("copies each file as it was read, with its SHA-256; nested folders; an empty file", async () => {
    put("index.html", "<h1>Hi</h1>");
    put("css/a.css", "p{}");
    put("img/deep/x.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put("empty.txt", "");
    const r = await copy(["index.html", "css/a.css", "img/deep/x.png", "empty.txt"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.site.state).toBe("offered");
    expect(r.site.files.map((f) => [f.path, f.size])).toEqual([["index.html", 11], ["css/a.css", 3], ["img/deep/x.png", 4], ["empty.txt", 0]]);
    expect(r.site.files[0]!.sha256).toBe(createHash("sha256").update("<h1>Hi</h1>").digest("hex"));
    expect(readFileSync(join(store.filesDir(r.site), "img", "deep", "x.png"))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    // A change of the agent's file after the ticket does not change the copy.
    put("index.html", "changed");
    expect(readFileSync(join(store.filesDir(r.site), "index.html"), "utf8")).toBe("<h1>Hi</h1>");
  });

  it("the scan gives warnings, never a refusal; the ticket carries the counts", async () => {
    put("index.html", '<a href="/about.html">About</a>');
    put("about.html", "Write to ann@example.com");
    put("app.js", 'const password = "hunter22";');
    const r = await copy(["index.html", "about.html", "app.js"]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.site.warnings).toEqual([
      { file: "index.html", kind: "top-links" }, { file: "about.html", kind: "email" }, { file: "app.js", kind: "password" },
    ]);
    expect(siteTicketOf(r.site)).toEqual({
      id: r.site.id, files: 3, bytes: r.site.files.reduce((n, f) => n + f.size, 0), names: ["index.html", "about.html", "app.js"],
      pictures: 0, fonts: 0, warnings: r.site.warnings, checks: 2, topLinks: 1,
    });
  });

  it("the ticket keeps 5 warnings of each kind; the counts cover all", () => {
    const warnings = Array.from({ length: 8 }, (_, i) => ({ file: `p${i}.html`, kind: "email" as const }));
    const t = siteTicketOf({ id: "s00000001", files: [{ path: "index.html", size: 1, sha256: "0".repeat(64) }], warnings }, "Old");
    expect(t.warnings).toHaveLength(5);
    expect(t).toMatchObject({ checks: 8, topLinks: 0, replacesTitle: "Old" });
  });

  it("the names are checked before any file is read: no copy is made", async () => {
    put("index.html", "x");
    expect(await copy(["index.html", ".env"])).toEqual({ ok: false, error: '".env": a name that starts with a dot is not part of a site.' });
    expect(await copy(["about.html"])).toEqual({ ok: false, error: "The site has no index.html at the top of its folder." });
    expect(await copy(["index.html", "../x.html"])).toMatchObject({ ok: false });
    expect(copies()).toEqual([]);
  });

  it("a link inside the folder is refused, and the part copy is deleted", async () => {
    put("index.html", "x");
    put("real.css", "p{}");
    symlinkSync(join(site, "real.css"), join(site, "link.css"));
    expect(await copy(["index.html", "link.css"])).toEqual({ ok: false, error: '"link.css": is a symlink' });
    expect(copies()).toEqual([]);
  });

  it("a file whose real path leaves the site folder is refused, also when it stays in the agent's folder", async () => {
    put("index.html", "x");
    put("secret.txt", "s", cwd);
    mkdirSync(join(cwd, "other"));
    writeFileSync(join(cwd, "other", "a.css"), "p{}");
    symlinkSync(join(cwd, "other"), join(site, "css"));
    expect(await copy(["index.html", "css/a.css"])).toEqual({ ok: false, error: '"css/a.css": outside the site folder' });
    expect(copies()).toEqual([]);
  });

  it("a site folder outside the agent's folder is refused, by its text or by its real path", async () => {
    mkdirSync(join(tmp, "elsewhere"));
    writeFileSync(join(tmp, "elsewhere", "index.html"), "x");
    expect(await copy(["index.html"], { dir: "../../elsewhere" })).toEqual({ ok: false, error: '"../../elsewhere": outside the agent folder' });
    symlinkSync(join(tmp, "elsewhere"), join(cwd, "out"));
    expect(await copy(["index.html"], { dir: "out" })).toEqual({ ok: false, error: '"out": outside the agent folder' });
    expect(await copy(["index.html"], { dir: "nope" })).toEqual({ ok: false, error: '"nope": not found' });
    // An agent folder outside the agent roots.
    expect(await copy(["index.html"], { roots: [join(tmp, "elsewhere")] })).toEqual({ ok: false, error: "agent folder outside the agent roots" });
    expect(copies()).toEqual([]);
  });

  it("a file with another hard link, a folder in the list, a missing file: refused, no part copy", async () => {
    put("index.html", "x");
    put("a.css", "p{}");
    linkSync(join(site, "a.css"), join(cwd, "b.css"));
    expect(await copy(["index.html", "a.css"])).toEqual({ ok: false, error: '"a.css": has other hard links' });
    mkdirSync(join(site, "dir.css"));
    expect(await copy(["index.html", "dir.css"])).toEqual({ ok: false, error: '"dir.css": not a regular file' });
    expect(await copy(["index.html", "gone.css"])).toEqual({ ok: false, error: '"gone.css": not found' });
    expect(copies()).toEqual([]);
  });

  it("the limits: one file over 5 MB, a site over 25 MB, more than 200 files", async () => {
    put("index.html", "x");
    put("big.png", Buffer.alloc(SITE_MAX_FILE_BYTES + 1));
    expect(await copy(["index.html", "big.png"])).toEqual({ ok: false, error: '"big.png" is larger than 5 MB, the limit for one file.' });
    const parts = Array.from({ length: 6 }, (_, i) => `p${i}.png`);
    for (const p of parts) put(p, Buffer.alloc(SITE_MAX_FILE_BYTES - 10));
    expect(await copy(["index.html", ...parts])).toEqual({ ok: false, error: "The site is larger than 25 MB, the limit for one site." });
    const many = ["index.html", ...Array.from({ length: 200 }, (_, i) => `f${i}.css`)];
    expect(await copy(many)).toEqual({ ok: false, error: "The site has 201 files. The limit is 200." });
    expect(copies()).toEqual([]);
  });

  it("the time limit: over 60 s the ticket is refused and the part copy is deleted (a fake clock)", async () => {
    put("index.html", "x");
    put("a.css", "p{}");
    put("b.css", "p{}");
    let t = 0;
    const now = () => { const v = t; t += 30_000; return v; };
    expect(await copy(["index.html", "a.css", "b.css"], { now })).toEqual({ ok: false, error: SITE_TOO_SLOW });
    expect(SITE_TOO_SLOW).toBe("The site is too large to copy.");
    expect(copies()).toEqual([]);
  });
});

describe("the copy of a site with strong protection (each file read as the agent)", () => {
  it("each read is of an absolute path in the site folder; the console opens none", async () => {
    const seen: string[] = [];
    const asAgent: AsAgent = async (abs, max) => { seen.push(abs); expect(max).toBe(SITE_MAX_FILE_BYTES); return Buffer.from(`data of ${abs.slice(site.length + 1)}`); };
    // No file is on the disk: only the helper reads.
    const r = await copy(["index.html", "css/a.css"], { asAgent, roots: [] });
    expect(r.ok).toBe(true);
    expect(seen).toEqual([join(site, "index.html"), join(site, "css", "a.css")]);
    if (r.ok) expect(readFileSync(join(store.filesDir(r.site), "css", "a.css"), "utf8")).toBe("data of css/a.css");
  });

  it("a site folder outside the agent's folder by its text: refused before any read", async () => {
    let reads = 0;
    const asAgent: AsAgent = async () => { reads += 1; return Buffer.from("x"); };
    expect(await copy(["index.html"], { asAgent, dir: "../other" })).toEqual({ ok: false, error: '"../other": outside the agent folder' });
    expect(await copy(["index.html"], { asAgent, dir: "/etc" })).toEqual({ ok: false, error: '"/etc": outside the agent folder' });
    expect(reads).toBe(0);
  });

  it("a refused read and a slow read: no part copy; a late answer writes nothing", async () => {
    const refusing: AsAgent = async (abs) => { if (abs.endsWith("b.css")) throw new Error("not found"); return Buffer.from("x"); };
    expect(await copy(["index.html", "b.css"], { asAgent: refusing })).toEqual({ ok: false, error: '"b.css": not found' });
    let release!: () => void;
    const slow: AsAgent = async (abs) => {
      if (abs.endsWith("index.html")) return Buffer.from("x");
      await new Promise<void>((r) => { release = r; });
      return Buffer.from("late");
    };
    expect(await copy(["index.html", "slow.css"], { asAgent: slow, maxMs: 30 })).toEqual({ ok: false, error: SITE_TOO_SLOW });
    expect(copies()).toEqual([]);
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect(copies()).toEqual([]);
  });
});
