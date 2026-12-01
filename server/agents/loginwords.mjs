// server/agents/loginwords.mjs — the words of Claude Code for a login that is signed out. One
// list for the console (stopwhy.ts: why an agent stopped) and for the cron runner
// (bin/lib/cron-failure.mjs: why a Recurring task's run failed). Plain JS with no imports: the
// runner starts with a bare node.
//
// The words come from the error reference of Claude Code (code.claude.com/docs/en/errors,
// "Authentication errors"): "Not logged in · Please run /login", "OAuth token revoked · Please run
// /login", "Login expired · Please run /login", "Please run /login · API Error: 401 …",
// "Authentication required · Sign in again to continue". `claude -p` says "Failed to
// authenticate: OAuth token revoked. Please log in again or contact your administrator."
// Only these: an error of the network, of the server or of an API key is not a signed-out login.
export const LOGIN_RE = /please run \/login|OAuth token revoked|please log in again|\bnot logged in\b|\blogin expired\b|sign in again to continue/i;

// Exit code of the helper's Claude verbs when the account has no Claude sign-in (one sign-in mode,
// server/agents/onesignin.ts). It counts only while the mode is active.
export const NO_SIGN_IN_EXIT = 78;
/** @param {number | null | undefined} code @param {boolean} active */
export function noSignInExit(code, active) { return active === true && code === NO_SIGN_IN_EXIT; }

// The lines of the helper's Claude verbs for that exit (stderr, `choibot-agent-exec: <reason>`). A
// launch inside dtach prints one and exits 78, but the dtach client then ends with code 0: the line
// is the only sign (server/agents/terminal.ts).
export const NO_SIGN_IN_LINES = ["no Claude sign-in for this account", "the Claude sign-in of this account cannot be read"];
const HELPER_PREFIX = "choibot-agent-exec: ";
// CSI, OSC (to BEL or ST) and the two-char escapes.
const ANSI_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * True when a whole line of `tail` is one of NO_SIGN_IN_LINES: colour codes removed, trimmed, and
 * one `choibot-agent-exec: ` prefix removed. `\r\n`, `\n` and a lone `\r` end a line. Text that only
 * holds the line (an `echo` of it) is not the sign.
 * @param {string} tail
 * @returns {boolean}
 */
export function noSignInLine(tail) {
  for (const raw of String(tail ?? "").split(/\r\n|\n|\r/)) {
    let line = raw.replace(ANSI_RE, "").trim();
    if (line.startsWith(HELPER_PREFIX)) line = line.slice(HELPER_PREFIX.length).trim();
    if (NO_SIGN_IN_LINES.includes(line)) return true;
  }
  return false;
}
