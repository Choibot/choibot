// server/chief/queue/notice.ts — a notice: a plain ticket that a script of the console's own
// account makes (POST /api/queue/notice, `queue notice`). It is a question that blocks nobody and
// that no agent waits for: the person closes it with Done or with a text, and nothing is sent.
// Pure (the page imports it): no node module, types only from types.ts. The runtime import has no
// ".js": the bundler of the page does not map ".js" to a ".ts" file.
import { CONSOLE_AGENT_ID } from "../deploy/ticket";
import type { QueueItem } from "./types.js";

// Who made it, in the words of the Queue, of the open ticket and of the Telegram card.
export const NOTICE_FROM = "from a script of this console";
export const NOTICE_WORD = "notice";
// The repo and the area in the stored ticket. A "/" is in no name of an area and in no name of a
// folder, so no filter and no lead of an area finds a notice as its own.
export const NOTICE_PLACE = "script/notice";
// The value of "Done" is the one that a card's first button and the page's `a` key send already.
export const NOTICE_DONE = { value: "approve", label: "Done" } as const;

export const NOTICE_LIMITS = {
  title: 80, body: 500, lines: 6,
  bytes: 16 * 1024, // the whole request
  // Counted from the stored tickets, so a restart does not reset them. `open`: an open or a snoozed
  // notice. `hour`: each notice made in the last hour, also one that is answered or withdrawn.
  open: 20, hour: 10, hourMs: 60 * 60_000,
} as const;

export const isNotice = (i: Pick<QueueItem, "agentId" | "kind" | "createdBy">): boolean =>
  i.agentId === CONSOLE_AGENT_ID && i.kind === "question" && i.createdBy?.kind === "script";

type Parsed = { ok: true; value: { title: string; body: string } } | { ok: false; error: string };

// Each line end of a script's text is "\n" and a tab is one space. Then the characters that a
// person does not see go out (controls, direction marks, zero-width ones, half of a pair), so that
// they neither hide a part of the text nor count in a limit. Of the marks on one letter 4 stay, so
// that a line keeps its height. All else stays: the readers show plain text.
const clean = (s: string): string =>
  s.replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(/(?!\n)[\p{Cc}\p{Cf}\p{Cs}]/gu, "").replace(/(\p{M}{4})\p{M}+/gu, "$1");
// A letter or a digit that a person sees: some letters (the fillers of a script) show nothing.
const VISIBLE = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}]/u;
const KEYS: readonly string[] = ["title", "body", "kind", "blocking"];

// The whole input of a notice. Strict: a key that does more (options, a page, an image) is a ticket
// of an agent, and a script learns it at once. No error repeats the text of a value.
export function parseNotice(input: unknown): Parsed {
  const fail = (error: string): Parsed => ({ ok: false, error });
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("a notice is an object with title and body");
  const o = input as Record<string, unknown>;
  const extra = Object.keys(o).find((k) => !KEYS.includes(k));
  if (extra !== undefined) {
    const name = clean(extra).replace(/\s+/g, " ").trim().slice(0, 40);
    return fail(`${name || "an unknown key"} is not a key of a notice: use title and body`);
  }
  if ("kind" in o && o.kind !== "question") return fail("kind must be question");
  if ("blocking" in o && o.blocking !== false) return fail("blocking must be false");
  const { title: t, body: b, lines } = NOTICE_LIMITS;
  const title = typeof o.title === "string" ? clean(o.title).trim() : "";
  if (title.includes("\n")) return fail("title must be one line");
  if (title.length < 1 || title.length > t) return fail(`title must be 1 to ${t} characters`);
  if (!VISIBLE.test(title)) return fail("title must have a letter or a digit");
  const body = typeof o.body === "string" ? clean(o.body).split("\n").map((l) => l.trimEnd()).join("\n").trimEnd() : "";
  if (body.length < 1 || body.length > b) return fail(`body must be 1 to ${b} characters`);
  if (body.split("\n").length > lines) return fail(`body must be at most ${lines} lines`);
  return { ok: true, value: { title, body } };
}
