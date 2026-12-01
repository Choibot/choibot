// server/agents/exit.ts
// The TerminalManager onExit handler of index.ts: a PTY exit → the terminal is
// forgotten by the manager; reflect it as status + persist. One rule on top of
// today's: an id in `relaunching` is a PTY a chief relaunch killed on purpose
// (spec §5.2), so it gets no `done` patch and no `agent-status` event (no
// Telegram "finished", no digest line). The handler only reads the set;
// relaunchForChief owns adding and removing ids.
//
// One sign-in (piece S): while it is active, a Claude agent whose launch finds no sign-in token
// ends with exit 78, from the terminal host (terminal.ts) or the stream host alike. That is a
// quiet hold, never an error: the record is "done" (a worker also waits for the sign-in:
// waitsLogin.signin), the event says `quiet` (no "error", no "Needs you"), then onHold. A killed
// PTY is today's stop ("done"), also with code 78: never a hold (ruling R8).
import type { EventHub } from "../events.js";
import type { AgentRecord, SessionStore } from "./store.js";
import { NO_SIGN_IN_EXIT, noSignInExit } from "./loginwords.mjs";
import { accountOfAgent } from "./claudehold.js";

// The hold of a worker: it waits for the sign-in (agents/api.ts startWaiting). The task: a terminal
// worker keeps it in its record (store.ts firstPrompt); `held` keeps the task of the start that
// never began (a headless worker keeps no firstPrompt).
const WORKER_HOLD: NonNullable<AgentRecord["waitsLogin"]> = { until: null, prompt: "", signin: true };

// The exit handler, and `held`: the hold of a start that never began (headless/wiring.ts: the
// helper's 78 before any start), at once and with the task of that start kept for a worker. `held`
// does not skip an id in `relaunching`: no kill of a relaunch made it, the new start found no
// sign-in. Its callers do no status step after it (they return "waits").
export type AgentExitHandler = ((id: string, code: number, killed: boolean) => void) & {
  held: (id: string, prompt: string) => void;
};

export function agentExitHandler(d: {
  // Getter: index.ts assigns `services` after `new TerminalManager`.
  // Exits never fire before it is set (no PTY is spawned until a route hits).
  services: () => { handleExit(id: string, code: number, killed: boolean): boolean };
  store: Pick<SessionStore, "patch">;
  hub: Pick<EventHub, "emitEvent">;
  relaunching: ReadonlySet<string>;
  // The ids that the console ends on purpose and in silence ("Sign out" of a login, agents/api.ts
  // adds them before the kill): their record is "done", and the event says `quiet`. The handler
  // takes each id out of the set.
  quiet?: Set<string>;
  // The ids that strong protection stops (a lead with a role or a role worker: recovery.ts
  // refuseRoleAgent adds them before the kill, and the record holds the reason): their record is
  // "error", and the event says `quiet` (no "finished" message). The handler takes each id out.
  refused?: Set<string>;
  // The one sign-in: whether it is active now, whether `id` is a Claude agent, and what runs after
  // a hold (claudehold.ts holdStarter). `claude` is a Promise only when the id is not known yet (a
  // new agent whose status load has not ended): the exit then waits for that one read.
  noSignIn?: { active: () => boolean; claude: (id: string) => boolean | Promise<boolean>; onHold: (id: string) => void };
}): AgentExitHandler {
  const warn = (id: string, what: string, e: unknown) =>
    console.warn(`[exit] ${id} ${what}:`, e instanceof Error ? e.message : e);
  // A throw here would end the PTY's exit callback, and index.ts exits on those: a failed check
  // is today's rule, with one line.
  const holds = (id: string, code: number): boolean | Promise<boolean> => {
    const n = d.noSignIn;
    if (!n || code !== NO_SIGN_IN_EXIT) return false;
    try {
      if (!noSignInExit(code, n.active())) return false;
      const c = n.claude(id);
      if (typeof c === "boolean") return c;
      return Promise.resolve(c).then((v) => v === true, (e) => { warn(id, "exit 78 check failed", e); return false; });
    } catch (e) {
      warn(id, "exit 78 check failed", e);
      return false;
    }
  };
  const hold = (id: string, prompt = ""): void => {
    const fields: Partial<AgentRecord> = accountOfAgent(id) === "agent" ? { status: "done", waitsLogin: { ...WORKER_HOLD, prompt } } : { status: "done" };
    void d.store.patch(id, fields).catch((e) => warn(id, "patch failed", e));
    d.hub.emitEvent({ type: "agent-status", agentId: id, status: "done", quiet: true });
    try { d.noSignIn?.onHold(id); } catch (e) { warn(id, "hold failed", e); }
  };
  const handler = (id: string, code: number, killed: boolean): void => {
    // A service PTY (svc:…) is managed by the ServiceManager — it owns
    // auto-restart/backoff/breaker, so don't fall through to the agent path.
    if (d.services().handleExit(id, code, killed)) return;
    if (d.relaunching.has(id)) return;
    if (d.refused?.delete(id)) {
      void d.store.patch(id, { status: "error" }).catch((e) =>
        console.warn(`[exit] ${id} patch failed:`, e instanceof Error ? e.message : e));
      d.hub.emitEvent({ type: "agent-status", agentId: id, status: "error", quiet: true });
      return;
    }
    if (d.quiet?.delete(id)) {
      void d.store.patch(id, { status: "done" }).catch((e) =>
        console.warn(`[exit] ${id} patch failed:`, e instanceof Error ? e.message : e));
      d.hub.emitEvent({ type: "agent-status", agentId: id, status: "done", quiet: true });
      return;
    }
    const today = (): void => {
      const status = killed || code === 0 ? "done" : "error";
      // Fire-and-forget, but never unhandled: a rejection would become an
      // uncaughtException, and index.ts exits on those.
      void d.store.patch(id, { status }).catch((e) =>
        console.warn(`[exit] ${id} patch failed:`, e instanceof Error ? e.message : e));
      d.hub.emitEvent({ type: "agent-status", agentId: id, status });
    };
    const h = killed ? false : holds(id, code);
    if (h === true) return hold(id);
    if (h === false) return today();
    // Exit 78 of an id that is not known yet: the hold or today's exit after its record is read.
    void h.then((yes) => (yes ? hold(id) : today())).catch((e) => warn(id, "exit failed", e));
  };
  return Object.assign(handler, { held: (id: string, prompt: string) => hold(id, prompt) });
}
