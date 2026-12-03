import { AGENT_TOKEN_HEADER } from "../chief/auth.js";
import { envKey } from "../names.mjs";

// Per-agent Claude Code hook settings: each event POSTs its JSON stdin payload
// to our token-gated endpoint. Verified payload shape (probed on the box):
//   SessionStart:     { session_id, cwd, hook_event_name, source }
//   UserPromptSubmit: { session_id, cwd, hook_event_name, prompt }
//   Stop:             { session_id, cwd, hook_event_name, last_assistant_message, ... }
function hookCommand(agentId: string, token: string, port: number): string {
  const url = `http://127.0.0.1:${port}/api/agents/${agentId}/hook?token=${token}`;
  // --data-binary @- streams the stdin payload (the hook JSON) as the request body.
  return `curl -s -X POST "${url}" -H "content-type: application/json" --data-binary @- >/dev/null 2>&1 || true`;
}

// A lead's second SessionStart command: its work list. Its stdout is NOT redirected: Claude Code
// adds the stdout of a SessionStart hook to the session. Claude Code also keeps the text of a hook
// command that prints in the session's transcript, so this text holds no token: the shell reads the
// lead's own pass from the session's env (CHOIBOT_AGENT_PASS / CHOIBOT_AGENT_PASS, chief/paths.ts
// agentIdentityEnv) when it runs, and curl sends it in a header. A failed call (403, 404, console
// down, no pass in the env) prints nothing.
export function workCommand(agentId: string, port: number): string {
  const url = `http://127.0.0.1:${port}/api/agents/${agentId}/work-context`;
  const pass = `"${AGENT_TOKEN_HEADER}: \${${envKey("AGENT_PASS")}}"`;
  return `curl -sf --max-time 5 -X POST "${url}" -H "content-type: application/json" -H ${pass} --data-binary @- 2>/dev/null || true`;
}

export function buildHookSettings(opts: { agentId: string; token: string; port: number; lead?: boolean }) {
  const c = hookCommand(opts.agentId, opts.token, opts.port);
  const entry = [{ hooks: [{ type: "command" as const, command: c }] }];
  const start = opts.lead === true
    ? [{ hooks: [{ type: "command" as const, command: c }, { type: "command" as const, command: workCommand(opts.agentId, opts.port) }] }]
    : entry;
  // SessionStart only captures the session id (the process launching is not
  // "running"). UserPromptSubmit is what flips us to running — the moment a
  // prompt is actually sent. Stop/Notification bring us back to idle.
  return { hooks: { SessionStart: start, UserPromptSubmit: entry, Stop: entry, SubagentStart: entry, SubagentStop: entry, Notification: entry } };
}

// Session ids are used as path segments downstream (transcript lookup in
// recovery.ts, the tasks dir in the /tasks route), so only a plain
// filename-shaped id may be persisted — anything else is dropped here, at
// the single write site. Never a leading "-" either: the id goes into an argv (--resume=<id>).
const SESSION_ID_RE = /^(?!\.+$)(?!-)[\w.-]+$/; // filename-shaped, never "." / "..", never "-…"

// The same check for a reader that builds a path from a stored id (the thread
// reader): a record written before this guard may hold anything.
export function isSessionId(v: unknown): v is string {
  return typeof v === "string" && v.length <= 128 && SESSION_ID_RE.test(v);
}

export function hookToStatus(
  payload: { hook_event_name?: string; session_id?: string; source?: string },
): { status?: "running" | "idle"; sessionId?: string } {
  const raw = payload.session_id;
  const sessionId = raw && SESSION_ID_RE.test(raw) ? raw : undefined;
  switch (payload.hook_event_name) {
    // Fires when the claude process launches, before any prompt — capture the
    // session id but do NOT mark running; the agent stays idle until a prompt lands.
    case "SessionStart": return { ...(sessionId ? { sessionId } : {}) };
    case "UserPromptSubmit": return { status: "running", ...(sessionId ? { sessionId } : {}) };
    case "Stop":
    case "Notification": return { status: "idle", ...(sessionId ? { sessionId } : {}) };
    default: return {};
  }
}
