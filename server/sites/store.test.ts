// server/sites/store.test.ts — the store of the sites' copies: states, Replace, Remove, the log,
// the id checks, the private folder.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSiteFilePath, NO_SITE, SITE_GONE, SiteStore, TARGET_GONE, type SiteRecord } from "./store.js";

let dir: string, root: string, clock: number, ids: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sites-store-"));
  root = join(dir, "sites");
  clock = 1_000;
  ids = ["s00000001", "s00000002", "s00000003", "s00000004"];
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const mk = () => new SiteStore(root, { now: () => clock, newId: () => ids.shift()! });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const logLines = () => readFileSync(join(root, "log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

async function offer(store: SiteStore, files: Record<string, string> = { "index.html": "<h1>Hi</h1>", "css/a.css": "p{}" }, replaces?: string): Promise<SiteRecord> {
  const d = await store.begin();
  for (const [p, t] of Object.entries(files)) await d.add(p, Buffer.from(t));
  return d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings: [], ...(replaces ? { replaces } : {}) });
}

describe("the sites store", () => {
  it("the folder is private: 0700, also when it was there with other rights; files 0600", async () => {
    mkdirSync(root, { mode: 0o755 });
    const store = mk();
    const rec = await offer(store);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, rec.id)).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, rec.id, "files", "css")).mode & 0o777).toBe(0o700);
    expect(store.filesDir(rec)).toBe(join(root, rec.id, "files"));
    expect(statSync(join(root, rec.id, "files", "index.html")).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, rec.id, "site.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(root, "log.jsonl")).mode & 0o777).toBe(0o600);
  });

  it("an offered copy: the files, the record with sizes and SHA-256, the added line", async () => {
    const store = mk();
    const rec = await offer(store);
    expect(rec).toMatchObject({ id: "s00000001", state: "offered", title: "Landing page", agentId: "a1", agentName: "Shop front", created: 1_000 });
    expect(rec.files).toEqual([
      { path: "index.html", size: 11, sha256: sha("<h1>Hi</h1>") },
      { path: "css/a.css", size: 3, sha256: sha("p{}") },
    ]);
    expect(readFileSync(join(store.filesDir(rec), "css", "a.css"), "utf8")).toBe("p{}");
    expect(await store.get(rec.id)).toEqual(rec);
    // An offered copy is not in the list of kept sites.
    expect(await store.list()).toEqual([]);
    expect(logLines()).toEqual([{ at: 1_000, site: rec.id, event: "added", agentId: "a1", files: rec.files.map((f) => ({ path: f.path, sha256: f.sha256 })) }]);
  });

  it("Keep: the state is kept, the time and the device are on the line; a second Keep changes nothing", async () => {
    const store = mk();
    const rec = await offer(store);
    clock = 2_000;
    const r = await store.keep(rec.id, "laptop");
    expect(r).toMatchObject({ ok: true, site: { state: "kept", keptAt: 2_000 } });
    expect(await store.list()).toMatchObject([{ id: rec.id, state: "kept" }]);
    clock = 3_000;
    expect(await store.keep(rec.id, "laptop")).toMatchObject({ ok: true, site: { keptAt: 2_000 } });
    expect(logLines().slice(1)).toEqual([{ at: 2_000, site: rec.id, event: "kept", device: "laptop" }]);
    expect(await store.keep("s99999999", "laptop")).toEqual({ ok: false, code: 409, error: SITE_GONE });
  });

  it("Replace: the kept site keeps its id and gets the new files; the offered folder goes", async () => {
    const store = mk();
    const first = await offer(store, { "index.html": "v1", "old.css": "x" });
    await store.keep(first.id, "laptop");
    const second = await offer(store, { "index.html": "v2", "img/a.png": "png" }, first.id);
    clock = 5_000;
    const r = await store.replace(second.id, first.id, "phone");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.site).toMatchObject({ id: first.id, state: "kept", keptAt: 5_000, files: second.files, folder: "files-1" });
    expect(r.site.replaces).toBeUndefined();
    expect(readFileSync(join(store.filesDir(r.site), "index.html"), "utf8")).toBe("v2");
    expect(existsSync(join(store.filesDir(r.site), "old.css"))).toBe(false);
    expect(existsSync(join(root, second.id))).toBe(false);
    expect(readdirSync(join(root, first.id)).sort()).toEqual(["files-1", "site.json"]);
    expect(await store.get(second.id)).toBeNull();
    expect(logLines().at(-1)).toEqual({ at: 5_000, site: first.id, event: "replaced", from: second.id, agentId: "a1", device: "phone",
      files: second.files.map((f) => ({ path: f.path, sha256: f.sha256 })) });
  });

  it("a second Replace: files-2, the share stays, the old folder goes", async () => {
    const store = mk();
    const a = await offer(store, { "index.html": "v1" });
    await store.keep(a.id, "d");
    const share = { linkKey: "0123456789abcdef0123456789abcdef", until: 99_000, sharedAt: 1_000, device: "laptop" };
    await store.setShare(a.id, share);
    await store.replace((await offer(store, { "index.html": "v2" }, a.id)).id, a.id, "d");
    const r = await store.replace((await offer(store, { "index.html": "v3" }, a.id)).id, a.id, "d");
    expect(r.ok && r.site).toMatchObject({ folder: "files-2", share });
    expect(readdirSync(join(root, a.id)).sort()).toEqual(["files-2", "site.json"]);
    expect(readFileSync(join(store.filesDir((await store.get(a.id))!), "index.html"), "utf8")).toBe("v3");
  });

  it("a Replace by a copy with warnings, straight to the store (no Sharing at this start): the share goes", async () => {
    const store = mk();
    const a = await offer(store, { "index.html": "v1" });
    await store.keep(a.id, "d");
    await store.setShare(a.id, { linkKey: "0123456789abcdef0123456789abcdef", until: 99_000, sharedAt: 1_000, device: "laptop" });
    const d = await store.begin();
    await d.add("index.html", Buffer.from("mail me: a@example.com"));
    const b = await d.finish({ title: "Landing page", agentId: "a1", agentName: "Shop front", warnings: [{ file: "index.html", kind: "email" }], replaces: a.id });
    const r = await store.replace(b.id, a.id, "d");
    expect(r.ok && r.site.share).toBeUndefined();
    expect(r.ok && r.site.warnings).toEqual([{ file: "index.html", kind: "email" }]);
    expect((await store.get(a.id))!.share).toBeUndefined();
  });

  // A stop of the console after each step of a Replace: after the next start's sweep the kept site
  // has one files folder, the one that site.json names, and its files match its list.
  for (const step of ["moved", "written", "old-removed"] as const) {
    it(`Replace stopped after "${step}": the kept site matches its record after the sweep`, async () => {
      const store = mk();
      const a = await offer(store, { "index.html": "v1", "old.css": "x" });
      await store.keep(a.id, "d");
      const b = await offer(store, { "index.html": "v2", "new.css": "y" }, a.id);
      const stopping = new SiteStore(root, { now: () => clock, afterStep: (s) => { if (s === step) throw new Error("stop"); } });
      await expect(stopping.replace(b.id, a.id, "d")).rejects.toThrow("stop");
      const next = mk();
      await next.sweep(new Set([b.id]));
      const rec = (await next.get(a.id))!;
      expect(rec.state).toBe("kept");
      const named = rec.folder ?? "files";
      expect(readdirSync(join(root, a.id)).sort()).toEqual([named, "site.json"].sort());
      const onDisk = readdirSync(next.filesDir(rec)).sort();
      expect(onDisk).toEqual(rec.files.map((f) => f.path).sort());
      for (const f of rec.files) expect(sha(readFileSync(join(next.filesDir(rec), f.path), "utf8"))).toBe(f.sha256);
      // Before site.json names the new folder: the old site. After: the new one.
      expect(readFileSync(join(next.filesDir(rec), "index.html"), "utf8")).toBe(step === "moved" ? "v1" : "v2");
      // The offered copy lost its files to the stopped Replace: it is a part copy and goes.
      expect(existsSync(join(root, b.id))).toBe(false);
      expect(await next.keep(b.id, "d")).toEqual({ ok: false, code: 409, error: SITE_GONE });
    });
  }

  it("a second press of the same Replace (a failed ticket write): ok, the same site, nothing moves; replacedBy names the last copy", async () => {
    const store = mk();
    const a = await offer(store, { "index.html": "v1" });
    await store.keep(a.id, "d");
    const b = await offer(store, { "index.html": "v2" }, a.id);
    clock = 5_000;
    const r = await store.replace(b.id, a.id, "d");
    expect(r.ok && r.site.replacedBy).toBe(b.id);
    expect(JSON.parse(readFileSync(join(root, a.id, "site.json"), "utf8")).replacedBy).toBe(b.id);
    const lines = logLines().length;
    clock = 6_000;
    expect(await store.replace(b.id, a.id, "d")).toEqual(r);
    expect(logLines()).toHaveLength(lines);
    expect(readdirSync(join(root, a.id)).sort()).toEqual(["files-1", "site.json"]);
    // A later Replace: replacedBy names it; the earlier copy no longer answers ok.
    const c = await offer(store, { "index.html": "v3" }, a.id);
    expect((await store.replace(c.id, a.id, "d")).ok).toBe(true);
    expect((await store.get(a.id))!.replacedBy).toBe(c.id);
    expect(await store.replace(b.id, a.id, "d")).toEqual({ ok: false, code: 409, error: SITE_GONE });
    // A stop after site.json names the new files: the second press ends the Replace (the offered
    // folder goes) and answers ok.
    const d = await offer(store, { "index.html": "v4" }, a.id);
    const stopping = new SiteStore(root, { now: () => clock, afterStep: (st) => { if (st === "written") throw new Error("stop"); } });
    await expect(stopping.replace(d.id, a.id, "d")).rejects.toThrow("stop");
    expect(existsSync(join(root, d.id))).toBe(true);
    expect(await store.replace(d.id, a.id, "d")).toMatchObject({ ok: true, site: { id: a.id, replacedBy: d.id } });
    expect(existsSync(join(root, d.id))).toBe(false);
  });

  it("done(): kept for a kept copy; replaced when the target names the copy; else null", async () => {
    const store = mk();
    const a = await offer(store, { "index.html": "v1" });
    expect(await store.done(a.id)).toBeNull();
    await store.keep(a.id, "d");
    expect(await store.done(a.id)).toBe("kept");
    const b = await offer(store, { "index.html": "v2" }, a.id);
    expect(await store.done(b.id, a.id)).toBeNull();
    await store.replace(b.id, a.id, "d");
    expect(await store.done(b.id, a.id)).toBe("replaced");
    expect(await store.done(b.id)).toBeNull();
    expect(await store.done(b.id, "s99999999")).toBeNull();
    expect(await store.done("s99999999", a.id)).toBeNull();
  });

  it("Replace of an offered copy whose files are gone: SITE_GONE, the kept site stays", async () => {
    const store = mk();
    const a = await offer(store, { "index.html": "v1" });
    await store.keep(a.id, "d");
    const b = await offer(store, { "index.html": "v2" }, a.id);
    rmSync(join(root, b.id, "files"), { recursive: true });
    expect(await store.replace(b.id, a.id, "d")).toEqual({ ok: false, code: 409, error: SITE_GONE });
    expect(readFileSync(join(store.filesDir((await store.get(a.id))!), "index.html"), "utf8")).toBe("v1");
  });

  it("the sweep deletes a temp file of site.json and a folder that site.json does not name", async () => {
    const store = mk();
    const a = await offer(store);
    await store.keep(a.id, "d");
    mkdirSync(join(root, a.id, "files-7"));
    mkdirSync(join(root, a.id, "files.old"));
    writeFileSync(join(root, a.id, "site.json.tmp-123"), "{");
    await store.sweep(new Set());
    expect(readdirSync(join(root, a.id)).sort()).toEqual(["files", "site.json"]);
  });

  it("setShare: only a kept site, a link key of 32 hex; null clears it; the folder name is checked", async () => {
    const store = mk();
    const a = await offer(store);
    const share = { linkKey: "a".repeat(32), until: 5, sharedAt: 1, device: "d" };
    expect(await store.setShare(a.id, share)).toBeNull();
    await store.keep(a.id, "d");
    await expect(store.setShare(a.id, { ...share, linkKey: "A".repeat(32) })).rejects.toThrow();
    expect((await store.setShare(a.id, share))?.share).toEqual(share);
    expect((await store.get(a.id))?.share).toEqual(share);
    expect((await store.setShare(a.id, null))?.share).toBeUndefined();
    expect((await store.get(a.id))?.share).toBeUndefined();
    expect(() => store.filesDir({ id: a.id, folder: "../x" })).toThrow();
    // A bad folder name in site.json is a bad shape.
    const rec = JSON.parse(readFileSync(join(root, a.id, "site.json"), "utf8"));
    writeFileSync(join(root, a.id, "site.json"), JSON.stringify({ ...rec, folder: "../../etc" }));
    await expect(store.get(a.id)).rejects.toThrow(/bad shape/);
  });

  it("Replace needs an offered copy and a kept target", async () => {
    const store = mk();
    const a = await offer(store);
    const b = await offer(store, undefined, a.id);
    // The target is offered, not kept.
    expect(await store.replace(b.id, a.id, "d")).toEqual({ ok: false, code: 409, error: TARGET_GONE });
    await store.keep(a.id, "d");
    expect(await store.replace("s99999999", a.id, "d")).toEqual({ ok: false, code: 409, error: SITE_GONE });
    expect(await store.replace(b.id, "s99999999", "d")).toEqual({ ok: false, code: 409, error: TARGET_GONE });
    // Nothing moved.
    expect(readdirSync(join(root, b.id, "files")).sort()).toEqual(["css", "index.html"]);
  });

  it("Remove: only a kept site, its folder goes, the line names the device", async () => {
    const store = mk();
    const a = await offer(store);
    expect(await store.remove(a.id, "laptop")).toBeNull();
    await store.keep(a.id, "laptop");
    clock = 9_000;
    expect(await store.remove(a.id, "phone")).toMatchObject({ id: a.id });
    expect(existsSync(join(root, a.id))).toBe(false);
    expect(await store.list()).toEqual([]);
    expect(await store.remove(a.id, "phone")).toBeNull();
    expect(logLines().at(-1)).toEqual({ at: 9_000, site: a.id, event: "removed", device: "phone" });
  });

  it("drop: only an offered copy goes; a kept site stays", async () => {
    const store = mk();
    const a = await offer(store);
    const b = await offer(store);
    await store.keep(b.id, "d");
    expect(await store.drop(a.id, "no")).toBe(true);
    expect(await store.drop(b.id, "no")).toBe(false);
    expect(await store.drop("../x", "no")).toBe(false);
    expect(existsSync(join(root, a.id))).toBe(false);
    expect(existsSync(join(root, b.id))).toBe(true);
    expect(logLines().filter((l) => l.event === "dropped")).toEqual([{ at: 1_000, site: a.id, event: "dropped", why: "no" }]);
  });

  it("the sweep at start: an offered copy with no open ticket, a part copy and leftovers go", async () => {
    const store = mk();
    const open = await offer(store);
    const orphan = await offer(store);
    const kept = await offer(store);
    await store.keep(kept.id, "d");
    mkdirSync(join(root, "s0000000z", "files"), { recursive: true }); // no site.json: a part copy
    mkdirSync(join(root, `${kept.id}.removing`));
    mkdirSync(join(root, kept.id, "files.next"));
    writeFileSync(join(root, "notes.txt"), "x");
    expect(await store.sweep(new Set([open.id]))).toBe(2);
    expect(readdirSync(root).sort()).toEqual([open.id, kept.id, "log.jsonl", "notes.txt"].sort());
    expect(readdirSync(join(root, kept.id)).sort()).toEqual(["files", "site.json"]);
  });

  it("the sweep leaves a copy that is being made", async () => {
    const store = mk();
    const d = await store.begin();
    await d.add("index.html", Buffer.from("x"));
    expect(await store.sweep(new Set())).toBe(0);
    expect(existsSync(d.dir)).toBe(true);
    await d.discard();
    expect(existsSync(d.dir)).toBe(false);
  });

  it("ids: a path is made only from a valid id and a checked file path", async () => {
    const store = mk();
    for (const bad of ["../s00000001", "s0000000", "S00000001", "s00000001/..", "", "s0000000_"]) {
      expect(await store.get(bad)).toBeNull();
      expect(await store.remove(bad, "d")).toBeNull();
      expect(() => store.filesDir({ id: bad })).toThrow();
    }
    expect(NO_SITE).toBe("No such site.");
    const d = await store.begin();
    for (const bad of ["../x.html", "a/../b.html", ".env", "a//b.html", "/abs.html", "a\\b.html", "a/.git/x"]) {
      expect(isSiteFilePath(bad), bad).toBe(false);
      await expect(d.add(bad, Buffer.from("x")), bad).rejects.toThrow();
    }
    expect(isSiteFilePath("css/site.min.css")).toBe(true);
    await d.discard();
  });

  it("a record of a bad shape is an error, never a missing site; the sweep leaves it", async () => {
    const store = mk();
    const a = await offer(store);
    writeFileSync(join(root, a.id, "site.json"), JSON.stringify({ v: 1, id: a.id }));
    await expect(store.get(a.id)).rejects.toThrow(/bad shape/);
    expect(await store.sweep(new Set())).toBe(0);
    expect(existsSync(join(root, a.id))).toBe(true);
  });

  it("a copy never writes over a file", async () => {
    const store = mk();
    const d = await store.begin();
    await d.add("index.html", Buffer.from("one"));
    await expect(d.add("index.html", Buffer.from("two"))).rejects.toThrow();
    await d.finish({ title: "T", agentId: "a1", agentName: "A", warnings: [] });
    await expect(d.add("b.html", Buffer.from("x"))).rejects.toThrow(/closed/);
    expect(readFileSync(join(store.filesDir(d), "index.html"), "utf8")).toBe("one");
  });
});
