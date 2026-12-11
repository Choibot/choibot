// src/lib/queueDetail.ts — pure helpers for the Queue tab's detail pane (spec §8b right pane):
// which actions the bar shows, the recommendation line, the pr payload facts.
// All item text is untrusted: callers render it as plain text.
import type { QueueItem } from "../../server/chief/queue/types"; // type-only
import { isPersistentAgentId } from "../../server/chief/kinds";
import { isNotice, NOTICE_DONE } from "../../server/chief/queue/notice";

export type DetailAction = { id: "accept" | "approve" | "changes" | "reply" | "pin" | "keep" | "replace" | "save" | "no" | "snooze" | "withdraw"; label: string; key?: string };

// A pin ticket (an agent asks to keep one of its widgets as a page): only the person answers, with
// Pin or No. It has no reply box and no accept.
export const isPin = (i: Pick<QueueItem, "kind" | "pin">): boolean => i.kind === "question" && !!i.pin;
export const PIN_LABEL = "Pin";
export const NO_LABEL = "No";
// A site ticket (an agent offers a frozen copy of a folder of web files, server/sites): only the
// person answers it, here in the console, with Keep or No; with Replace or No when it is a new
// version of a kept site. Keep and Replace have no letter key: only a press of the button.
export const isSite = (i: Pick<QueueItem, "kind">): boolean => i.kind === "site";
export const KEEP_LABEL = "Keep";
export const REPLACE_LABEL = "Replace";
// The answer of a site ticket that keeps the copy: "keep", or "replace" for a new version.
export const siteMain = (i: Pick<QueueItem, "site">): "keep" | "replace" => (i.site?.replaces ? "replace" : "keep");
// A secret ticket (an agent asks for a secret): only the person answers it, here in the console,
// with Save secret (Replace secret when the name is in use; SecretAsk.tsx) or No. The value goes
// from its field to the secrets store (lib/secretAsk postSecret), never into an answer. `s` saves
// (it is not Snooze here: Snooze is in the Later menu), `n` says no. No reply box, no suggestion.
export const isSecret = (i: Pick<QueueItem, "kind" | "secret">): boolean => i.kind === "question" && !!i.secret;

// Decision 39: a persistent agent's item gets no accept and no "Master suggests" line.
// A pin ticket has no accept: only the person's Pin or No answers it.
export const canAccept = (i: QueueItem): boolean => !!i.recommend && !isPersistentAgentId(i.agentId) && (i.kind === "choice" || i.kind === "question") && !isPin(i) && !isSecret(i);

// The kinds the user reviews: their answer is approve or changes (a pr: changes only).
export const isReview = (i: Pick<QueueItem, "kind">): boolean => i.kind === "pr" || i.kind === "preview" || i.kind === "doc";

// A pr item has no approve (overview decision 60): the user merges, and the merge closes the
// item. Every view that builds its buttons from this list (the Queue tab, a ticket card in an
// agent's thread) so offers none; `prWait` gives what to show in its place.
export function detailActions(i: QueueItem, readOnly: boolean): DetailAction[] {
  if (readOnly) return [];
  const out: DetailAction[] = [];
  // The console's own deploy ticket (chief spec §5.7): no answer. Its Deploy button is its own
  // control (DeployPanel); here it can only be put aside.
  if (i.kind === "deploy") return [{ id: "snooze", label: "Snooze 1 h", key: "s" }, { id: "withdraw", label: "Withdraw" }];
  // The usage-limit ticket: its rows' buttons are its own (LimitPanel); it has no snooze (the
  // agents wait now). Withdraw dismisses it until a new block comes.
  if (i.kind === "limit") return [{ id: "withdraw", label: "Withdraw" }];
  // The service ticket: Start and Not now are in its block (ServicePanel). A start ticket has no
  // Withdraw: Not now also ends the proposal. A failed one has no button of its own.
  if (i.kind === "service") return i.service?.what === "failed" ? [{ id: "withdraw", label: "Withdraw" }] : [];
  if (isPin(i)) {
    out.push({ id: "pin", label: PIN_LABEL, key: "p" }, { id: "no", label: NO_LABEL, key: "n" });
  } else if (isSecret(i)) {
    out.push({ id: "save", label: "Save secret", key: "s" }, { id: "no", label: NO_LABEL, key: "n" });
  } else if (isSite(i)) {
    const main = siteMain(i);
    out.push({ id: main, label: main === "replace" ? REPLACE_LABEL : KEEP_LABEL }, { id: "no", label: NO_LABEL, key: "n" });
  } else if (isReview(i)) {
    if (i.kind !== "pr") out.push({ id: "approve", label: "Looks good", key: "a" });
    out.push({ id: "changes", label: "Request changes", key: "c" });
  } else {
    if (canAccept(i)) out.push({ id: "accept", label: "Accept suggestion", key: "Enter" });
    // A notice waits for no answer: Done closes it, so it has no Withdraw.
    if (isNotice(i)) out.push({ id: "approve", label: NOTICE_DONE.label, key: "a" });
    // A "Make this a rule?" item (the console's own): its reply is the new rule text.
    out.push({ id: "reply", label: i.rule ? "Edit" : "Reply", key: "r" });
  }
  out.push({ id: "snooze", label: "Snooze 1 h", ...(isSecret(i) ? {} : { key: "s" }) });
  // A Slack to-do's ticket has no Withdraw: its option "Close" does the same (the ticket closes,
  // the to-do stays in Slack), and the owner wants one press per ticket.
  if (!isNotice(i) && !i.slack) out.push({ id: "withdraw", label: "Withdraw" });
  return out;
}

// The answer value the reply box sends, by kind.
export const replyValue = (i: QueueItem): "changes" | "reply" => (isReview(i) ? "changes" : "reply");

export function recommendLine(i: QueueItem): string | null {
  const r = i.recommend;
  if (!r || isPersistentAgentId(i.agentId)) return null;
  return `${r.by === "coordinator" ? "Coordinator" : "Master"} suggests ${r.value}${r.ruleIds.length ? ` — rule ${r.ruleIds.join(", ")}` : ""}`;
}

export type PrFacts =
  | { checks?: string; mergeable?: string; url: string; number: number; slug?: string }
  | { branch: string };

// `owner/name` from a GitHub PR url: the PR diff API matches a repo by its slug (item.repo is a label).
export function prSlug(url: string): string | null {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/\d+(?:[/?#]|$)/i.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function prFacts(i: QueueItem): PrFacts | null {
  const p = i.pr;
  if (!p) return null;
  if ("local" in p) return { branch: p.local.branch };
  const slug = prSlug(p.url);
  return {
    ...(p.checks ? { checks: p.checks } : {}), ...(p.mergeable ? { mergeable: p.mergeable } : {}), url: p.url, number: p.number,
    ...(slug ? { slug } : {}),
  };
}

// A PR's page on GitHub as a link target: an https://github.com/ URL only (no user part, no
// port). Any other value gives null, and the caller shows no link. Item text is untrusted.
export function githubUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  return u.protocol === "https:" && u.hostname === "github.com" && u.port === "" && u.username === "" && u.password === "" ? u.href : null;
}

// The state of an open pr item in place of an Approve button (decision 60), for every view that
// shows one. `what` names the thing to merge. `href` is the one action, the link to where the
// user merges it: the PR on GitHub, in a new browser tab (`newTab`), or for a local item its
// agent's Reconcile panel inside the console. A PR url that is not a GitHub one gives no link.
export const PR_WAIT_TEXT = "Not merged yet";
// The visible form of the `a` key on a pr item (decision 64): the user says that the merge is
// made, and the server reads the PR's state now (lib/useQueueRun `checkPr`). It approves nothing.
export const PR_CHECK_TEXT = "I merged it";
export const PR_CHECKING_TEXT = "Checking…";
export const PR_CHECK_TITLE = "Check now if it is merged. The ticket closes when it is.";
export type PrWait = { what: string; hint: string; open: string; href?: string; newTab?: true };
export function prWait(i: QueueItem): PrWait | null {
  const f = i.kind === "pr" ? prFacts(i) : null;
  if (!f) return null;
  if ("branch" in f) {
    return { what: `branch ${f.branch}`, hint: "This item closes when the branch is merged.", open: "Open Reconcile", href: `/#agent=${i.agentId}&reconcile` };
  }
  const what = `PR #${f.number}`;
  const href = githubUrl(f.url);
  return { what, hint: `This item closes when ${what} is merged.`, open: `Open ${what}`, ...(href ? { href, newTab: true as const } : {}) };
}

// The attributes of the "Open …" link of a pr item, the same in every view. The PR opens on
// GitHub in a new tab, and that page gets no handle on the console (noopener) and no referrer.
// Reconcile stays in this tab. Null: no link.
export type OpenLinkAttrs = { href: string; target?: "_blank"; rel?: "noopener noreferrer" };
export function openLinkAttrs(w: PrWait | null): OpenLinkAttrs | null {
  if (!w?.href) return null;
  return w.newTab ? { href: w.href, target: "_blank", rel: "noopener noreferrer" } : { href: w.href };
}

// The branch of a pr ticket with no PR url (a repo with no GitHub): its repo folder and branch.
export function branchOf(i: QueueItem): { repo: string; branch: string } | null {
  const p = i.kind === "pr" ? i.pr : undefined;
  return p && "local" in p ? { repo: p.local.repo, branch: p.local.branch } : null;
}

// The Reconcile panel route for a local pr (hashRoute `#agent=<id>&reconcile`).
export const localPrHref = (i: QueueItem): string | null => (i.pr && "local" in i.pr ? `/#agent=${i.agentId}&reconcile` : null);
