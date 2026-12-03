// server/agents/runtimes/claude-commands.ts — the names of the Claude CLI commands, at every
// level. An interactive `claude` whose one positional word is a command name runs that command
// and starts no session, also after "--" (in the interactive path the parser registers the
// commands and dispatches its first operand; only print mode, -p, takes the word as a prompt).
// So the console (buildClaudeArgs) and the root helper (spawn-claude in deploy/choibot-agent-exec)
// refuse each prompt of the form of a command name (claudePromptProblem below: a rule, so a name
// of a later version is refused too). This list only gives the more exact message; the helper's
// CLAUDE_COMMANDS array holds the same names (a test holds both equal). The list: the commands of
// claude 2.1.332 at each level, plus migrate-installer of older ones.
export const CLAUDE_COMMANDS: readonly string[] = Object.freeze([
  "add", "add-from-claude-desktop", "add-json", "agents", "auth", "auto-mode", "clear", "config",
  "configure", "critique", "defaults", "design-login", "details", "disable", "doctor",
  "edit-chrome-settings", "edit-hook", "edit-memory-settings", "edit-permission-rules",
  "edit-sandbox-settings", "edit-skill-overrides", "enable", "eval", "gateway", "get", "import",
  "import-conversations", "init", "install", "kill", "list", "login", "logout", "marketplace",
  "mcp", "migrate-installer", "plugin", "plugins", "project", "prune", "purge", "rc",
  "remote-control", "remove", "reset", "reset-project-choices", "restore-set-aside", "sandbox",
  "serve", "setup", "setup-token", "show", "status", "tag", "test", "ultrareview", "uninstall",
  "update", "upgrade", "validate", "workspace-trust", "worktree-hook", "xaa"
]);

export const CLAUDE_COMMAND_PROMPT = "the prompt is the name of a Claude command";

// The forms of a prompt that an interactive claude can take as something other than the first
// user turn (lead decisions on the review of piece H, 2026-11-30). The console (buildClaudeArgs;
// spawnAgent before any side effect) and the root helper (spawn-claude: PROMPT_WORD_RE,
// PROMPT_URL_RE, which a test holds equal to these) refuse a prompt whose text, trimmed of white
// space:
//  - is one plain word of small letters, digits and "-" (CLAUDE_WORD_RE): the form of each Claude
//    command name, of this version and of a later one (a rule, not a list: the list above gives
//    only the more exact message);
//  - starts with an address of the form scheme:// (CLAUDE_URL_RE): claude can take such a word
//    as the address of a session to connect to, and then takes another start path;
//  - starts with "-": claude looks for some option words in its whole argv, also after "--".
// The prompt goes after "--" as a second wall: the option scans of claude stop there.
export const CLAUDE_WORD_RE = /^[a-z][a-z0-9-]*$/;
export const CLAUDE_URL_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

export const CLAUDE_WORD_PROMPT = "the prompt is one word of the form of a Claude command";
export const CLAUDE_URL_PROMPT = "the prompt starts with an address (scheme://)";
export const CLAUDE_DASH_PROMPT = "the prompt starts with a hyphen";

// The one line that the user sees at the place of the action (spawnAgent answers 400 with it).
export const CLAUDE_WORD_LINE = "Write more than one word. One small word can start a Claude command.";
export const CLAUDE_URL_LINE = "Do not start with an address such as name://. Claude can read it as an address to connect to.";
export const CLAUDE_DASH_LINE = "Do not start with -. Claude can read it as an option.";

export type PromptProblem = { reason: string; line: string };

// The text rule of a Claude argv word (the prompt after "--", the text of --append-system-prompt):
// the root helper's text_ok (deploy/choibot-agent-exec, under LC_ALL=C, so it counts bytes and its
// [[:cntrl:]] is 0x00-0x1f and 0x7f only). No C0 control character and no DEL, except LF and TAB;
// at most CLAUDE_TEXT_MAX bytes in UTF-8 (one argv word: Linux MAX_ARG_STRLEN, 131072 with its
// NUL). A C1 character (U+0080-U+009F) has no byte below 0x80 in UTF-8, so the helper takes it,
// and this rule does too. The one home of the rule: launch.ts (the pre-check of the Claude verbs),
// buildClaudeArgs and the start entries (spawn.ts, closed.ts, api.ts, recovery.ts) use it.
export const CLAUDE_TEXT_MAX = 131071;
const TEXT_CNTRL = /[\x00-\x08\x0b-\x1f\x7f]/;
const TEXT_CNTRL_ALL = /[\x00-\x08\x0b-\x1f\x7f]/g;

export const CLAUDE_CNTRL_TEXT = "the text holds a control character other than LF and TAB";
export const CLAUDE_LONG_TEXT = `the text is longer than ${CLAUDE_TEXT_MAX} bytes`;
export const CLAUDE_CNTRL_LINE = "Remove the control characters (such as colour codes) from the text. A Claude start cannot take them.";
export const CLAUDE_LONG_LINE = "Make the text shorter. A Claude start takes at most 128 KB of text.";

export function claudeTextOk(t: string): boolean {
  return !TEXT_CNTRL.test(t) && Buffer.byteLength(t, "utf8") <= CLAUDE_TEXT_MAX;
}

// Why a terminal Claude start cannot take this prompt as its argv word, or null. A prompt of white
// space only is no prompt (buildClaudeArgs puts no word for it): null, as claudePromptProblem.
export function claudeTextProblem(prompt: string): PromptProblem | null {
  if (!prompt.trim()) return null;
  if (TEXT_CNTRL.test(prompt)) return { reason: CLAUDE_CNTRL_TEXT, line: CLAUDE_CNTRL_LINE };
  if (Buffer.byteLength(prompt, "utf8") > CLAUDE_TEXT_MAX) return { reason: CLAUDE_LONG_TEXT, line: CLAUDE_LONG_LINE };
  return null;
}

// The first problem of a prompt for a terminal Claude start, in the helper's order (text_ok, then
// not_command): the text rule, then the forms of claudePromptProblem. Null: it can go after "--".
export function claudeStartProblem(prompt: string): PromptProblem | null {
  return claudeTextProblem(prompt) ?? claudePromptProblem(prompt);
}

// A console-made text (the system prompt: rules, role prompts, chief files) with each control
// character that the text rule refuses replaced by a space. LF and TAB stay. A start never fails on
// a rule text (buildClaudeArgs; chief/brain/prompt.ts renderRules).
export function claudeSafeText(t: string): string {
  return t.replace(TEXT_CNTRL_ALL, " ");
}

// True when the prompt, trimmed, is a command name (an exact, case-sensitive match, as the
// parser matches).
export function isClaudeCommand(prompt: string): boolean {
  return CLAUDE_COMMANDS.includes(prompt.trim());
}

// Why an interactive claude must not get this prompt (the helper's words, and the user's line),
// or null. A prompt of white space only is no prompt (null).
export function claudePromptProblem(prompt: string): PromptProblem | null {
  const t = prompt.trim();
  if (!t) return null;
  if (CLAUDE_WORD_RE.test(t)) return { reason: isClaudeCommand(t) ? CLAUDE_COMMAND_PROMPT : CLAUDE_WORD_PROMPT, line: CLAUDE_WORD_LINE };
  if (CLAUDE_URL_RE.test(t)) return { reason: CLAUDE_URL_PROMPT, line: CLAUDE_URL_LINE };
  if (t.startsWith("-")) return { reason: CLAUDE_DASH_PROMPT, line: CLAUDE_DASH_LINE };
  return null;
}
