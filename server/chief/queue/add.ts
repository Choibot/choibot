// server/chief/queue/add.ts — the queue add service (spec §5.1-§5.3).
// All gh and git calls run here, outside any queue lock, through injected deps; only
// then does store.add take its lock.
import type { TicketDraft } from "../../jev/ticketcheck.js";
import type { AgentRecord, SessionStore } from "../../agents/store.js";
import { ALREADY_PAGE } from "../../pages/store.js";
import type { PrStatus } from "../../gh/status.js";
import { prSlug } from "../../gh/status.js";
import { repoNameOf } from "../../master/events.js";
import type { Caller } from "../auth.js";
import { readDoc, type DocPart } from "./doc.js";
import { copyTicketFile, FILE_COPY_MAX_MS, FILE_LOCK_WAIT_MS, FileCopyTooLong, FileLockTimeout, filesInUse, noRoomText, TICKET_FILES_MAX_BYTES, withFileLock } from "./files.js";
import { docRenderCheck, type DocRenderResult } from "./docRender.js";
import { acceptMedia, readAgentFile } from "./media.js";
import { checkRich, RICH_MAX_BYTES, RICH_MAX_TEXT } from "./rich.js";
import { maskSecrets } from "../../secrets/mask.js";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AddInputValue } from "./schema.js";
import type { NewItem, QueueStore } from "./store.js";
import { newItemId, type QueueItem } from "./types.js";
import { CLONE_NO_HELPER, agentClones, isClone, readAsAgent } from "../../agents/agentclone.js";
import type { AsAgent } from "./media.js";
import { copySite, siteTicketOf } from "../../sites/copy.js";
import type { SiteRecord, SiteStore } from "../../sites/store.js";
import { SLACK_CLOSE, TITLE_PREFIX } from "../../slack/lines.js";
import type { SlackTodo } from "../../slack/store.js";
import { looksLikeClose, SLACK_ONE_OPTION, SLACK_OWN_LAST, TITLE_MAX } from "./schema.js";

export type AddDeps = {
  store: QueueStore; agents: Pick<SessionStore, "load">; workspaceDir: string;
  // The dirs a preview's agent cwd may sit in (acceptMedia; built once in index.ts).
  agentRoots: string[];
  listRepos: (ws: string) => Promise<{ name: string; slug: string; path: string }[]>;
  prStatus: (repoPath: string, pr: number) => Promise<PrStatus>;
  // Resolves true on exit 0, false only when git says not-an-ancestor (exit 1),
  // rejects on any other git error (addItem then leaves aheadAtAdd absent).
  isAncestor: (repoPath: string, branch: string, base: string) => Promise<boolean>;
  areaOf?: (repo: string) => Promise<string>; // Phase 3 (AreaStore.areaOf); default async (r) => r
  // Leads with a role (areas.ts workerAreaOrNone): the area of a worker with no repo that a live
  // lead started, or null. Absent (the flag off): every item with no repo has the area of its repo.
  workerArea?: (rec: AgentRecord) => Promise<string | null>;
  // The render check of a document (docRender.ts); a test gives its own.
  docCheck?: (text: string) => Promise<DocRenderResult>;
  // A pin ticket (server/pages/pin.ts pinAskCheck): why the agent cannot ask to keep this widget as
  // a page (ALREADY_PAGE, pages/store.ts: it is one), or null. Absent: no pin ticket is made.
  pinCheck?: (agentId: string, widgetId: string) => Promise<string | null>;
  // Tests only: a smaller cap of all tickets' files, a shorter wait for the copy lock, a shorter
  // turn of one copy (files.ts).
  filesMaxBytes?: number; fileLockWaitMs?: number; fileCopyMaxMs?: number;
  // The copies of the sites (server/sites/store.ts). Absent: no site ticket is made.
  sites?: SiteStore;
  // Tests only: the time limit of a site's copy and its clock (server/sites/copy.ts).
  siteCopyMs?: number; siteNow?: () => number;
  // The Slack to-dos (server/slack/runner.ts): one ticket per to-do, reserved before the write and
  // bound to the item after it. Absent: no Slack ticket is made.
  slack?: {
    reserve(ref: string): Promise<{ ok: true; todo: SlackTodo } | { ok: false; code: 404 | 409; error: string }>;
    bind(ref: string, itemId: string): Promise<void>;
    release(ref: string): Promise<void>;
  };
  // The TypeSafe ticket check of an agent's add (jev/ticketcheck.ts): the refusal text, or null. It
  // never throws. Skipped for "asIs" and for a Slack ticket. Absent (the relay's pr item): no check.
  ticketCheck?: (t: TicketDraft) => Promise<string | null>;
};
export class QueueAddError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 503 | 507, message: string) { super(message); this.name = "QueueAddError"; }
}
export const PIN_TICKET_OFF = "pin tickets are not available on this console";
export const SITE_TICKET_OFF = "site tickets are not available on this console";
export const LIVE_EXAMPLE_OFF = "live examples are not available on this console";
export const SLACK_TICKET_OFF = "Slack tickets are not available on this console";
export const SLACK_MASTER_ONLY = "only the fleet master makes the ticket of a Slack to-do";
// A branch ticket names the branch of the filer's own record only (the merge binds to that record).
export const LOCAL_PR_OWN_BRANCH = "a local pr names your own branch only";
export type CreatedBy = QueueItem["createdBy"];

export function createdByOf(caller: Caller, rec: AgentRecord | null): CreatedBy {
  const agentId = caller.agentId ?? rec?.id;
  if (!agentId) throw new Error("createdByOf: caller has no agent id");
  if (rec?.kind === "issue") return { agentId, kind: "issue" };
  if (caller.level === "lead") return { agentId, kind: "lead" };
  if (caller.level === "master") return { agentId, kind: "fleet-master" };
  if (caller.level === "coordinator") return { agentId, kind: "coordinator" };
  return { agentId, kind: "worker" };
}

// The workspace repo a PR url belongs to (GitHub slugs are case-insensitive), or undefined.
export async function repoOfPrUrl(d: Pick<AddDeps, "listRepos" | "workspaceDir">, url: string): Promise<{ name: string; slug: string; path: string } | undefined> {
  const slug = prSlug(url)?.toLowerCase();
  return (await d.listRepos(d.workspaceDir)).find((r) => r.slug.toLowerCase() === slug);
}

async function urlPr(d: AddDeps, url: string): Promise<NonNullable<NewItem["pr"]>> {
  const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
  const pr: NonNullable<NewItem["pr"]> = { url, number };
  try {
    const repo = await repoOfPrUrl(d, url);
    if (!repo) return pr;
    const st = await d.prStatus(repo.path, number);
    return { url, number, checks: st.checks.rollup, mergeable: st.mergeable };
  } catch { return pr; } // a gh failure stores the item without checks
}

export async function addItem(d: AddDeps, agentId: string, input: AddInputValue, createdBy: CreatedBy): Promise<{ id: string; created: boolean; note?: string; site?: string }> {
  const rec = await d.agents.load(agentId);
  if (!rec) throw new QueueAddError(404, "unknown agent");
  // A site ticket: the store must be there, and a new version names a kept site. Checked before
  // any copy.
  let replacesTitle: string | undefined;
  if (input.site) {
    if (!d.sites) throw new QueueAddError(503, SITE_TICKET_OFF);
    if (input.site.replaces !== undefined) {
      const target = await d.sites.get(input.site.replaces).catch(() => null);
      if (target?.state !== "kept") throw new QueueAddError(400, `site.replaces: ${input.site.replaces} is not a kept site`);
      replacesTitle = target.title;
    }
  }
  // A live example: the same store, checked before any copy.
  if (input.live && !d.sites) throw new QueueAddError(503, LIVE_EXAMPLE_OFF);
  // A pin ticket names a widget of the agent's own that is not a page yet. Fail closed: with no
  // check, or a check that throws, no ticket is made.
  if (input.pin) {
    if (!d.pinCheck) throw new QueueAddError(503, PIN_TICKET_OFF);
    const why = await d.pinCheck(agentId, input.pin.widget);
    if (why !== null) throw new QueueAddError(why === ALREADY_PAGE ? 409 : 400, why);
  }
  // A live lead's worker with no repo: its item's area (the Queue's label) is the lead's area. Its
  // repo stays "workspace", so a rule scoped to a repo of the area's name never decides it
  // (eligibility.ts).
  const workerArea = d.workerArea && !rec.repo ? await d.workerArea(rec) : null;
  const repo = repoNameOf(rec);
  let pr: NewItem["pr"];
  if (input.pr && "url" in input.pr) pr = await urlPr(d, input.pr.url);
  else if (input.pr) {
    if (!rec.repo) throw new QueueAddError(400, "no repo for a local pr");
    if (input.pr.branch !== rec.branch) throw new QueueAddError(400, LOCAL_PR_OWN_BRANCH);
    const local: { repo: string; branch: string; aheadAtAdd?: boolean } = { repo, branch: input.pr.branch };
    try { local.aheadAtAdd = !(await d.isAncestor(rec.repo, input.pr.branch, rec.baseBranch)); } catch { /* unknown */ }
    pr = { local };
  }
  // A lead's own item (repo "") carries the lead's area; any other item maps its repo.
  const area = rec.area ?? workerArea ?? await (d.areaOf ?? (async (r: string) => r))(repo);
  // The rich part: read from the agent's folder (the boundary of an image, media.ts) and checked
  // before anything is written. A refusal names its reason: nothing is repaired (rich.ts).
  let page: string | undefined;
  if (input.html) {
    const f = await readAgentFile({ roots: d.agentRoots, cwd: rec.cwd ?? rec.worktree, path: input.html.file, maxBytes: RICH_MAX_BYTES, maxText: `${RICH_MAX_TEXT} (the limit of a ticket page)`, ...asAgentOpt(rec) });
    if (!f.ok) throw new QueueAddError(400, `html: ${f.error}`);
    try { page = new TextDecoder("utf-8", { fatal: true }).decode(f.data); } catch { throw new QueueAddError(400, "html: the file is not UTF-8 text"); }
    page = maskSecrets(page); // the mask of secrets (server/secrets/mask.ts) before the check: the stored copy has it
    const c = checkRich(page);
    if (!c.ok) throw new QueueAddError(400, `html: ${c.error}`);
  }
  // The document of a doc item: read and checked like a page (doc.ts), and kept as a copy of its
  // text in a file beside the item (written below), so a later change of the agent's file does not
  // change the ticket.
  let doc: DocPart | undefined;
  if (input.doc) {
    const r = await readDoc({ roots: d.agentRoots, cwd: rec.cwd ?? rec.worktree, path: input.doc.file, ...asAgentOpt(rec) });
    if (!r.ok) throw new QueueAddError(400, `doc: ${r.error}`);
    // Both forms of the document render within the limit, else no ticket (docRender.ts). The
    // mask of secrets comes first: the stored copy has it.
    doc = { ...r.doc, text: maskSecrets(r.doc.text) };
    const c = await (d.docCheck ?? docRenderCheck)(doc.text);
    if (!c.ok) throw new QueueAddError(c.status, `doc: ${c.error}`);
  }
  // The TypeSafe check (jev/ticketcheck.ts), on the masked page, before any file is written. A flag
  // refuses the add with its sentence; "asIs" adds it with no check. The store masks the title and the
  // body; jevBatch masks what it sends. A pr add for a PR with an open ticket is not checked: the dedup
  // below answers it with that ticket's id.
  if (d.ticketCheck && !input.asIs && !input.slack && !(pr && await d.store.openPrId(pr) !== null)) {
    const why = await d.ticketCheck({ kind: input.kind, title: input.title, body: input.body, by: createdBy, ...(page !== undefined ? { page } : {}) });
    if (why !== null) throw new QueueAddError(409, why);
  }
  // The images of a preview item, or of a pr item that carries screenshots
  // (overview decision 65), are copied before the item exists, into a folder
  // named by the item's id; the copy is undone if the add does not complete.
  let id: string | undefined;
  let images: string[] | undefined;
  if (input.preview) {
    id = newItemId();
    const r = await acceptMedia({
      roots: d.agentRoots, cwd: rec.cwd ?? rec.worktree, images: input.preview.images, destDir: join(d.store.mediaDir, id), ...asAgentOpt(rec),
    });
    if (!r.ok) throw new QueueAddError(400, r.error);
    images = r.names;
  }
  // Best effort, but a folder left behind is logged (no other path removes it).
  // maxRetries: a copy stopped at its turn limit can make its file in the folder while the folder
  // goes (an open that was under way); the copy then removes that file at once, and a retry ends.
  const dropFolder = async (mediaId: string): Promise<void> => {
    await rm(join(d.store.mediaDir, mediaId), { recursive: true, force: true, maxRetries: 3 }).catch((err: unknown) => {
      console.warn(`[chief] queue add: media cleanup failed for ${mediaId}: ${(err as NodeJS.ErrnoException | undefined)?.code ?? "error"}`);
    });
  };
  // The copy of the page, or of the document, in the item's own folder: the ticket does not change
  // when the agent's file does. A page or a document is written with the mask of secrets; a file for
  // the user to save is written as the agent gave it (its bytes have no mask). Every read of a page checks it again.
  const keep = async (path: (id: string) => string, text: string | Buffer): Promise<void> => {
    id ??= newItemId();
    const p = path(id);
    try {
      await mkdir(dirname(p), { recursive: true, mode: 0o700 });
      await writeFile(p, text, { mode: 0o600, flag: "wx" });
    } catch (e) {
      await dropFolder(id);
      throw e;
    }
  };
  if (page !== undefined) await keep((i) => d.store.pagePath(i), page);
  if (doc) await keep((i) => d.store.docPath(i), doc.text);
  // The answer of a pr add that made no ticket (the store's dedup: an open pr item for the same PR
  // exists): it names the parts that were not taken.
  const notTaken = (r: { id: string; created: boolean }): { id: string; created: boolean; note?: string } => {
    const parts = [input.files && "files", images?.length && "screenshots", page !== undefined && "page", doc && "document", input.live && "live example"].filter((s): s is string => typeof s === "string");
    if (r.created || parts.length === 0) return r;
    const what = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
    const one = parts.length === 1 && !parts[0].endsWith("s"); // "page", "document" or "live example"
    return { ...r, note: `An open ticket for this PR exists (${r.id}): this add made no ticket, and its ${what} ${one ? "was" : "were"} not taken. To give ${one ? "it" : "them"}, withdraw ${r.id} (queue withdraw ${r.id}), then add the pr item again.` };
  };
  // The files for the user to save (files.ts): each is copied in chunks, one copy at a time for the
  // whole console, and only while the files of all tickets stay within the cap. A refused file: no
  // ticket, and no copy stays. A pr add for a PR with an open ticket copies none, and no live
  // example (the dedup below would drop them).
  if ((input.files || input.live) && pr) {
    const open = await d.store.openPrId(pr);
    if (open !== null) {
      if (id !== undefined) await dropFolder(id);
      return notTaken({ id: open, created: false });
    }
  }
  let files: { name: string; bytes: number }[] | undefined;
  if (input.files) {
    files = [];
    for (const [n, f] of input.files.entries()) {
      id ??= newItemId();
      const dest = d.store.filePath(id, n);
      let full = false;
      let r: Awaited<ReturnType<typeof copyTicketFile>>;
      try {
        await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
        r = await withFileLock(async (signal) => {
          const used = await filesInUse(d.store.mediaDir);
          return copyTicketFile({
            roots: d.agentRoots, cwd: rec.cwd ?? rec.worktree, path: f.file, dest, ...asAgentOpt(rec), signal,
            room: async (size) => {
              if (used + size <= (d.filesMaxBytes ?? TICKET_FILES_MAX_BYTES)) return null;
              full = true;
              return noRoomText(used, size);
            },
          });
        }, d.fileLockWaitMs, d.fileCopyMaxMs);
      } catch (e) {
        // Also at the turn limit: the copy stops at its next step and writes only into this folder.
        await dropFolder(id);
        if (e instanceof FileLockTimeout) throw new QueueAddError(503, `files.${n}: another ticket's files are being copied, and this add waited ${(d.fileLockWaitMs ?? FILE_LOCK_WAIT_MS) / 1000} s. Nothing was kept: run the same add again in a minute.`);
        if (e instanceof FileCopyTooLong) throw new QueueAddError(503, `files.${n}: the copy of this file did not end in ${(d.fileCopyMaxMs ?? FILE_COPY_MAX_MS) / 1000} s, so it was stopped. Nothing was kept: run the same add again; if it fails again, name the file's path in the body.`);
        throw e;
      }
      if (!r.ok) {
        await dropFolder(id);
        throw new QueueAddError(full || r.diskFull ? 507 : 400, `files.${n}: ${r.error}`);
      }
      files.push({ name: r.name, bytes: r.bytes });
    }
  }
  // The site (server/sites/copy.ts), or the live example of another kind: checked and copied into
  // a new offered copy, inside this request. A refusal leaves no part copy; a copy with no ticket is
  // deleted below.
  const copyFolder = async (name: "site" | "live", part: { dir: string; files: string[]; replaces?: string }, store: SiteStore): Promise<SiteRecord> => {
    const r = await copySite({
      store, roots: d.agentRoots, cwd: rec.cwd ?? rec.worktree, dir: part.dir, files: part.files, ...asAgentOpt(rec),
      meta: { title: input.title, agentId, agentName: rec.label, ...(part.replaces !== undefined ? { replaces: part.replaces } : {}) },
      ...(d.siteCopyMs !== undefined ? { maxMs: d.siteCopyMs } : {}), ...(d.siteNow ? { now: d.siteNow } : {}),
    });
    if (!r.ok) throw new QueueAddError(400, `${name}: ${r.error}`);
    return r.site;
  };
  let site: SiteRecord | undefined;
  if (input.site && d.sites) site = await copyFolder("site", input.site, d.sites);
  // A live example comes after the media of this add: a refusal also drops the item's folder.
  let live: SiteRecord | undefined;
  if (input.live && d.sites) {
    try {
      live = await copyFolder("live", input.live, d.sites);
    } catch (e) {
      if (id !== undefined) await dropFolder(id);
      throw e;
    }
  }
  const dropSite = async (): Promise<void> => {
    for (const c of [site, live]) {
      if (c) await d.sites!.drop(c.id, "no ticket").catch((err: unknown) => {
        console.warn(`[chief] queue add: site copy ${c.id} not removed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  };
  // A Slack to-do's ticket: the fleet master's own, one per to-do (reserved here, as the last check).
  // The console, not the agent, puts in the to-do's text and the last option.
  let slack: { todo: SlackTodo; options: NonNullable<AddInputValue["options"]>; title: string } | undefined;
  if (input.slack) {
    if (!d.slack) throw new QueueAddError(503, SLACK_TICKET_OFF);
    if (createdBy.kind !== "fleet-master" || createdBy.agentId !== agentId) throw new QueueAddError(400, SLACK_MASTER_ONLY);
    // ONE option of the agent (A, the yes), then the console's own (B: the runner reads only the last
    // option as "keep"). An agent's option like it is refused before the reserve.
    const own = input.options ?? [];
    if (own.length !== 1 || own[0]!.key !== "A") throw new QueueAddError(400, `options: ${SLACK_ONE_OPTION}`);
    if (own.some((o) => looksLikeClose(o.label))) throw new QueueAddError(400, `options: ${SLACK_OWN_LAST}`);
    const r = await d.slack.reserve(input.slack.todo);
    if (!r.ok) throw new QueueAddError(r.code, r.error);
    slack = {
      todo: r.todo,
      options: [own[0]!, { key: "B", label: SLACK_CLOSE.label, detail: SLACK_CLOSE.detail }],
      title: slackTitle(input.title),
    };
  }
  const item: NewItem = {
    kind: input.kind, agentId, createdBy, repo, area, title: slack ? slack.title : input.title, body: input.body,
    blocking: input.blocking ?? (input.kind === "question" || input.kind === "choice"),
    ...(pr ? { pr } : {}),
    ...(slack ? { choice: { options: slack.options } } : input.options ? { choice: { options: input.options } } : {}),
    ...(slack ? { slack: { ref: slack.todo.ref, text: slack.todo.title, ...(slack.todo.permalink ? { permalink: slack.todo.permalink } : {}), ...(slack.todo.due !== undefined ? { due: slack.todo.due } : {}), ...(input.slack?.lead !== undefined ? { lead: input.slack.lead } : {}) } } : {}),
    ...(input.pin ? { pin: { widget: input.pin.widget } } : {}),
    ...(input.secret ? { secret: { name: input.secret.name, ...(input.secret.note !== undefined ? { note: input.secret.note } : {}) } } : {}),
    ...(input.preview ? { preview: images ? { ...input.preview, images } : input.preview } : {}),
    ...(doc ? { doc: { name: doc.name, bytes: Buffer.byteLength(doc.text, "utf8") } } : {}),
    ...(files ? { files } : {}),
    ...(page !== undefined ? { html: { bytes: Buffer.byteLength(page, "utf8"), ...(input.html?.height !== undefined ? { height: input.html.height } : {}) } } : {}),
    ...(site ? { site: siteTicketOf(site, replacesTitle) } : {}),
    ...(live ? { live: { id: live.id, files: live.files.length } } : {}),
  };
  if (site) {
    try {
      const r = await d.store.add(item);
      if (!r.created) { await dropSite(); return r; } // the store's dedup is for pr items only
      return { ...r, site: site.id };
    } catch (e) {
      await dropSite();
      throw e;
    }
  }
  if (slack) {
    const ref = slack.todo.ref;
    let r: { id: string; created: boolean };
    try { r = await d.store.add(item); } catch (e) {
      await d.slack!.release(ref).catch(() => { /* the boot of the runner frees it */ });
      throw e;
    }
    // A failed bind leaves the reserve: the runner's boot binds it to this item (slack.ref).
    await d.slack!.bind(ref, r.id).catch((err: unknown) => console.warn(`[chief] queue add: Slack to-do ${ref} not bound: ${err instanceof Error ? err.name : "error"}`));
    return r;
  }
  if (id === undefined && !live) return d.store.add(item);
  // The item's folder and the copy of its live example, when the add made no item.
  const dropParts = async (): Promise<void> => {
    await dropSite();
    if (id !== undefined) await dropFolder(id);
  };
  try {
    const r = await d.store.add(item, id !== undefined ? { id } : {});
    // An open pr item for the same PR exists (the store's dedup): this add made no item, so its
    // folder and its copy have no owner.
    if (!r.created) await dropParts();
    return notTaken(r);
  } catch (e) {
    await dropParts();
    throw e;
  }
}

// Strong protection with its helper: the console opens no path in an agent's folder (a clone, or a
// persistent agent's home); each file is read AS the agent (agentclone.ts). An agent with its own
// clone and no helper: refused, never a read by the console.
function asAgentOpt(rec: { clone?: boolean }): { asAgent?: AsAgent } {
  const x = agentClones();
  if (x) return { asAgent: (abs, max) => readAsAgent(x, abs, max) };
  if (isClone(rec)) throw new QueueAddError(400, CLONE_NO_HELPER);
  return {};
}

// "From Slack: <short task>": the agent's title with the prefix once, cut to the title limit.
export function slackTitle(title: string): string {
  const own = title.startsWith(TITLE_PREFIX) ? title.slice(TITLE_PREFIX.length) : title;
  const t = `${TITLE_PREFIX}${own.trim()}`;
  return t.length <= TITLE_MAX ? t : `${t.slice(0, TITLE_MAX - 1).trimEnd()}…`;
}
