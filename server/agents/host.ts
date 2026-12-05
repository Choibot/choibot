// server/agents/host.ts — the seam of HOW the console holds an agent's program.
//
// AgentRuntime (runtimes/types.ts) says WHICH program runs (claude, codex). A host says how the
// console holds it. Today every agent has one host: the terminal (terminal.ts: dtach and
// node-pty), through the TerminalManager calls that the agent paths make. Another host (the
// headless workers: `claude -p` with a message stream, no terminal) registers here at boot. Then
// these paths ask it, for an agent that it owns, in the place of the terminal:
//   the send of a line (issues/reply.ts typeIntoAgentWhy), the composer's gate (composer.ts),
//   the sweep (sweep.ts), resume and the login switch (recovery.ts), stop, resume, the go-on
//   after a move, the model change, the sign-out stop, merge, discard, delete and close (api.ts),
//   and the live checks of a closed agent's resume, of the reminders and of the boot (index.ts).
// With no host registered, hostOf() answers null, and each path calls the terminal as before.
import type { TypeResult } from "../issues/reply.js";

export interface AgentHost {
  // True when this host holds the agent's program. Synchronous: a path asks it before each call.
  owns(id: string): boolean;
  // The questions of TerminalManager, for an agent that this host owns.
  has(id: string): boolean;                  // a live program that the console holds now
  hasSession(id: string): Promise<boolean>;  // a program that lives on, that reattach can take back
  reattach(id: string): Promise<boolean>;    // take it back after a console restart; true when it did
  inputReady(id: string): boolean;           // the program can take a line now
  dialogOn?(id: string): Promise<boolean>;   // a host that shows no screen has none
  // The end of the current turn, in the place of the terminal's Esc (the pane's Interrupt). True
  // when it was written to a live program. Never rejects.
  interrupt?(id: string): Promise<boolean>;
  // Tells the running program its model (POST /api/agents/:id/model): no restart, and a turn that
  // runs goes on. Only { ok: true } says that it has the new model. Never rejects. The caller
  // writes the record: the next start takes the model from there.
  setModel?(id: string, model: string): Promise<SetModelResult>;
  kill(id: string): void;                    // end the program; no-op when it is not live
  // One line as a message of the user, in the place of the terminal's paste and Enter. The
  // caller holds withTypingLock(id, …), as for the terminal. Never rejects. msgId: the page's id
  // of the line (the composer's); a host that logs its lines adds it once.
  send(id: string, text: string, msgId?: string): Promise<HostSendResult>;
  // The host's log has this line of the page (msgId) already: send() would add nothing.
  hasLine?(id: string, msgId: string): boolean;
}

// not-live: no program runs, nothing was asked. no-answer: the program ended first, or it did not
// answer in time. refused: it said no; text: its reason as one clean line, when it gave one.
export type SetModelResult = { ok: true } | { ok: false; why: "not-live" | "no-answer" | "refused"; text?: string };

// A message above the host's limit (bytes as the host sends it): nothing was logged or written.
// The terminal has no such limit; each caller of a host's send() must handle it.
export type TooLarge = { refused: "too-large"; bytes: number; limit: number };
export type HostSendResult = Exclude<TypeResult, "dialog" | "too-large"> | TooLarge;

// The user's line for a "too-large" result (TypeResult): one size for every caller.
export const TOO_LARGE_TEXT = "The message is too long for this agent (above 1 MB). Send a shorter one.";

const hosts: AgentHost[] = [];

// Registers another host. Returns its removal (for tests).
export function addHost(h: AgentHost): () => void {
  hosts.push(h);
  return () => {
    const i = hosts.indexOf(h);
    if (i >= 0) hosts.splice(i, 1);
  };
}

// The host that owns the agent, or null: the terminal holds it.
export function hostOf(id: string): AgentHost | null {
  for (const h of hosts) if (h.owns(id)) return h;
  return null;
}

// The agent's program lives: a held one, or one that a reattach can take back. Asked of the host
// that owns it, else of the terminal (the fleet master and the Coordinator: index.ts, the
// Telegram bridge).
export async function liveOn(terminals: Pick<AgentHost, "has" | "hasSession">, id: string): Promise<boolean> {
  const t = hostOf(id) ?? terminals;
  return t.has(id) || (await t.hasSession(id));
}

// A dialog on the agent's screen. A host of no terminal shows no screen: never a dialog.
export function dialogOf(terminals: { dialogOn(id: string): Promise<boolean> }, id: string): Promise<boolean> {
  const h = hostOf(id);
  return h ? (h.dialogOn ? h.dialogOn(id) : Promise.resolve(false)) : terminals.dialogOn(id);
}
