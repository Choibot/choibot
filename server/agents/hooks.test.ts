import { describe, it, expect } from "vitest";
import { AGENT_TOKEN_HEADER } from "../chief/auth.js";
import { envKey } from "../names.mjs";
import { buildHookSettings, hookToStatus, isSessionId } from "./hooks.js";

const PASS = envKey("AGENT_PASS");

describe("buildHookSettings", () => {
  it("registers SessionStart/UserPromptSubmit/Stop/SubagentStart/SubagentStop/Notification hooks that POST to the token-gated endpoint", () => {
    const s = buildHookSettings({ agentId: "a1", token: "secret", port: 3000 });
    expect(Object.keys(s.hooks).sort()).toEqual(["Notification", "SessionStart", "Stop", "SubagentStart", "SubagentStop", "UserPromptSubmit"]);
    const cmd = s.hooks.Stop[0].hooks[0].command;
    expect(cmd).toContain("127.0.0.1:3000/api/agents/a1/hook");
    expect(cmd).toContain("token=secret");
    expect(cmd).toContain("curl");
    expect(cmd).toContain("@-"); // pipes stdin payload as the body
  });
});

describe("buildHookSettings for a lead", () => {
  const old = (agentId: string, token: string, port: number) => {
    const c = `curl -s -X POST "http://127.0.0.1:${port}/api/agents/${agentId}/hook?token=${token}" -H "content-type: application/json" --data-binary @- >/dev/null 2>&1 || true`;
    const entry = [{ hooks: [{ type: "command" as const, command: c }] }];
    return { hooks: { SessionStart: entry, UserPromptSubmit: entry, Stop: entry, SubagentStart: entry, SubagentStop: entry, Notification: entry } };
  };
  it("a non-lead gets the same JSON as before, byte for byte", () => {
    const o = { agentId: "a1", token: "secret", port: 3000 };
    expect(JSON.stringify(buildHookSettings(o))).toBe(JSON.stringify(old("a1", "secret", 3000)));
    expect(JSON.stringify(buildHookSettings({ ...o, lead: false }))).toBe(JSON.stringify(old("a1", "secret", 3000)));
  });
  it("a lead has two SessionStart commands; the second keeps its stdout; other events are unchanged", () => {
    const s = buildHookSettings({ agentId: "a1", token: "secret", port: 3000, lead: true });
    const o = old("a1", "secret", 3000);
    expect(s.hooks.SessionStart).toHaveLength(1);
    expect(s.hooks.SessionStart[0]!.hooks).toHaveLength(2);
    expect(s.hooks.SessionStart[0]!.hooks[0]).toEqual(o.hooks.SessionStart[0]!.hooks[0]);
    const w = s.hooks.SessionStart[0]!.hooks[1]!.command;
    expect(w).toBe(`curl -sf --max-time 5 -X POST "http://127.0.0.1:3000/api/agents/a1/work-context" -H "content-type: application/json" -H "${AGENT_TOKEN_HEADER}: \${${PASS}}" --data-binary @- 2>/dev/null || true`);
    expect(w).not.toMatch(/(?<!2)>\s*\/dev\/null/); // stdout is not redirected
    expect(JSON.stringify(s.hooks.Stop)).toBe(JSON.stringify(o.hooks.Stop));
    expect(JSON.stringify(s.hooks.SubagentStart)).toBe(JSON.stringify(o.hooks.Stop)); // the same entry as Stop
    expect(JSON.stringify(s.hooks.SubagentStop)).toBe(JSON.stringify(o.hooks.Stop));
    expect(JSON.stringify(s.hooks.UserPromptSubmit)).toBe(JSON.stringify(o.hooks.UserPromptSubmit));
    expect(JSON.stringify(s.hooks.Notification)).toBe(JSON.stringify(o.hooks.Notification));
  });
  it("the work command's text holds no token: the shell reads it from the session's env", () => {
    const token = "tok-lead-0123456789abcdef";
    const s = buildHookSettings({ agentId: "a1", token, port: 3000, lead: true });
    const w = s.hooks.SessionStart[0]!.hooks[1]!.command;
    expect(w).not.toContain(token);
    expect(w).not.toMatch(/token=/);
    expect(w).toContain(`"${AGENT_TOKEN_HEADER}: \${${PASS}}"`);
    // Only the commands that print nothing carry a token in their text.
    for (const ev of Object.values(s.hooks))
      for (const g of ev) for (const h of g.hooks) if (h.command.includes(token)) expect(h.command).toMatch(/>\/dev\/null 2>&1 \|\| true$/);
  });
});

describe("hookToStatus", () => {
  it("SessionStart only captures the session id — a fresh session is not 'running'", () => {
    // SessionStart fires when the claude process launches, before any prompt.
    // It must NOT mark the agent running; it only carries the session id.
    expect(hookToStatus({ hook_event_name: "SessionStart", session_id: "sess-1", source: "startup" }))
      .toEqual({ sessionId: "sess-1" });
  });
  it("UserPromptSubmit marks running (work has started)", () => {
    expect(hookToStatus({ hook_event_name: "UserPromptSubmit", session_id: "sess-1" }))
      .toEqual({ status: "running", sessionId: "sess-1" });
  });
  it("Stop marks idle (waiting on you)", () => {
    expect(hookToStatus({ hook_event_name: "Stop", session_id: "sess-1" }))
      .toEqual({ status: "idle", sessionId: "sess-1" });
  });
  it("Notification marks idle", () => {
    expect(hookToStatus({ hook_event_name: "Notification", session_id: "sess-1" }))
      .toEqual({ status: "idle", sessionId: "sess-1" });
  });
  it("unknown event yields nothing actionable", () => {
    expect(hookToStatus({ hook_event_name: "PreToolUse" })).toEqual({});
  });
});

describe("hookToStatus session-id validation", () => {
  it("drops session ids that are not plain filename-shaped (path-segment safety)", () => {
    expect(hookToStatus({ hook_event_name: "SessionStart", session_id: "../../etc" })).toEqual({});
    expect(hookToStatus({ hook_event_name: "UserPromptSubmit", session_id: "a/b" }))
      .toEqual({ status: "running" });
    expect(hookToStatus({ hook_event_name: "Stop", session_id: "" })).toEqual({ status: "idle" });
    expect(hookToStatus({ hook_event_name: "SessionStart", session_id: ".." })).toEqual({});
    expect(hookToStatus({ hook_event_name: "SessionStart", session_id: "." })).toEqual({});
  });
  it("drops a session id that starts with \"-\" (the id goes into an argv as --resume=<id>), also for a reader of a stored id", () => {
    for (const id of ["-", "--handle-uri", "-a3d5edfd-3bcf-438f-acc7-15f4da72da81"]) {
      expect(hookToStatus({ hook_event_name: "SessionStart", session_id: id })).toEqual({});
      expect(hookToStatus({ hook_event_name: "Stop", session_id: id })).toEqual({ status: "idle" });
      expect(isSessionId(id)).toBe(false);
    }
    expect(isSessionId("a-b")).toBe(true);
  });
  it("keeps normal uuid-shaped ids", () => {
    expect(hookToStatus({ hook_event_name: "SessionStart", session_id: "a3d5edfd-3bcf-438f-acc7-15f4da72da81" }))
      .toEqual({ sessionId: "a3d5edfd-3bcf-438f-acc7-15f4da72da81" });
  });
});
