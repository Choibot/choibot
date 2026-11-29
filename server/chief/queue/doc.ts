// server/chief/queue/doc.ts — the document of a doc item: one UTF-8 Markdown file of the agent's
// folder, read once at add time. The item stores the copy, so a later change of the file does not
// change what the user reads and approves.

import { basename } from "node:path";
import { readAgentFile, type AsAgent } from "./media.js";

// The largest document: 300 KB.
export const DOC_MAX_BYTES = 300 * 1024;

// The file's base name: a name of these characters only, so it shows as it is in every line and
// header (no line break, no bidi or other control character).
export const DOC_NAME_RE = /^[A-Za-z0-9_ .-]{1,128}\.md$/;
const NAME_WHY = "the file name may use only A-Z, a-z, 0-9, space, _ . - and at most 128 of them before .md";

// name: the file's base name; text: the stored copy.
export type DocPart = { name: string; text: string };

// The reason of a refusal, in the form of media.ts: the path as the agent gave it, then why.
const refusal = (p: string, why: string): string => `${JSON.stringify(p.length > 200 ? `${p.slice(0, 200)}…` : p)}: ${why}`;

/**
 * The document of a doc item: one file of the agent's folder, with the boundary of a ticket page
 * (media.ts readAgentFile: inside the agent's real folder, a regular file, no link as its last part,
 * at most DOC_MAX_BYTES; through the helper with strong protection). On top of it: the name ends in
 * `.md` and matches DOC_NAME_RE (checked before the read), the bytes are UTF-8 text, and the text
 * is not empty.
 */
export async function readDoc(d: { roots: string[]; cwd: string; path: string; asAgent?: AsAgent }): Promise<{ ok: true; doc: DocPart } | { ok: false; error: string }> {
  const name = basename(d.path);
  if (!name.endsWith(".md")) return { ok: false, error: refusal(d.path, "is not a .md file") };
  if (!DOC_NAME_RE.test(name)) return { ok: false, error: refusal(d.path, NAME_WHY) };
  const f = await readAgentFile({ roots: d.roots, cwd: d.cwd, path: d.path, maxBytes: DOC_MAX_BYTES, maxText: "300 KB (the limit of a document)", ...(d.asAgent ? { asAgent: d.asAgent } : {}) });
  if (!f.ok) return f;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(f.data); } catch { return { ok: false, error: refusal(d.path, "is not UTF-8 text") }; }
  if (text.trim() === "") return { ok: false, error: refusal(d.path, "is empty") };
  return { ok: true, doc: { name, text } };
}
