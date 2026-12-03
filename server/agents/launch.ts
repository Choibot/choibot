// server/agents/launch.ts — the launch of an agent through its host: the helper verb, the command and
// the args (a contract with piece 1, the stream host, and with piece S, the one sign-in).
//   - not active: a terminal starts through today's onboarded launcher (runtimes/claude-trust.ts)
//     under `spawn`; a message stream (headless/host.ts) under `hspawn`, as `claude -p` with
//     STREAM_FLAGS first and the args as they come (a --setting-sources in them stays, none is
//     added). An agent with its own clone (agentclone.ts) starts through the clone launcher, which
//     names its clone (from its id only). A terminal of a lead, the Coordinator or the fleet
//     master names its home too (chief/homes.ts consoleHomeDir), for its trust mark. A stream
//     needs no trust mark: `-p` never shows the folder question (the help text of claude 2.1.333:
//     "The workspace trust dialog is skipped when Claude is run in non-interactive mode (via -p,
//     or when stdout is not a TTY");
//   - one sign-in active: the Claude verbs `spawn-claude` / `hspawn-claude`. The helper picks the
//     Claude binary, gives it the one sign-in token and adds the stream flags itself; the console
//     gives only Claude's args, and only the words of the helper's flag list (piece H spec, section 2),
//     in the forms of the helper's claude_args: `--resume=<uuid>` and `--append-system-prompt=<text>`
//     one word each, and on a terminal `--` and then the prompt as the last two words;
//   - Codex and every other runtime: its binary and args as they are, under the plain verb.
import { consoleHomeDir } from "../chief/homes.js";
import { resolveClaudeBin, type Env } from "../defaults.js";
import type { AgentRecord } from "./store.js";
import { atLeast, claudeVersionOf, oneSignInMode } from "./onesignin.js";
import { pick } from "./runtimes/index.js";
import { ownClonePath } from "./agentclone.js";
import { onboardedLaunch } from "./runtimes/claude-trust.js";
import { CLAUDE_TEXT_MAX, claudePromptProblem, claudeTextOk } from "./runtimes/claude-commands.js";

export type LaunchHost = "terminal" | "stream";
export type HelperLaunch =
  | { verb: "spawn" | "hspawn"; command: string; args: string[] }
  | { verb: "spawn-claude" | "hspawn-claude"; clone: string | null; args: string[] };

// The flags of a message stream (measured with claude 2.1.332; headless/host.ts reads this form).
export const STREAM_FLAGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"];

// The lowest Claude of the stream path: the version that STREAM_FLAGS were measured with. A Claude
// below it can refuse a flag and end at once, so no agent of the stream path could start. The boot
// holds new starts (headless/wiring.ts hold "oldClaude") and the Settings press refuses
// (settings/noterminal.ts). The one sign-in has its own floor (onesignin.ts ONE_SIGN_IN_MIN_CLAUDE).
export const STREAM_MIN_CLAUDE = "2.1.332";

// The version of the Claude that a launch gives (runtime.bin() = resolveClaudeBin), null when not
// known. On strong protection that is CLAUDE_CODE_EXECUTABLE, the root copy (bin/lib/strong-root.ts),
// the first claude on AGENT_PATH: `hspawn` runs that command, `hspawn-claude` that claude_bin.
export function streamClaudeVersion(env: Env = process.env): Promise<string | null> {
  return claudeVersionOf(resolveClaudeBin(env));
}

// Below the floor. A version that is not known is not old: the stream check stays the guard.
export function streamClaudeOld(v: string | null): boolean {
  return v !== null && !atLeast(v, STREAM_MIN_CLAUDE);
}

// The value rules of the helper's claude_args (deploy/choibot-agent-exec): UUID_RE, the model, effort
// and tool names, TEXT_MAX and its text_ok (runtimes/claude-commands.ts claudeTextOk: no control
// character other than LF and TAB, in bytes), ARG_STRLEN_MAX for a whole joined word (its one_arg:
// `--append-system-prompt=<text>` is one argv word), and an absolute --settings path with no control
// character (the file checks are the helper's). launch.test.ts holds them equal to the helper's.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MODEL_RE = /^[a-z][a-z0-9.-]{0,63}$/;
export const EFFORT_RE = /^[a-z]{1,16}$/;
export const TOOLS_RE = /^[A-Za-z]+(,[A-Za-z]+)*$/;
export const TEXT_MAX = CLAUDE_TEXT_MAX;
export const ARG_STRLEN_MAX = 131071;
const CNTRL = /[\x00-\x1f\x7f]/;
const textOk = claudeTextOk;

// The flags of the Claude verbs, each at most once (by its name, up to "="), with the form of each:
// "alone" = no value; "next" = its value in the next word; "joined" = its value in its own word,
// `--x=<value>` (claude looks for some option words in its whole argv, and a value in a word of its
// own could be one of them). `hspawn-claude` also takes --disallowedTools.
type FlagRule = { form: "alone" } | { form: "next" | "joined"; ok: (v: string) => boolean };
const BOTH: [string, FlagRule][] = [
  ["--dangerously-skip-permissions", { form: "alone" }],
  ["--model", { form: "next", ok: (v) => MODEL_RE.test(v) }],
  ["--effort", { form: "next", ok: (v) => EFFORT_RE.test(v) }],
  ["--settings", { form: "next", ok: (v) => v.startsWith("/") && !CNTRL.test(v) }],
  ["--system-prompt-snapshot", { form: "next", ok: (v) => v === "off" }],
  ["--setting-sources", { form: "next", ok: (v) => v === "user" }],
  ["--resume", { form: "joined", ok: (v) => UUID_RE.test(v) }],
  ["--append-system-prompt", { form: "joined", ok: textOk }],
];
const CLAUDE_FLAGS: Record<LaunchHost, ReadonlyMap<string, FlagRule>> = {
  terminal: new Map(BOTH),
  stream: new Map([...BOTH, ["--disallowedTools", { form: "next", ok: (v: string) => TOOLS_RE.test(v) }]]),
};

// The name of a refused word: a flag's own name (up to its "="), never a value or a prompt text.
// A word that is not flag-shaped (a prompt that starts with "-", say) is "<prompt>".
const FLAG_SHAPE = /^(--|--?[A-Za-z][A-Za-z0-9-]{0,61})$/;
function nameOf(w: string): string {
  const eq = w.indexOf("=");
  const name = eq < 0 ? w : w.slice(0, eq);
  if (!FLAG_SHAPE.test(name)) return "<prompt>";
  return eq < 0 ? name : `${name}=`;
}

// Throws at the first word that the Claude verb of `host` refuses (the helper's claude_args, with
// the same forms). `spawn-claude`: `--` only as the second-last word, then the prompt, one word that
// is not empty and has none of the forms of claudePromptProblem; `hspawn-claude`: no `--` and no
// prompt (its first message goes by `hsend`). No other bare word on either host.
function refuse(name: string): never {
  throw new Error(`not a flag of the Claude verbs: ${name}`);
}
function checkClaudeArgs(args: readonly string[], host: LaunchHost): void {
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w === "--") {
      if (host !== "terminal" || i !== args.length - 2) refuse("--");
      // The refusal of a prompt names <prompt>, never its text (also when it is flag-shaped).
      const prompt = args[i + 1];
      if (!prompt.trim() || !textOk(prompt) || claudePromptProblem(prompt) !== null) refuse("<prompt>");
      return;
    }
    if (!w.startsWith("-")) refuse("<prompt>");
    const eq = w.indexOf("=");
    const name = eq < 0 ? w : w.slice(0, eq);
    const rule = CLAUDE_FLAGS[host].get(name);
    if (rule === undefined || seen.has(name)) refuse(nameOf(w));
    seen.add(name);
    if (rule.form === "alone") {
      if (eq >= 0) refuse(nameOf(w));
    } else if (rule.form === "joined") {
      // The two-word form (`--resume <id>`) is refused: its value would be a word of its own. The
      // whole word (name, "=" and value) is at most ARG_STRLEN_MAX bytes, as one argv word of exec.
      if (eq < 0 || !rule.ok(w.slice(eq + 1)) || Buffer.byteLength(w, "utf8") > ARG_STRLEN_MAX) refuse(nameOf(w));
    } else {
      if (eq >= 0 || i + 1 >= args.length || !rule.ok(args[i + 1])) refuse(nameOf(w));
      i++;
    }
  }
}

export function helperLaunchOf(rec: AgentRecord, host: LaunchHost, bin: string, args: string[]): HelperLaunch {
  if (pick(rec).id !== "claude") return { verb: host === "terminal" ? "spawn" : "hspawn", command: bin, args };
  const own = ownClonePath(rec);
  if (oneSignInMode().active) {
    checkClaudeArgs(args, host);
    return { verb: host === "terminal" ? "spawn-claude" : "hspawn-claude", clone: own, args };
  }
  if (host === "terminal") return { verb: "spawn", ...onboardedLaunch(bin, args, own ?? undefined, consoleHomeDir(rec)) };
  const stream = [...STREAM_FLAGS, ...args];
  if (own === null) return { verb: "hspawn", command: bin, args: stream };
  return { verb: "hspawn", ...onboardedLaunch(bin, stream, own) };
}
