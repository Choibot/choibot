// server/sites/store.ts — the copies of the sites that agents offer (spec item 4b).
//
// One folder, sitesDataDir() (server/layout.ts), private to the console account (folder 0700,
// files 0600), never in the widgets folder or an agent's folder (sitesDirProblem):
//   <root>/<site id>/site.json   the record: title, agent, file list with sizes and SHA-256, state,
//                                the folder of its files, the share (4d)
//   <root>/<site id>/files/...   the copied files, as the check (check.ts) let them in; after a
//                                Replace the folder is files-<n>, the one that site.json names
//   <root>/log.jsonl             one line per event of any site: added, kept, replaced, removed,
//                                dropped, shared, resumed, stopped, ended
// A site is "offered" while its ticket is open, "kept" after the person's Keep. Only the console
// writes here: a copy never changes after its ticket. A Replace moves the files of an offered copy
// into a kept site, which keeps its id. A No, a withdraw or any other end of the ticket drops the
// offered copy; a kept site goes only by the person's Remove.
//
// site.json is written last: a folder with no site.json is a part copy. site.json is written by a
// temp file and a rename, so it always names a folder that is there. Every change of state goes
// through one chain (server/chief/files.ts onChain), so a Keep, a Replace and a Remove never cross.
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { appendJsonl, atomicWrite, onChain } from "../chief/files.js";
import type { SiteWarning } from "../chief/queue/types.js";
import { isSiteId, newSiteId } from "./id.js";

export type SiteFile = { path: string; size: number; sha256: string };
export type SiteState = "offered" | "kept";
// A kept site that people can open with a link (4d, server/sites/sharing.ts): the link key (32
// lower-case hex), the end date, the time and the device of the press.
export type SiteShare = { linkKey: string; until: number; sharedAt: number; device: string };
export type SiteRecord = {
  v: 1; id: string; title: string; agentId: string; agentName: string; created: number;
  state: SiteState; replaces?: string; keptAt?: number; files: SiteFile[]; warnings: SiteWarning[];
  // The folder of the files in the site's folder: "files" (no field) or "files-<n>" after a Replace.
  folder?: string;
  share?: SiteShare;
  // A kept site: the offered copy of its last Replace (a second press of that Replace answers ok).
  replacedBy?: string;
};
export type SiteEvent = "added" | "kept" | "replaced" | "removed" | "dropped" | "shared" | "resumed" | "stopped" | "ended" | "public";

export type SiteResult = { ok: true; site: SiteRecord } | { ok: false; code: 404 | 409; error: string };

export const NO_SITE = "No such site.";
export const SITE_GONE = "The copy of this site is gone. Ask the agent to offer it again.";
export const TARGET_GONE = "The site that this one replaces is gone.";

const WARNING_KINDS = ["key", "password", "email", "top-links"] as const;
// The names of the files folder of a site: "files", or "files-<n>" (a Replace). The sweep also knows
// the names of a 4b Replace ("files.next", "files.old").
const FOLDER_RE = /^files(?:-[1-9][0-9]{0,8})?$/;
const ANY_FOLDER_RE = /^files(?:-[0-9]+|\.next|\.old)?$/;
export const LINK_KEY_RE = /^[0-9a-f]{32}$/;
// The record as site.json holds it. passthrough: a field that a later version adds stays.
const recordShape = z.object({
  v: z.literal(1), id: z.string().refine(isSiteId), title: z.string(), agentId: z.string(), agentName: z.string(),
  created: z.number(), state: z.enum(["offered", "kept"]), replaces: z.string().refine(isSiteId).optional(),
  keptAt: z.number().optional(),
  files: z.array(z.object({ path: z.string(), size: z.number().int().min(0), sha256: z.string().regex(/^[0-9a-f]{64}$/) })),
  warnings: z.array(z.object({ file: z.string(), kind: z.enum(WARNING_KINDS) })),
  folder: z.string().regex(FOLDER_RE).optional(),
  share: z.object({ linkKey: z.string().regex(LINK_KEY_RE), until: z.number(), sharedAt: z.number(), device: z.string() }).optional(),
  replacedBy: z.string().refine(isSiteId).optional(),
}).passthrough();

// A path of a file in a site: names of letters, digits, ".", "_", "-", none that starts with a
// dot, joined by "/" (check.ts lets in no other). The store makes no path from any other text.
const FILE_PATH_RE = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
export const isSiteFilePath = (p: string): boolean => FILE_PATH_RE.test(p);

const code = (err: unknown): string => (err as NodeJS.ErrnoException | undefined)?.code ?? "error";

// Is `a` the folder `b`, or in it?
const within = (a: string, b: string): boolean => a === b || a.startsWith(b.endsWith(sep) ? b : `${b}${sep}`);

// Why `dir` cannot hold the copies of the sites, or null. The agents reach the widgets folder and
// their own folders: the copies are never in one of them, and none of them is in the copies' folder.
export function sitesDirProblem(dir: string, o: { widgets: string; agentRoots: readonly string[] }): string | null {
  const d = resolve(dir);
  const w = resolve(o.widgets);
  if (within(d, w) || within(w, d)) return `the sites folder ${d} is in, or holds, the widgets folder ${w}`;
  for (const r of o.agentRoots.map((x) => resolve(x))) {
    if (within(d, r) || within(r, d)) return `the sites folder ${d} is in, or holds, an agent's folder ${r}`;
  }
  return null;
}

// One copy being made: its files, then its record. Nothing else writes in its folder.
export class SiteDraft {
  private readonly files: SiteFile[] = [];
  private closed = false;

  constructor(private readonly store: SiteStore, readonly id: string, readonly dir: string) {}

  // One file, written as given (0600, never over a file) and hashed from the same bytes.
  async add(path: string, data: Uint8Array): Promise<SiteFile> {
    if (this.closed) throw new Error("the copy is closed");
    if (!isSiteFilePath(path)) throw new Error("not a file path of a site");
    const abs = join(this.dir, "files", path);
    await mkdir(dirname(abs), { recursive: true, mode: 0o700 });
    await writeFile(abs, data, { mode: 0o600, flag: "wx" });
    const f: SiteFile = { path, size: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") };
    this.files.push(f);
    return f;
  }

  list(): readonly SiteFile[] { return this.files; }

  // The record (state offered), written last, and the "added" line.
  async finish(meta: { title: string; agentId: string; agentName: string; replaces?: string; warnings: SiteWarning[] }): Promise<SiteRecord> {
    if (this.closed) throw new Error("the copy is closed");
    const rec: SiteRecord = {
      v: 1, id: this.id, title: meta.title, agentId: meta.agentId, agentName: meta.agentName, created: this.store.now(),
      state: "offered", ...(meta.replaces !== undefined ? { replaces: meta.replaces } : {}),
      files: [...this.files], warnings: meta.warnings,
    };
    await atomicWrite(join(this.dir, "site.json"), JSON.stringify(rec, null, 2));
    this.closed = true;
    this.store.drafts.delete(this.id);
    await this.store.log(this.id, "added", { agentId: meta.agentId, files: this.files.map((f) => ({ path: f.path, sha256: f.sha256 })) });
    return rec;
  }

  // The part copy goes: its folder and every file in it.
  async discard(): Promise<void> {
    this.closed = true;
    try {
      await rm(this.dir, { recursive: true, force: true });
    } finally {
      this.store.drafts.delete(this.id);
    }
  }
}

// The steps of a Replace after which a test stops it (a stop of the console there).
export type ReplaceStep = "moved" | "written" | "old-removed";

export class SiteStore {
  readonly now: () => number;
  private readonly newId: () => string;
  private readonly afterStep: (step: ReplaceStep) => void | Promise<void>;
  // The copies being made: the sweep leaves them.
  readonly drafts = new Set<string>();

  constructor(readonly root: string, o: { now?: () => number; newId?: () => string; afterStep?: (step: ReplaceStep) => void | Promise<void> } = {}) {
    this.root = resolve(root);
    this.now = o.now ?? Date.now;
    this.newId = o.newId ?? newSiteId;
    this.afterStep = o.afterStep ?? (() => {});
  }

  private get chain(): string { return `sites:${this.root}`; }
  private siteDir(id: string): string {
    if (!isSiteId(id)) throw new Error("not a site id");
    return join(this.root, id);
  }
  // The folder of a site's files, as its record names it (4c and 4d serve from it). It takes the
  // record, never an id: after a Replace the folder has a new name.
  filesDir(site: Pick<SiteRecord, "id" | "folder">): string {
    const folder = site.folder ?? "files";
    if (!FOLDER_RE.test(folder)) throw new Error("not a files folder");
    return join(this.siteDir(site.id), folder);
  }
  get logFile(): string { return join(this.root, "log.jsonl"); }

  // The folder, private to the console account, also when it was there with other rights.
  async ensure(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
  }

  async log(site: string, event: SiteEvent, extra: Record<string, unknown> = {}): Promise<void> {
    await appendJsonl(this.logFile, { at: this.now(), site, event, ...extra });
  }

  // A new copy in a new folder (a fresh id; never an existing folder).
  async begin(): Promise<SiteDraft> {
    await this.ensure();
    for (let i = 0; i < 5; i++) {
      const id = this.newId();
      if (!isSiteId(id)) throw new Error("not a site id");
      const dir = this.siteDir(id);
      try {
        await mkdir(dir, { mode: 0o700 });
      } catch (err) {
        if (code(err) === "EEXIST") continue;
        throw err;
      }
      this.drafts.add(id);
      await mkdir(join(dir, "files"), { mode: 0o700 });
      return new SiteDraft(this, id, dir);
    }
    throw new Error("no free site id");
  }

  // The record of a site; null for an id that is not valid, a missing site or a part copy. A
  // record of a bad shape is an error, never "no site": the sweep would delete it.
  async get(id: string): Promise<SiteRecord | null> {
    if (!isSiteId(id)) return null;
    let text: string;
    try {
      text = await readFile(join(this.siteDir(id), "site.json"), "utf8");
    } catch (err) {
      if (code(err) === "ENOENT" || code(err) === "ENOTDIR") return null;
      throw err;
    }
    const r = recordShape.safeParse(JSON.parse(text));
    if (!r.success || r.data.id !== id) throw new Error(`the record of site ${id} has a bad shape`);
    return r.data as SiteRecord;
  }

  private async ids(): Promise<string[]> {
    try {
      return (await readdir(this.root)).filter(isSiteId).sort();
    } catch (err) {
      if (code(err) === "ENOENT") return [];
      throw err;
    }
  }

  // The kept sites, the last kept first. A record that cannot be read is left out (and told).
  async list(): Promise<SiteRecord[]> {
    const out: SiteRecord[] = [];
    for (const id of await this.ids()) {
      try {
        const r = await this.get(id);
        if (r?.state === "kept") out.push(r);
      } catch (e) {
        console.warn(`[sites] ${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out.sort((a, b) => (b.keptAt ?? 0) - (a.keptAt ?? 0) || a.id.localeCompare(b.id));
  }

  private async write(rec: SiteRecord): Promise<void> {
    await atomicWrite(join(this.siteDir(rec.id), "site.json"), JSON.stringify(rec, null, 2));
  }

  // The person's Keep: an offered copy is kept. A kept one stays kept (a second press after a
  // failed ticket write).
  keep(id: string, device: string): Promise<SiteResult> {
    return onChain(this.chain, async () => {
      const rec = await this.get(id);
      if (!rec) return { ok: false, code: 409, error: SITE_GONE };
      if (rec.state === "kept") return { ok: true, site: rec };
      const next: SiteRecord = { ...rec, state: "kept", keptAt: this.now() };
      await this.write(next);
      await this.log(id, "kept", { device });
      return { ok: true, site: next };
    });
  }

  // The person's Replace: the files of the offered copy `id` become the files of the kept site
  // `target`, which keeps its id (and its share, 4d: the link then opens the new files; a copy with
  // warnings comes through Sharing.replace, which stops the share first, and its share goes here in
  // any case). The
  // offered folder goes. The order holds at a stop of the console after any step: the new files go
  // into a folder of a new name, then site.json names it (temp file + rename), then the old folder
  // goes. Before the rename of site.json the site has its old files and list; after it, the new
  // ones. The sweep at start deletes a files folder that site.json does not name.
  // The target's site.json keeps the offered id (replacedBy): a second press of the same Replace
  // (after a failed ticket write, or a stop after site.json names the new files) answers ok, and
  // the offered folder goes if it is still there.
  replace(id: string, target: string, device: string): Promise<SiteResult> {
    return onChain(this.chain, async () => {
      const old = await this.get(target);
      if (old?.state === "kept" && old.replacedBy === id) {
        await rm(this.siteDir(id), { recursive: true, force: true });
        return { ok: true, site: old };
      }
      const rec = await this.get(id);
      if (!rec || rec.state !== "offered") return { ok: false, code: 409, error: SITE_GONE };
      if (!old || old.state !== "kept") return { ok: false, code: 409, error: TARGET_GONE };
      const from = this.filesDir(rec);
      if (!(await exists(from))) return { ok: false, code: 409, error: SITE_GONE };
      const folder = nextFolder(old.folder);
      const to = join(this.siteDir(target), folder);
      await rm(to, { recursive: true, force: true });
      await rename(from, to);
      await this.afterStep("moved");
      const site: SiteRecord = {
        ...old, title: rec.title, agentId: rec.agentId, agentName: rec.agentName, state: "kept", keptAt: this.now(),
        files: rec.files, warnings: rec.warnings, folder, replacedBy: id,
      };
      delete site.replaces;
      // A new copy with warnings is not public by the share of the target: the share goes (a Replace
      // with no Sharing at this start comes here directly). The person shares again with the check of
      // each warning.
      if (rec.warnings.length > 0) delete site.share;
      await this.write(site);
      await this.afterStep("written");
      await rm(this.filesDir(old), { recursive: true, force: true });
      await this.afterStep("old-removed");
      await rm(this.siteDir(id), { recursive: true, force: true });
      await this.log(target, "replaced", { from: id, agentId: rec.agentId, device, files: rec.files.map((f) => ({ path: f.path, sha256: f.sha256 })) });
      return { ok: true, site };
    });
  }

  // What became of the copy of a site ticket: "kept" (the copy is a kept site), "replaced" (the kept
  // site `target` got its files: its replacedBy names it), else null.
  done(id: string, target?: string): Promise<"kept" | "replaced" | null> {
    return onChain(this.chain, async () => {
      if ((await this.get(id))?.state === "kept") return "kept";
      if (target === undefined) return null;
      const t = await this.get(target);
      return t?.state === "kept" && t.replacedBy === id ? "replaced" : null;
    });
  }

  // The person's Remove of a kept site: its folder goes. Null: no such kept site.
  remove(id: string, device: string): Promise<SiteRecord | null> {
    return onChain(this.chain, async () => {
      const rec = await this.get(id);
      if (!rec || rec.state !== "kept") return null;
      const gone = join(this.root, `${id}.removing`);
      await rm(gone, { recursive: true, force: true });
      await rename(this.siteDir(id), gone);
      await rm(gone, { recursive: true, force: true });
      await this.log(id, "removed", { device });
      return rec;
    });
  }

  // The share of a kept site (4d, sharing.ts): set, or cleared with null. Null: no such kept site.
  setShare(id: string, share: SiteShare | null): Promise<SiteRecord | null> {
    return onChain(this.chain, async () => {
      const rec = await this.get(id);
      if (!rec || rec.state !== "kept") return null;
      if (share && !LINK_KEY_RE.test(share.linkKey)) throw new Error("not a link key");
      const next: SiteRecord = { ...rec };
      if (share) next.share = { ...share };
      else delete next.share;
      await this.write(next);
      return next;
    });
  }

  // An offered copy goes (its ticket ended with no Keep or Replace). A kept site never goes here.
  drop(id: string, why: string): Promise<boolean> {
    return onChain(this.chain, async () => {
      if (!isSiteId(id)) return false;
      const rec = await this.get(id).catch(() => null);
      if (!rec || rec.state !== "offered") return false;
      await rm(this.siteDir(id), { recursive: true, force: true });
      await this.log(id, "dropped", { why });
      return true;
    });
  }

  // At start: an offered copy with no open ticket goes, as does a part copy (no site.json, or an
  // offered copy whose files a stopped Replace moved) and what a stopped Replace or Remove left (a
  // files folder that site.json does not name, a temp file of site.json). `open`: the site ids of
  // the open site tickets. Returns the number of copies that went.
  sweep(open: ReadonlySet<string>): Promise<number> {
    return onChain(this.chain, async () => {
      let n = 0;
      let names: string[];
      try {
        names = await readdir(this.root);
      } catch (err) {
        if (code(err) === "ENOENT") return 0;
        throw err;
      }
      for (const name of names) {
        if (/^s[0-9a-z]{8}\.removing$/.test(name)) {
          await rm(join(this.root, name), { recursive: true, force: true });
          continue;
        }
        if (!isSiteId(name) || this.drafts.has(name)) continue;
        const dir = this.siteDir(name);
        if (!(await lstat(dir)).isDirectory()) continue;
        let rec: SiteRecord | null;
        try {
          rec = await this.get(name);
        } catch (e) {
          console.warn(`[sites] ${name}: ${e instanceof Error ? e.message : String(e)}`);
          continue;
        }
        if (rec === null || (rec.state === "offered" && !(await exists(this.filesDir(rec))))) {
          await rm(dir, { recursive: true, force: true });
          await this.log(name, "dropped", { why: "part copy" });
          n += 1;
        } else if (rec.state === "offered" && !open.has(name)) {
          await rm(dir, { recursive: true, force: true });
          await this.log(name, "dropped", { why: "no open ticket" });
          n += 1;
        } else {
          const named = rec.folder ?? "files";
          for (const entry of await readdir(dir)) {
            if ((ANY_FOLDER_RE.test(entry) && entry !== named) || entry.startsWith("site.json.tmp-")) {
              await rm(join(dir, entry), { recursive: true, force: true });
            }
          }
          if (rec.state === "kept" && !(await exists(this.filesDir(rec)))) console.warn(`[sites] ${name}: the files folder is missing`);
        }
      }
      return n;
    });
  }
}

// The folder of the next Replace: "files" -> "files-1", "files-<n>" -> "files-<n+1>".
function nextFolder(cur: string | undefined): string {
  const m = /^files-([0-9]+)$/.exec(cur ?? "");
  return `files-${m ? Number(m[1]) + 1 : 1}`;
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch (err) {
    if (code(err) === "ENOENT") return false;
    throw err;
  }
}
