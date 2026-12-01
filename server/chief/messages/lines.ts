// server/chief/messages/lines.ts — the line a message types into an agent, and the notice that
// goes back to its sender. The header is one line that only the console writes: the sender's title
// goes through a one-line filter, and each line of the text is indented by two spaces, so no line
// of a text starts at column 0 and none can pose as a [msg …], [queue …], [events] or
// [reminder …] line. The text is cleaned here, once for every path (the terminal's paste and a
// host's send): each character that a reader can take as a line break starts an indented line,
// and the other control characters are removed.

// The longest text, as indentText gives it (each line with its indent): the console's input path
// takes 32 000 characters, and the header line needs room (spec call C1).
export const MAX_BODY = 30_000;

const MAX_TITLE = 60;

// Each line break that a reader can take as one: CRLF, LF, CR, VT, FF, FS, GS, RS, NEL, U+2028 and
// U+2029 (the set of Python's splitlines).
// eslint-disable-next-line no-control-regex
const TEXT_BREAK = /\r\n|[\n\r\u000b\u000c\u001c-\u001e\u0085\u2028\u2029]/;
// The other C0 controls (TAB stays), DEL and the C1 range: removed from each line of a text. The
// split comes first, so NEL (a C1 character) is a break.
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL = /[\u0000-\u0008\u000e-\u001b\u001f\u007f-\u009f]/g;
// A blank line: only whitespace and format characters (zero-width ones, U+FEFF, bidi marks).
const BLANK = /^[\s\p{Cf}]*$/u;
// Whitespace, NEL included (JavaScript's \s does not hold it).
const SPACE_RUN = /[\s\u0085]+/g;
// C0 and C1 control characters (DEL too), the two line separators, and the three characters that
// could close or open a header.
// eslint-disable-next-line no-control-regex
const DROPPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029"[\]]/g;

export type MsgSender = { kind: "user" } | { kind: "master" | "lead" | "coordinator" | "worker"; id: string; title: string };

// A title for a header: one line, no control character, no `"`, `[` or `]`, at most 60
// characters. Whitespace (line breaks too) becomes one space first, so two words stay apart.
export function oneLineTitle(s: string): string {
  const flat = s.replace(SPACE_RUN, " ").replace(DROPPED, "").replace(/ {2,}/g, " ").trim();
  // Never half of a surrogate pair at the cut.
  return flat.slice(0, MAX_TITLE).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

// The text as the log keeps it and the receiver gets it under the header: split at each break of
// TEXT_BREAK, the controls of TEXT_CONTROL removed, each line's end trimmed, blank lines dropped,
// joined with LF. "" for a text with nothing to read (the route refuses it as empty).
export function cleanText(text: string): string {
  return text.split(TEXT_BREAK).map((l) => l.replace(TEXT_CONTROL, "").trimEnd()).filter((l) => !BLANK.test(l)).join("\n");
}

// Each line of the cleaned text with two spaces in front. Its length is the one that MAX_BODY
// limits.
export function indentText(text: string): string {
  const clean = cleanText(text);
  return clean === "" ? "" : clean.split("\n").map((l) => `  ${l}`).join("\n");
}

// [msg m_8f3k2a1b from lead-console (lead, "Console lead")], or [msg m_8f3k2a1b from the user],
// then the indented text on the next lines.
export function formatMsgLine(id: string, from: MsgSender, text: string): string {
  const who = from.kind === "user" ? "the user" : `${from.id} (${from.kind}, "${oneLineTitle(from.title)}")`;
  return `[msg ${id} from ${who}]\n${indentText(text)}`;
}

// The notice to an agent sender when its message did not reach the receiver. A notice, not a
// message: it has no id of its own and is not stored.
export function notDeliveredLine(id: string, title: string, why: "expired" | "deleted"): string {
  const t = oneLineTitle(title);
  return `[msg ${id} not delivered: ${t} ${why === "expired" ? "did not run for 24 h" : "was deleted"}]`;
}
