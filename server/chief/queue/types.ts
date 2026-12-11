// server/chief/queue/types.ts — the queue item model (spec §5.1).
import { randomInt } from "node:crypto";
import type { CheckRollup, PrStatus } from "../../gh/status.js";
import { CONSOLE_AGENT_ID, type DeployInfo } from "../deploy/ticket.js";
import { isAgentKind, type ItemKind, type QueueKind } from "../kinds.js";
import type { LimitInfo } from "../limit/ticket.js";
import type { ServiceTicketInfo } from "../../svc/ticket.js";

export type { ItemKind, QueueKind } from "../kinds.js";

/** An image of a user's answer (answerImages.ts): `name` is the ticket's copy in its media folder
 *  (a<seq>-<n>.<ext>), `path` the copy that the agent reads (the composer's upload path). */
export type AnswerImage = { name: string; path: string };
/** What the scan of a site's files found (server/sites/check.ts): the file and the kind, never the value. */
export type SiteWarning = { file: string; kind: "key" | "password" | "email" | "top-links" };
/** A site ticket's part: `id` names the offered copy in the sites store; `replaces` and
 *  `replacesTitle` name the kept site that a Replace changes. The rest is the card's summary:
 *  the file count and size, the first names (pages, styles, scripts; index.html first), the
 *  pictures and fonts by count, and the scan's warnings: at most 5 of each kind here (the site's
 *  record has all of them), with the counts of all: `checks` (key, password, e-mail) and
 *  `topLinks` (links from the top). */
export type SiteTicket = {
  id: string; replaces?: string; replacesTitle?: string;
  files: number; bytes: number; names: string[]; pictures: number; fonts: number;
  warnings: SiteWarning[]; checks: number; topLinks: number;
};
/** A live example on a ticket of another kind: `id` names its offered copy in the sites store
 *  (copied as a site's, server/sites/copy.ts), `files` is its file count. */
export type LiveExample = { id: string; files: number };
export type Answer = {
  value: string; text?: string; by: "user" | "master"; via: "tab" | "telegram" | "cli";
  at: number; ruleIds?: string[]; confidence?: number; images?: AnswerImage[];
};
export type Delivery = {
  msgId: string; state: "held" | "pending" | "delivering" | "delivered" | "failed" | "unknown";
  deliverAfter?: number; attempts: number; lastError?: string; at?: number;
};
export type QueueItem = {
  id: string;
  kind: ItemKind;
  agentId: string;
  createdBy: { agentId: string; kind: "worker" | "issue" | "lead" | "fleet-master" | "coordinator" | "relay" | "console" | "script" };
  repo: string; area: string;
  title: string; body: string;
  createdAt: number; updatedAt: number; closedAt?: number;
  status: "open" | "answered" | "auto" | "undone" | "withdrawn" | "snoozed";
  snoozedUntil?: number; blocking: boolean;
  /** On hold (backlog.ts): the user keeps this ticket for later, since `at`. Only with status
   *  `snoozed` and no `snoozedUntil`, or `withdrawn` with `agent-gone` (its agent is gone). */
  backlog?: { at: number };
  pr?: { url: string; number: number; checks?: CheckRollup; mergeable?: PrStatus["mergeable"] }
     | { local: { repo: string; branch: string; /** Branch had commits not in the base at add time. Absent = unknown (git failed at add); PrWatch auto-closes only when `=== true`. */ aheadAtAdd?: boolean } };
  choice?: { options: { key: string; label: string; detail?: string }[] };
  preview?: { images: string[]; url?: string };
  /** The rich part (rich.ts): the item has a page an agent wrote, copied to the store at add time
   *  (`QueueStore.pagePath`). `height` is the agent's wish for the frame, in px. The body stays
   *  the truth of the ticket: the page only adds to it. */
  html?: { bytes: number; height?: number; /** Only in the answer of GET /api/queue/:id: the path of the stored copy. */ copy?: string };
  /** A doc item's document: its file name and its size. The text is a file beside the item's media
   * (QueueStore.docPath), the copy read at add time (doc.ts): no list, event or card carries it. */
  doc?: { name: string; bytes: number };
  /** The files an agent hands to the user to save (files.ts): each one's name (already safe for a
   *  header and a line) and size, in the agent's order. The bytes are copies beside the item's
   *  media (QueueStore.filePath, by index); only the user's Download reads them. */
  files?: { name: string; bytes: number }[];
  /** Shared outside by the user (share.ts): the share tool's page id and its plain link (never the
   *  password or the one-tap link), when, the paired device that pressed, and whether the link
   *  opened (the tool's own check, or the console's look at it). */
  share?: { docId: string; link: string; at: number; device: string; checked: boolean };
  /** A `deploy` item only: what the console's own check found, and the run (spec §5.7). */
  deploy?: DeployInfo;
  /** A `limit` item only: the agents that a usage limit blocks now, and the login to move them to (chief/limit). */
  limit?: LimitInfo;
  /** A `service` item only: a proposal of a service that waits for the person, or a service that failed (server/svc). */
  service?: ServiceTicketInfo;
  /** A rule suggestion only ("Make this a rule?", brain/suggest.ts): the candidate rule it asks about. */
  rule?: { id: string };
  /** A pin ticket only (a question): the agent asks the person to keep this widget of its own as a
   *  page in the sidebar (server/pages). Only the person answers it, with pin or no. */
  pin?: { widget: string };
  /** A secret ticket only (a question): the agent asks the person for the value of the secret NAME
   *  (server/secrets). The part never holds a value: the person types it in the console, and it goes
   *  from there to the secrets store only (server/secrets/api.ts POST /api/queue/:id/secret). Only
   *  the person answers it, with Save secret ("saved") or No. */
  secret?: { name: string; note?: string };
  /** A site ticket only (server/sites): the frozen copy of a folder of web files that the agent
   *  offers. The files are in the console's sites store (SitesStore), never in the item. Only the
   *  person answers it, from the console tab: keep (or replace, with `replaces`) or no. */
  site?: SiteTicket;
  /** A live example (any kind but site, never a pin or a Slack ticket): a frozen copy of a folder
   *  of web files that the person opens in a new tab. It never answers the ticket; the copy goes
   *  at the end of the ticket (server/sites/ticket.ts). */
  live?: LiveExample;
  /** A Slack to-do only (server/slack): the fleet master's ticket for one to-do that the user added
   *  in Slack. `text` is the to-do's own text (other people's text), put here by the console, never
   *  by the agent; the last option is the console's "Close" (the to-do stays in Slack). Only the person
   *  answers it; after the yes the console marks the to-do done in Slack. */
  slack?: { ref: string; text: string; permalink?: string; due?: number; /** The area of option A's lead. */ lead?: string };
  recommend?: { value: string; why: string; ruleIds: string[]; by: string; at: number };
  answer?: Answer; history: Answer[];
  delivery?: Delivery;
  withdrawal?: Delivery & { afterMsgId?: string };
  telegram?: { cardMessageId?: number; mediaMessageIds?: number[]; extraMessageIds?: number[]; awaiting?: "changes" | "other" | "reply"; postFailed?: boolean;
    /** cardRenderHash of what the card shows now (the poster edits only when it differs). */
    renderHash?: string;
    /** The auto one-liner's message id (also in extraMessageIds); autoCleared: its [Undo] keyboard was removed. */
    autoMessageId?: number; autoCleared?: boolean;
    /** Telegram refused the preview images for good (a 4xx other than 429) or they could not be read: the card went without them. */
    mediaFailed?: boolean };
  /** A pr ticket merged from its Merge button another way than gh's merge command (merge.ts): the
   *  note of gh/actions.ts mergePullRequest ("GitHub's GraphQL API failed. The merge went through
   *  GitHub's REST API."), and when. */
  mergeNote?: { text: string; at: number };
  /** Why an item closed without an answer: "merged" | "closed" | "agent-gone". */
  lastError?: string;
  /** 0 at add; +1 at each answer commit (msgId source, decision 50). */
  answerSeq: number;
};

// An item an agent made: not one of the console's own items (the `deploy` and `limit` tickets and
// the rule suggestions, agentId CONSOLE_AGENT_ID). Recommendations, auto answers, rule scopes,
// audit lines and digest lines exist only for these (spec §5.7).
export type AgentItem = QueueItem & { kind: QueueKind };
export const isAgentItem = (i: QueueItem): i is AgentItem => isAgentKind(i.kind) && i.agentId !== CONSOLE_AGENT_ID;
// A ticket that only the person answers, and only in the console: a pin, a site and a secret
// ticket. No Telegram answer, no auto answer, no recommend, no answer of the fleet master.
export const inConsoleOnly = (i: Pick<QueueItem, "kind" | "pin" | "secret">): boolean => !!i.pin || !!i.secret || i.kind === "site";
// A "Make this a rule?" item of the console (brain/suggest.ts). Only the user answers it.
export const isRuleSuggestion = (i: QueueItem): boolean => i.agentId === CONSOLE_AGENT_ID && i.kind === "choice" && typeof i.rule?.id === "string";
// True for an item that shows images: a preview item, or a pr item that carries the screenshots
// of its PR (overview decision 65: one ticket for one ask).
export const hasImages = (i: QueueItem): boolean => (i.kind === "preview" || i.kind === "pr") && (i.preview?.images.length ?? 0) > 0;

const B36 = "0123456789abcdefghijklmnopqrstuvwxyz";
export function newItemId(): string {
  let s = "q";
  for (let i = 0; i < 8; i++) s += B36[randomInt(36)];
  return s;
}
