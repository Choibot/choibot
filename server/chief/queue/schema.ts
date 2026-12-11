// server/chief/queue/schema.ts — input validation for queue add, answers and
// recommendations (spec §5.1, §5.2, Appendix A). zod on the server; no I/O.
import { z } from "zod";
import { validBranchName } from "../../agents/worktree.js";
import { PR_URL_RE } from "../../master/events.js";
import { oneLine } from "../../text.js";
import { isWidgetId } from "../../widgets/paths.js";
import { isSiteId } from "../../sites/id.js";
import { nameProblem, noteProblem, SECRET_ERR } from "../../secrets/rules.js";
import type { QueueKind } from "../kinds.js";
import { FILES_MAX } from "./files.js";
import { isNotice } from "./notice.js";
import { RICH_BODY_MAX, RICH_HEIGHT_MAX, RICH_HEIGHT_MIN } from "./rich.js";
import type { QueueItem } from "./types.js";

export const TITLE_MAX = 80;
export const BODY_MAX = 1500;
// The one count of a body, for both of its limits (BODY_MAX, and RICH_BODY_MAX with a page): the
// UTF-16 length, as zod's .max counted before. A body that passes one limit is never refused by
// the other for another count.
export const bodyLength = (s: string): number => s.length;
const LABEL_MAX = 40, DETAIL_MAX = 200, WHY_MAX = 300, URL_MAX = 256, BRANCH_MAX = 200, IMAGE_MAX = 512;
const KEYS = ["A", "B", "C", "D", "E", "F"];
const RULE_ID = /^r_[0-9a-z]{5}$/;
// The kinds an agent may add. Never `deploy`: only the console itself makes that item (spec §5.7).
const KINDS = ["pr", "choice", "preview", "question", "doc", "site"] as const satisfies readonly QueueKind[];
// The most names one site list may carry: a bound of the body only. The site check
// (server/sites/check.ts) refuses more than its own file limit with a line that says why.
export const SITE_LIST_MAX = 1000;

type Res<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const zfail = (e: z.ZodError): { ok: false; error: string } => {
  const i = e.issues[0]!;
  const path = i.path.join(".");
  return fail(path ? `${path}: ${i.message}` : i.message);
};

export function isHttpUrl(u: string): boolean {
  try {
    const p = new URL(u).protocol;
    return p === "http:" || p === "https:";
  } catch { return false; }
}

export type AddInputValue = {
  kind: QueueKind; title: string; body: string; blocking?: boolean;
  options?: { key: string; label: string; detail?: string }[];
  pr?: { url: string } | { branch: string };
  preview?: { images: string[]; url?: string };
  html?: { file: string; height?: number };
  doc?: { file: string };
  files?: { file: string }[];
  pin?: { widget: string };
  secret?: { name: string; note?: string };
  site?: { dir: string; files: string[]; replaces?: string };
  live?: { dir: string; files: string[] };
  slack?: { todo: string; lead?: string };
  // Add it with no TypeSafe ticket check (jev/ticketcheck.ts): the way out of a flag the agent finds wrong.
  asIs?: boolean;
};

const option = z.object({
  key: z.string(),
  label: z.string().trim().min(1).max(LABEL_MAX),
  detail: z.string().max(DETAIL_MAX).optional(),
});
const prBody = z.object({
  url: z.string().max(URL_MAX).regex(PR_URL_RE, "must be a GitHub pull request URL").optional(),
  branch: z.string().max(BRANCH_MAX).optional(),
}).superRefine((p, ctx) => {
  if (p.url !== undefined && p.branch !== undefined) ctx.addIssue({ code: "custom", message: "give a url or a branch, not both" });
  else if (p.url === undefined && p.branch === undefined) ctx.addIssue({ code: "custom", message: "needs a url or a branch" });
  else if (p.branch !== undefined && validBranchName(p.branch) === null) ctx.addIssue({ code: "custom", path: ["branch"], message: "is not a valid branch name" });
});
const previewBody = z.object({
  images: z.array(z.string().min(1).max(IMAGE_MAX)).min(1).max(10),
  url: z.string().max(URL_MAX).refine(isHttpUrl, "must be an http or https URL").optional(),
});
// The rich part of any kind of item: one HTML file of the agent's folder (rich.ts checks it).
const htmlBody = z.object({
  file: z.string().min(1).max(IMAGE_MAX),
  height: z.number().int().min(RICH_HEIGHT_MIN).max(RICH_HEIGHT_MAX).optional(),
}).strict();
// The document of a doc item: one Markdown file of the agent's folder (doc.ts reads it).
const docBody = z.object({ file: z.string().min(1).max(IMAGE_MAX) }).strict();
// The files of any kind of item, for the user to save: paths in the agent's folder (files.ts reads
// each one; add.ts copies it).
const filesBody = z.array(z.object({
  file: z.string().min(1).max(IMAGE_MAX).refine((p) => !p.includes("\0"), "is not a path"),
}).strict()).min(1).max(FILES_MAX);
// A pin ticket: one widget of the agent's own (add.ts checks that it is there and not a page yet).
const pinBody = z.object({ widget: z.unknown().refine(isWidgetId, "pin.widget must be a widget id") }).strict();
// A secret ticket: the name that the agent asks a value for, and a note, with the rules of the
// secrets store (server/secrets/rules.ts). Strict: a part with any other key (a value) is refused.
const secretBody = z.object({
  name: z.unknown().superRefine((n, ctx) => {
    const p = nameProblem(n);
    if (p) ctx.addIssue({ code: "custom", message: SECRET_ERR[p] });
  }),
  note: z.unknown().superRefine((n, ctx) => {
    if (noteProblem(n)) ctx.addIssue({ code: "custom", message: SECRET_ERR.note });
  }).optional(),
}).strict();
// A site ticket: the folder of the site (relative to the agent's folder, as other ticket paths) and
// the relative paths of its files, as `queue add` lists them. The server checks each name and reads
// each file through the agent's boundary (add.ts): the list names files, it grants nothing.
const notPath = (p: string) => !p.includes("\0");
const siteBody = z.object({
  dir: z.string().min(1).max(IMAGE_MAX).refine(notPath, "is not a path"),
  files: z.array(z.string().min(1).max(IMAGE_MAX).refine(notPath, "is not a path")).min(1).max(SITE_LIST_MAX),
  replaces: z.string().refine(isSiteId, "must be a site id").optional(),
}).strict();
// A live example on an item of another kind: a folder like a site's, copied the same way (add.ts),
// with no kept site to replace.
const liveBody = siteBody.omit({ replaces: true });
// A ticket of the fleet master for one Slack to-do (server/slack): the to-do's ref from its
// "[slack <ref>]" line. The console puts in the quote and the last option (add.ts).
export const SLACK_REF_RE = /^sk_[a-z2-9]{6}$/;
// An agent's option of a Slack ticket that looks like the console's last option ("Close", before
// "Not a task for ChoiBot"): its letters alone, so case, spaces, marks and look-alike forms do not
// hide it. An option A "Close" would mark the to-do done in Slack: two "Close" with two effects.
export const SLACK_OWN_LAST = 'leave out "Close": the console adds it';
export const SLACK_ONE_OPTION = 'a Slack ticket takes exactly one option (A, the yes): the console adds "Close"';
export const looksLikeClose = (label: string): boolean => {
  const letters = label.normalize("NFKC").toLowerCase().replace(/[^a-z]/g, "");
  return letters === "close" || letters.includes("notatask");
};
// `lead`: the area of the lead of option A (the Queue shows its avatar there).
const slackBody = z.object({
  todo: z.string().regex(SLACK_REF_RE, "must be the ref of a Slack to-do (sk_…)"),
  lead: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "must be the area of a lead").optional(),
}).strict();
const addBody = z.object({
  kind: z.enum(KINDS),
  // One line: control characters and whitespace runs collapse before the length check.
  title: z.string().transform(oneLine).pipe(z.string().min(1).max(TITLE_MAX)),
  body: z.string().refine((s) => bodyLength(s) <= BODY_MAX, `must be at most ${BODY_MAX} characters`),
  blocking: z.boolean().optional(),
  options: z.array(option).min(1).max(6).optional(),
  pr: prBody.optional(),
  preview: previewBody.optional(),
  html: htmlBody.optional(),
  doc: docBody.optional(),
  files: filesBody.optional(),
  pin: pinBody.optional(),
  secret: secretBody.optional(),
  site: siteBody.optional(),
  live: liveBody.optional(),
  slack: slackBody.optional(),
  asIs: z.boolean().optional(),
}).superRefine((b, ctx) => {
  // One main form per ticket. With a page, the page carries the content and the body is its short
  // summary: Telegram, the master and a search read only the body, so it is required, and a long
  // body would repeat the page. Checked at add time only: an item in the queue does not change.
  if (b.html !== undefined) {
    const n = bodyLength(b.body);
    if (b.body.trim() === "") ctx.addIssue({ code: "custom", path: ["body"], message: "is required with html: write a short summary (what it is, the one or two facts that decide, what to answer)" });
    else if (n > RICH_BODY_MAX) {
      ctx.addIssue({
        code: "custom", path: ["body"],
        message: `with a page, the body is a short summary of at most ${RICH_BODY_MAX} characters (this one has ${n}). `
          + "Write what it is, the one or two facts that decide and what to answer; keep the rest in the page only. "
          + `Or remove the page and keep the body (at most ${BODY_MAX}).`,
      });
    }
  }
  // A doc item: the document carries the content, so the same rule with "document" for "page". A
  // document cannot be removed from its item, so the message has no way out of it.
  if (b.kind === "doc") {
    const n = bodyLength(b.body);
    if (b.body.trim() === "") ctx.addIssue({ code: "custom", path: ["body"], message: "is required with a document: write a short summary (what it is, the one or two facts that decide, what to answer)" });
    else if (n > RICH_BODY_MAX) {
      ctx.addIssue({
        code: "custom", path: ["body"],
        message: `with a document, the body is a short summary of at most ${RICH_BODY_MAX} characters (this one has ${n}). `
          + "Write what it is, the one or two facts that decide and what to answer; keep the rest in the document only.",
      });
    }
    if (b.html !== undefined) ctx.addIssue({ code: "custom", path: ["html"], message: "is not for doc items" });
  }
  const need = (name: "options" | "pr" | "preview" | "doc" | "site", kind: QueueKind): void => {
    if (b.kind === kind && b[name] === undefined) ctx.addIssue({ code: "custom", path: [name], message: `is required for ${kind} items` });
    // A pr item may carry screenshots (overview decision 65): one ticket for a PR and its look.
    if (name === "preview" && b.kind === "pr") return;
    if (b.kind !== kind && b[name] !== undefined) {
      ctx.addIssue({ code: "custom", path: [name], message: name === "preview" ? "is only for preview and pr items" : `is only for ${kind} items` });
    }
  };
  need("options", "choice"); need("pr", "pr"); need("preview", "preview"); need("doc", "doc"); need("site", "site");
  // A site ticket: the copy of the folder is what the person looks at.
  if (b.kind === "site") {
    if (b.html !== undefined) ctx.addIssue({ code: "custom", path: ["html"], message: "is not for site tickets" });
    if (b.files !== undefined) ctx.addIssue({ code: "custom", path: ["files"], message: "is not for site tickets" });
    if (b.live !== undefined) ctx.addIssue({ code: "custom", path: ["live"], message: "is not for site tickets" });
  }
  // A pin ticket shows the live widget itself: no page of its own.
  if (b.pin !== undefined) {
    if (b.kind !== "question") ctx.addIssue({ code: "custom", path: ["pin"], message: "pin is only for question items" });
    if (b.html !== undefined) ctx.addIssue({ code: "custom", path: ["html"], message: "is not for pin tickets" });
    if (b.files !== undefined) ctx.addIssue({ code: "custom", path: ["files"], message: "is not for pin tickets" });
    if (b.live !== undefined) ctx.addIssue({ code: "custom", path: ["live"], message: "is not for pin tickets" });
  }
  // A secret ticket: the person types the value in the ticket itself, so it has no page of its own.
  if (b.secret !== undefined) {
    if (b.kind !== "question") ctx.addIssue({ code: "custom", path: ["secret"], message: "secret is only for question items" });
    for (const k of ["html", "files", "live", "pin"] as const) {
      if (b[k] !== undefined) ctx.addIssue({ code: "custom", path: [k], message: "is not for secret tickets" });
    }
  }
  // A Slack ticket is a choice with ONE option of the agent (A, the yes); the console adds the last
  // one (B, "Close"). Each answer but B marks the to-do done in Slack (runner.ts),
  // so a second option of the agent ("Skip") would mark it done too.
  if (b.slack !== undefined) {
    if (b.kind !== "choice") ctx.addIssue({ code: "custom", path: ["slack"], message: "slack is only for choice items" });
    if (b.kind === "choice" && b.options?.length !== 1) ctx.addIssue({ code: "custom", path: ["options"], message: SLACK_ONE_OPTION });
    if (b.options?.some((o) => looksLikeClose(o.label))) ctx.addIssue({ code: "custom", path: ["options"], message: SLACK_OWN_LAST });
    for (const k of ["html", "files", "pin", "secret", "site", "live", "preview", "doc", "pr"] as const) {
      if (b[k] !== undefined) ctx.addIssue({ code: "custom", path: [k], message: "is not for Slack tickets" });
    }
  } else if (b.options && b.options.length < 2) {
    ctx.addIssue({ code: "custom", path: ["options"], message: "Array must contain at least 2 element(s)" });
  }
  b.options?.forEach((o, i) => {
    if (o.key !== KEYS[i]) ctx.addIssue({ code: "custom", path: ["options", i, "key"], message: `must be ${KEYS[i]} (keys run A.. in order)` });
  });
});

export function parseAddInput(body: unknown, o: { previewEnabled: boolean }): Res<AddInputValue> {
  if (!isObj(body)) return fail("body must be an object");
  if (body.kind === "preview" && !o.previewEnabled) return fail("preview items arrive in Phase 2b");
  if (body.preview !== undefined && !o.previewEnabled) return fail("screenshots arrive in Phase 2b");
  const r = addBody.safeParse(body);
  if (!r.success) return zfail(r.error);
  const d = r.data;
  const v: AddInputValue = { kind: d.kind, title: d.title, body: d.body };
  if (d.blocking !== undefined) v.blocking = d.blocking;
  if (d.options) v.options = d.options.map((x) => (x.detail === undefined ? { key: x.key, label: x.label } : { key: x.key, label: x.label, detail: x.detail }));
  if (d.pr) v.pr = d.pr.url !== undefined ? { url: d.pr.url } : { branch: validBranchName(d.pr.branch!)! };
  if (d.preview) v.preview = d.preview.url === undefined ? { images: d.preview.images } : { images: d.preview.images, url: d.preview.url };
  if (d.html) v.html = d.html.height === undefined ? { file: d.html.file } : { file: d.html.file, height: d.html.height };
  if (d.doc) v.doc = { file: d.doc.file };
  if (d.files) v.files = d.files.map((f) => ({ file: f.file }));
  if (d.pin) v.pin = { widget: d.pin.widget as string };
  if (d.secret) v.secret = { name: d.secret.name as string, ...(typeof d.secret.note === "string" && d.secret.note !== "" ? { note: d.secret.note } : {}) };
  if (d.site) v.site = { dir: d.site.dir, files: d.site.files, ...(d.site.replaces !== undefined ? { replaces: d.site.replaces } : {}) };
  if (d.live) v.live = { dir: d.live.dir, files: d.live.files };
  if (d.slack) v.slack = { todo: d.slack.todo, ...(d.slack.lead !== undefined ? { lead: d.slack.lead } : {}) };
  if (d.asIs === true) v.asIs = true;
  return { ok: true, value: v };
}

// The answer of a secret ticket other than No: only its own route takes the value.
export const SECRET_SAVE_ROUTE = "value must be no: Save secret has its own route";

const answerBody = z.object({ value: z.string(), text: z.string().max(BODY_MAX).optional(), images: z.unknown().optional() });

type UserAnswer = { ok: true; value: string; text?: string; images?: string[] } | { ok: false; error: string };

// The files of an answer (answerImages.ts; the field keeps its first name, `images`), as the client
// names them: each the name of a draft that the server made (the pattern), at most four, each once.
// No file is read here.
export const ANSWER_IMAGES_MAX = 4;
export const DRAFT_RE = /^d-[0-9a-f]{16}\.(png|jpg|gif|webp|pdf|mp4|mov|webm)$/;
export function checkNames(names: unknown): { ok: true; names: string[] } | { ok: false; error: string } {
  if (names === undefined) return { ok: true, names: [] };
  if (!Array.isArray(names)) return fail("images must be a list");
  if (names.length > ANSWER_IMAGES_MAX) return fail(`at most ${ANSWER_IMAGES_MAX} files in one answer`);
  if (!names.every((n): n is string => typeof n === "string" && DRAFT_RE.test(n))) return fail("images must be the names of uploaded files");
  if (new Set(names).size !== names.length) return fail("a file is named twice");
  return { ok: true, names };
}

// `images` (answerImages.ts): the draft names of a reply, of "other" on a choice, or of a change
// request; then text is not needed. Never with an option key or an approve.
export function validateUserAnswer(item: QueueItem, body: unknown): UserAnswer {
  if (!isObj(body)) return fail("body must be an object");
  if ("auto" in body) return fail('"auto" is a master-only verb');
  const r = answerBody.safeParse(body);
  if (!r.success) return zfail(r.error);
  const value = r.data.value;
  const text = r.data.text?.trim() ? r.data.text : undefined;
  const named = checkNames(r.data.images);
  if (!named.ok) return fail(named.error);
  const images = named.names;
  const done = (needText: boolean, takesImages = false): UserAnswer => {
    if (images.length > 0 && !takesImages) return fail("files go only with a reply or a change request");
    if (needText && !text && images.length === 0) return fail(`${value} needs text`);
    return { ok: true, value, ...(text ? { text } : {}), ...(images.length > 0 ? { images } : {}) };
  };
  switch (item.kind) {
    case "pr": case "preview": case "doc":
      if (value === "approve") return done(false);
      if (value === "changes") return done(true, true);
      return fail("value must be approve or changes");
    case "choice":
      if (value === "reply") return done(true, true);
      if (item.choice?.options.some((x) => x.key === value)) return done(false);
      return fail("value must be an option key or reply");
    case "question":
      // A pin ticket: only Pin or No, with no text and no image.
      if (item.pin) return value === "pin" || value === "no" ? done(false) : fail("value must be pin or no");
      // A secret ticket: only No here, with no text and no file. Save secret is its own route
      // (server/secrets/api.ts), the one way that a value reaches the secrets store.
      if (item.secret) {
        if (text) return fail("a secret answer takes no text");
        return value === "no" ? done(false) : fail(SECRET_SAVE_ROUTE);
      }
      // A notice (notice.ts): Done, or a text. Nobody gets the answer, so it takes no image.
      if (isNotice(item)) {
        if (value !== "approve" && value !== "reply") return fail("value must be approve or reply");
        if (images.length > 0) return fail("a notice takes no files");
        if (value === "approve" && text) return fail("approve takes no text: send a text as reply");
        return done(value === "reply");
      }
      if (value === "reply") return done(true, true);
      return fail("value must be reply");
    // A site ticket: only the person's keep (replace, for a new version of a kept site) or no.
    case "site":
      // The agent gets one word (lines.ts): no text goes with it.
      if (text) return fail("a site answer takes no text");
      if (item.site?.replaces) return value === "replace" || value === "no" ? done(false) : fail("value must be replace or no");
      return value === "keep" || value === "no" ? done(false) : fail("value must be keep or no");
    // The console's own ticket (spec §5.7): no value is an answer. Deploy has its own route.
    case "deploy":
      return fail("a deploy ticket takes no answer: use Deploy");
    // The usage-limit ticket (chief/limit): its buttons have their own route, for the user only.
    case "limit":
      return fail("a usage-limit ticket takes no answer: use its buttons");
    default:
      return fail("unknown item kind");
  }
}

const recommendBody = z.object({
  value: z.string().trim().min(1),
  why: z.string().trim().min(1).max(WHY_MAX),
  ruleIds: z.array(z.string().regex(RULE_ID, "must look like r_ab12c")).min(1).max(5),
});

export function parseRecommend(item: QueueItem, body: unknown): Res<{ value: string; why: string; ruleIds: string[] }> {
  if (!isObj(body)) return fail("body must be an object");
  const r = recommendBody.safeParse(body);
  if (!r.success) return zfail(r.error);
  const { value, why } = r.data;
  const ruleIds = [...new Set(r.data.ruleIds)];
  // Only the person answers a pin ticket, so nothing suggests an answer to it.
  if (item.pin) return fail("a pin item takes no recommend");
  if (item.secret) return fail("a secret item takes no recommend");
  if (item.kind === "site") return fail("a site item takes no recommend");
  if (item.kind === "choice") {
    if (!item.choice?.options.some((x) => x.key === value)) return fail("value must be an option key");
  } else if (item.kind === "question") {
    if (value.trim().toLowerCase() === "reply") return fail("value must be the suggested answer text, not reply");
    if (value.length > BODY_MAX) return fail(`value must be at most ${BODY_MAX} chars`);
  } else return fail("recommend is only for choice and question items");
  return { ok: true, value: { value, why, ruleIds } };
}
