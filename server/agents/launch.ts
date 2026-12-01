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
//     gives only Claude's args, and only the words of the helper's flag list (piece H spec, section 2);
//   - Codex and every other runtime: its binary and args as they are, under the plain verb.
import { consoleHomeDir } from "../chief/homes.js";
import type { AgentRecord } from "./store.js";
import { oneSignInMode } from "./onesignin.js";
import { pick } from "./runtimes/index.js";
import { ownClonePath } from "./agentclone.js";
import { onboardedLaunch } from "./runtimes/claude-trust.js";

export type LaunchHost = "terminal" | "stream";
export type HelperLaunch =
  | { verb: "spawn" | "hspawn"; command: string; args: string[] }
  | { verb: "spawn-claude" | "hspawn-claude"; clone: string | null; args: string[] };

// The flags of a message stream (measured with claude 2.1.332; headless/host.ts reads this form).
export const STREAM_FLAGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--replay-user-messages"];

// The flags of the Claude verbs, each at most once, with the value each takes: "" = none, "*" = any
// value, else only that value. `hspawn-claude` also takes --disallowedTools.
const BOTH: [string, string][] = [
  ["--dangerously-skip-permissions", ""],
  ["--model", "*"], ["--effort", "*"], ["--resume", "*"], ["--settings", "*"], ["--append-system-prompt", "*"],
  ["--system-prompt-snapshot", "off"], ["--setting-sources", "user"],
];
const CLAUDE_FLAGS: Record<LaunchHost, ReadonlyMap<string, string>> = {
  terminal: new Map(BOTH),
  stream: new Map([...BOTH, ["--disallowedTools", "*"]]),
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

// Throws at the first word that the Claude verb of `host` refuses. `spawn-claude` takes one last
// prompt text; `hspawn-claude` none (its first message goes by `hsend`).
function checkClaudeArgs(args: readonly string[], host: LaunchHost): void {
  const refuse = (w: string): never => { throw new Error(`not a flag of the Claude verbs: ${nameOf(w)}`); };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (!w.startsWith("-")) {
      if (host === "terminal" && w !== "" && i === args.length - 1) return;
      refuse(w);
    }
    const value = CLAUDE_FLAGS[host].get(w);
    if (value === undefined || seen.has(w)) refuse(w);
    seen.add(w);
    if (value === "") continue;
    if (i + 1 >= args.length || (value !== "*" && args[i + 1] !== value)) refuse(w);
    // A value is never the next flag (`--model --bare`); a system prompt text may start with "-".
    if (value === "*" && w !== "--append-system-prompt" && args[i + 1].startsWith("-")) refuse(w);
    i++;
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
