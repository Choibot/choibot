// server/sites/copy.ts — the copy of a site that an agent offers (`queue add` of kind site, spec
// item 4b), inside the request.
//
// The agent's CLI walks its folder and sends the file list (bin/lib/queue.ts). The console is the
// authority: it checks each name first (check.ts), then reads each file through the boundary of a
// doc ticket's file (server/chief/queue/media.ts readAgentFile: a regular file with no link of its
// own and no other hard link, inside the agent's real folder, at most 5 MB; with strong protection
// read as the agent, through the root helper). With no strong protection the real path of each file
// must also be inside the real path of the site's folder. Each file is hashed and written from the
// same bytes into a new offered copy (store.ts); then the scan gives the warnings.
//
// The whole copy has a time limit (SITE_COPY_MAX_MS). Over it, or on any refusal, the part copy
// is deleted and no ticket is made.
import { resolve } from "node:path";
import { agentRoot, readAgentFile, type AsAgent } from "../chief/queue/media.js";
import type { SiteTicket, SiteWarning } from "../chief/queue/types.js";
import { checkSiteNames, fileTooLarge, quoteName, scanSiteFile, siteSummary, siteTooLarge, SITE_MAX_BYTES, SITE_MAX_FILE_BYTES } from "./check.js";
import type { SiteDraft, SiteRecord, SiteStore } from "./store.js";

export const SITE_COPY_MAX_MS = 60_000;
export const SITE_TOO_SLOW = "The site is too large to copy.";
// At most this many warnings of each kind ride on the ticket; site.json keeps all of them.
export const TICKET_WARNINGS_PER_KIND = 5;

export type SiteCopyResult = { ok: true; site: SiteRecord } | { ok: false; error: string };

class Stop extends Error {}
// The boundary of each read is the site's folder: the refusal says so.
const siteWords = (e: string): string =>
  e.replace(/outside the agent folder$/, "outside the site folder").replace(/left the agent folder while opening$/, "left the site folder while opening");
const stop = (why: string): Stop => new Stop(why);

// The read of one file, or the end of the time that is left.
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(stop(SITE_TOO_SLOW)), Math.max(0, ms)); });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function copySite(o: {
  store: SiteStore;
  // The folders an agent's folder may sit in (server/chief/boot.ts agentRoots), the agent's folder,
  // and the site's folder as the agent gave it (relative to the agent's folder).
  roots: string[]; cwd: string; dir: string; files: readonly string[];
  asAgent?: AsAgent;
  meta: { title: string; agentId: string; agentName: string; replaces?: string };
  maxMs?: number; now?: () => number;
}): Promise<SiteCopyResult> {
  const named = checkSiteNames(o.files);
  if (named !== null) return { ok: false, error: named };
  const now = o.now ?? Date.now;
  const deadline = now() + (o.maxMs ?? SITE_COPY_MAX_MS);

  const base = resolve(o.cwd);
  const siteDir = resolve(base, o.dir);
  // The site's folder is the agent's folder or in it, by its text (as a doc ticket's path).
  if (siteDir !== base && !siteDir.startsWith(`${base}/`)) return { ok: false, error: `${quoteName(o.dir)}: outside the agent folder` };
  // No strong protection: the boundary of each read is the real path of the site's folder, which
  // must be inside the agent's real folder (itself in one of the agent roots).
  let roots: string[] = [];
  if (!o.asAgent) {
    const r = await agentRoot(o.cwd, o.roots);
    if ("error" in r) return { ok: false, error: r.error };
    roots = [r.root];
    const s = await agentRoot(siteDir, roots);
    if ("error" in s) return { ok: false, error: `${quoteName(o.dir)}: ${s.error === "agent folder not found" ? "not found" : "outside the agent folder"}` };
  }

  let draft: SiteDraft | undefined;
  try {
    draft = await o.store.begin();
    let total = 0;
    const warnings: SiteWarning[] = [];
    for (const path of o.files) {
      const left = deadline - now();
      if (left <= 0) throw stop(SITE_TOO_SLOW);
      const f = await within(readAgentFile({
        roots, cwd: siteDir, path, maxBytes: SITE_MAX_FILE_BYTES, maxText: "5 MB", ...(o.asAgent ? { asAgent: o.asAgent } : {}),
      }), left);
      if (!f.ok) throw stop(/larger than/.test(f.error) ? fileTooLarge(path) : siteWords(f.error));
      total += f.data.byteLength;
      if (total > SITE_MAX_BYTES) throw stop(siteTooLarge());
      await draft.add(path, f.data);
      for (const kind of scanSiteFile(path, f.data)) warnings.push({ file: path, kind });
    }
    if (deadline - now() <= 0) throw stop(SITE_TOO_SLOW);
    return { ok: true, site: await draft.finish({ ...o.meta, warnings }) };
  } catch (e) {
    await draft?.discard().catch((err: unknown) => {
      console.warn(`[sites] part copy ${draft?.id} not removed: ${(err as NodeJS.ErrnoException | undefined)?.code ?? "error"}`);
    });
    if (e instanceof Stop) return { ok: false, error: e.message };
    throw e;
  }
}

// The facts of a site that its ticket carries (the card, Telegram, the digest).
export function siteTicketOf(rec: Pick<SiteRecord, "id" | "files" | "warnings" | "replaces">, replacesTitle?: string): SiteTicket {
  const per = new Map<string, number>();
  const warnings = rec.warnings.filter((w) => {
    const n = per.get(w.kind) ?? 0;
    per.set(w.kind, n + 1);
    return n < TICKET_WARNINGS_PER_KIND;
  });
  return {
    id: rec.id,
    ...(rec.replaces !== undefined ? { replaces: rec.replaces } : {}),
    ...(replacesTitle !== undefined ? { replacesTitle } : {}),
    ...siteSummary(rec.files),
    warnings,
    checks: rec.warnings.filter((w) => w.kind !== "top-links").length,
    topLinks: rec.warnings.filter((w) => w.kind === "top-links").length,
  };
}
