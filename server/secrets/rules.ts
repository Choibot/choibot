// server/secrets/rules.ts — the rules of a secret's name, value and note, and the error texts.
// The reserved names come from the lists that already guard the env of an agent and of a
// service (by import, never a copy), so a secret can never take the place of one of them.
import { AGENT_ENV_ALLOW, NEVER_PASS } from "../../bin/lib/agent-env.mjs";
import { NEW_NAMES, OLD_NAMES } from "../names.mjs";
import { REFUSED_ENV_KEYS, REFUSED_ENV_PREFIXES } from "../svc/rules.mjs";

export const SECRET_LIMITS = { valueMin: 8, valueMax: 4096, noteMax: 120, max: 100, auditKeep: 5000, useAuditGapMs: 60_000 } as const;
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,62}$/;
export const SECRET_ERR = {
  nameInUse: "This name is in use.", namePattern: "Use capitals, digits and _.", nameReserved: "This name is reserved.",
  value: "The value must have 8 to 4096 characters and one line.", valueSpace: "The value must not start or end with a space.",
  note: "The note must have at most 120 characters and one line.", noteHasValue: "The note must not contain the value.",
  full: "100 secrets is the limit.", unknown: "No secret with this name.", damaged: "The file of the secrets is damaged.",
} as const;
/** The most names in one request of the use route; the command checks it first. */
export const SECRET_NAMES_PER_USE = 20;
export const SECRET_MANY_NAMES = `One run can use at most ${SECRET_NAMES_PER_USE} secrets.`;
export type SecretErrCode = keyof typeof SECRET_ERR;

const RESERVED_NAMES: ReadonlySet<string> = new Set([
  "PATH", "HOME", "USER", "SHELL", "LANG", "TZ", "TERM", "PORT", "IFS", "PS1", "PS2", "PS3", "PS4", "BASH_ENV", "ENV",
  // A program that git, ssh or a shell starts by the name in the variable.
  "GIT_SSH", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF", "PAGER", "EDITOR", "VISUAL", "PROMPT_COMMAND",
  "AGENT_ENV_PASS", // the list of the keys that an agent gets from the console's env
  ...AGENT_ENV_ALLOW, ...NEVER_PASS, ...REFUSED_ENV_KEYS,
]);
const RESERVED_PREFIXES: readonly string[] = [
  "LD_", "NODE_", "PYTHON", "LC_", "GIT_CONFIG", "CLAUDE_", "ANTHROPIC_", "CHIEF_", NEW_NAMES.envPrefix, OLD_NAMES.envPrefix, ...REFUSED_ENV_PREFIXES,
];

const LINE_BREAK_OR_NUL = /[\n\r\0]/;
const LONE_SURROGATE = /[\uD800-\uDFFF]/u; // with the u flag, a valid pair is one code point and does not match

export function nameProblem(name: unknown): null | "namePattern" | "nameReserved" {
  if (typeof name !== "string" || !SECRET_NAME_RE.test(name)) return "namePattern";
  if (RESERVED_NAMES.has(name) || RESERVED_PREFIXES.some((p) => name.startsWith(p))) return "nameReserved";
  return null;
}

// The limit counts the bytes of UTF-8 (the env of a process holds bytes). A space (or other white
// space) at an end is refused: it comes from a paste, a program does not see it, and the mask
// compares the exact text. So a value of spaces only is refused too.
export function valueProblem(value: unknown): null | "value" | "valueSpace" {
  if (typeof value !== "string" || LINE_BREAK_OR_NUL.test(value) || LONE_SURROGATE.test(value)) return "value";
  if (value !== value.trim()) return "valueSpace";
  const bytes = Buffer.byteLength(value, "utf8");
  return bytes < SECRET_LIMITS.valueMin || bytes > SECRET_LIMITS.valueMax ? "value" : null;
}

// The limit counts characters (code points).
export function noteProblem(note: unknown): null | "note" {
  if (typeof note !== "string" || LINE_BREAK_OR_NUL.test(note)) return "note";
  return [...note].length > SECRET_LIMITS.noteMax ? "note" : null;
}

/** A note that has the value in it would show the value on the page: the store refuses it. */
export const noteHasValue = (note: string, value: string): boolean => value !== "" && note.includes(value);
