// server/chief/leads/charter.ts — the charter of a lead with a role (leads with a role): the
// role's charter, then the user's "About your work" text from about.md in the lead's
// console-side folder (<chiefDir>/leads/<area>/). It is made at each launch (recovery.ts), so
// an edit of the text holds from the lead's next start. A lead with no role keeps its charter.md.
// This file imports nothing from lead.ts or recovery.ts (lead.ts imports recovery.ts), so the
// launch path can use it; lead.ts re-exports it.
import { join } from "node:path";
import { atomicWrite, onChain, readText } from "../files.js";
import type { Role } from "./roles.js";

export const ABOUT_MAX = 4000;

const aboutPath = (consoleDir: string): string => join(consoleDir, "about.md");

// C0 controls other than tab and newline, DEL and the C1 controls.
const BAD_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

// The about check, shared by the route and writeAbout: null when the text is good, else why not.
export function aboutError(text: string): string | null {
  if (text.length > ABOUT_MAX) return `the text is longer than ${ABOUT_MAX} characters`;
  if (BAD_CHAR.test(text)) return "the text has a control character";
  return null;
}

// "" when there is none.
export function readAbout(consoleDir: string): Promise<string> {
  return readText(aboutPath(consoleDir));
}

// about.md, mode 0600, written whole (temp file + rename) and one write at a time per file.
// A bad text rejects and writes nothing.
export async function writeAbout(consoleDir: string, text: string): Promise<void> {
  const err = aboutError(text);
  if (err) throw new Error(err);
  const path = aboutPath(consoleDir);
  await onChain(path, () => atomicWrite(path, text));
}

// The role's charter, a blank line, then the about text when it is not blank.
export function roleCharter(role: Role, about: string): string {
  const a = about.trim();
  return a ? `${role.charter}\n\n${a}` : role.charter;
}
