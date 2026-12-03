// server/agents/composer.ts — the composer under each agent terminal
// (spec 2026-11-05-agent-composer). The browser queues what the user writes
// and POSTs one message at a time; this route types it into the agent's PTY
// the same way Telegram replies do (one bracketed paste, then Enter), but only
// once the agent's TUI can take it, and never twice for the same msgId.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { pasteOf, typeIntoAgentWhy, withTypingLock, type ReplyTerminals } from "../issues/reply.js";
import type { CaptureLine } from "../chief/brain/capture.js";
import { hostOf, TOO_LARGE_TEXT } from "./host.js";
import type { AgentRecord } from "./store.js";
import type { ResumeClosedResult } from "./closed.js";

export const MAX_TEXT = 32_000;
// The page's one line when a line is kept for the start of a worker that waits for a login.
export const KEPT_HINT = "Kept: it goes in when the worker starts (it waits for a Claude login).";
export const DEDUP_KEEP = 200;
const MSG_ID_RE = /^[\w-]{8,64}$/;

export type GateTerminals = ReplyTerminals;

export type ComposerDeps = {
  terminals: GateTerminals;
  agentExists: (id: string) => Promise<boolean>;
  // The agent works on a turn now: a line typed into it goes into its wait
  // line. The answer then has `busy`, and the thread says "Waits" at once,
  // before the session file does.
  isBusy?: (id: string) => Promise<boolean>;
  // A closed agent whose session is stopped: resume it with `text` as its
  // first turn, as a Telegram reply does (agents/closed.ts). True when it did.
  // "kept": a closed worker that waits for a login keeps the line for its start (closed.ts).
  // "starting": it started with no prompt (closed.ts); the line goes in as into any agent that starts.
  // { refused }: no Claude start can take the line (closed.ts): 400 with the user's line.
  resumeClosed?: (agentId: string, text: string) => Promise<ResumeClosedResult>;
  // The fleet master's inbox tracker (server/master/draft.ts): fed with the
  // bytes we type, before the paste, as web input is.
  onTyped?: (agentId: string, data: string) => void;
  // A line of the composer route (`input`) was typed, or resumed a closed
  // agent: the user wrote to this agent (the master's quiet policy,
  // server/master/quiet.ts). Never for `inputInternal` (a queue answer, a
  // reminder): the console typed those.
  onUserLine?: (agentId: string) => void;
  sleep?: (ms: number) => Promise<void>;
  // The start of this agent comes (index.ts: leadStartComes of its record): a line that finds no
  // live agent waits for it ("starting"), not "not-live".
  startComes?: (id: string) => Promise<boolean>;
};

// A lead with no terminal that is not stopped, not in error and not closed: the boot (or its
// move) starts it, so a line before it is up waits for the start (M3).
export function leadStartComes(rec: AgentRecord | null): boolean {
  return !!rec && rec.kind === "lead" && rec.host === "headless" && rec.closedAt === undefined
    && rec.removedAt === undefined && rec.status !== "done" && rec.status !== "error";
}

export type InputResult =
  | { code: 200; body: { delivered: true; duplicate?: true; busy?: true } }
  // A closed worker that waits for a login: the line waits in its first task (closed.ts).
  | { code: 200; body: { kept: true; hint: string } }
  | { code: 400; body: { error: string } }
  | { code: 404; body: { reason: "agent-gone" } }
  // `dialog`: the line waits because Claude asks a question on the agent's screen (the reason
  // stays "starting" for the callers that try again on it; the page says the true cause).
  | { code: 409; body: { reason: "not-live" | "starting" | "busy"; dialog?: true } }
  // A headless worker's limit (host.ts TooLarge); not reached below MAX_TEXT chars.
  | { code: 413; body: { reason: "too-large"; error: string } };

// The reminder deliverer's options (the queue Deliverer passes none):
// noResume — a stopped closed agent is not-live (the reminder deliverer
// resumes a closed agent itself, with the line as its first turn); hold —
// asked inside the typing lock, on a live and ready PTY, just before the
// paste: true answers 409 busy and types nothing.
export type InternalOpts = { noResume?: boolean; hold?: () => Promise<boolean> };

export class ComposerGate {
  // Delivered msgIds per agent, oldest first, at most DEDUP_KEEP.
  private delivered = new Map<string, string[]>();

  constructor(private d: ComposerDeps) {}

  private seen(id: string, msgId: string): boolean {
    return this.delivered.get(id)?.includes(msgId) ?? false;
  }

  private remember(id: string, msgId: string): void {
    const list = this.delivered.get(id) ?? [];
    list.push(msgId);
    if (list.length > DEDUP_KEEP) list.splice(0, list.length - DEDUP_KEEP);
    this.delivered.set(id, list);
  }

  // No live agent: "starting" when its start comes (startComes), else "not-live".
  private async notLive(id: string): Promise<InputResult> {
    const comes = (await this.d.startComes?.(id).catch(() => false)) === true;
    return { code: 409, body: { reason: comes ? "starting" : "not-live" } };
  }

  // The agent cannot take a line now because it starts: the 409 "starting" of a line, asked with no
  // line typed (a screen that is not ready, or no agent yet whose start comes). The first mission
  // reads it (setup/mission.ts): a lead that starts has not lost the line.
  async starting(id: string): Promise<boolean> {
    const t = hostOf(id) ?? this.d.terminals;
    if (t.has(id)) return !t.inputReady(id);
    if (await t.hasSession(id)) return false;
    return (await this.d.startComes?.(id).catch(() => false)) === true;
  }

  async input(id: string, body: unknown): Promise<InputResult> {
    return this.deliver(id, body, {}, true);
  }

  // The queue Deliverer's door (spec §5.4 step 3): the same gate as `input`.
  // The user-line capture lives in the route, which never calls this.
  async inputInternal(id: string, o: { msgId: string; text: string }, opts: InternalOpts = {}): Promise<InputResult> {
    return this.deliver(id, o, opts);
  }

  private async deliver(id: string, body: unknown, opts: InternalOpts = {}, fromUser = false): Promise<InputResult> {
    const { msgId, text } = (body ?? {}) as { msgId?: unknown; text?: unknown };
    if (typeof msgId !== "string" || !MSG_ID_RE.test(msgId)) return { code: 400, body: { error: "bad msgId" } };
    if (typeof text !== "string" || !text.trim()) return { code: 400, body: { error: "empty text" } };
    if (text.length > MAX_TEXT) return { code: 400, body: { error: `text over ${MAX_TEXT} chars` } };
    if (!(await this.d.agentExists(id))) return { code: 404, body: { reason: "agent-gone" } };
    // Dedup, liveness, readiness and typing are one critical section, shared
    // with every other writer of this PTY. A second request with the same
    // msgId waits here and then sees the first one's result.
    return withTypingLock(id, async (): Promise<InputResult> => {
      if (this.seen(id, msgId)) return { code: 200, body: { delivered: true, duplicate: true } };
      // A host that logs its lines has this one already: the page sends it again after a console
      // restart (`delivered` is in memory only). The same answer, so nothing is captured twice.
      const host = hostOf(id);
      if (host?.hasLine?.(id, msgId)) {
        this.remember(id, msgId);
        return { code: 200, body: { delivered: true, duplicate: true } };
      }
      const t = host ?? this.d.terminals;
      const attached = t.has(id);
      if (!attached && !(await t.hasSession(id))) {
        const resumed = opts.noResume ? false : await this.d.resumeClosed?.(id, text);
        // The page keeps the line and sends it again with the same msgId: it is typed in below
        // when the screen is ready, one time.
        if (resumed === "starting") return { code: 409, body: { reason: "starting" } };
        if (typeof resumed === "object") return { code: 400, body: { error: resumed.refused } };
        if (resumed) {
          if (fromUser) this.d.onUserLine?.(id);
          this.remember(id, msgId);
          // A closed worker that waits for a login (closed.ts): the line is kept for its start.
          if (resumed === "kept") return { code: 200, body: { kept: true, hint: KEPT_HINT } };
          return { code: 200, body: { delivered: true } };
        }
        return this.notLive(id);
      }
      // A session not attached here survived a server restart: its TUI is up
      // (typeIntoAgent reattaches it). One spawned here must have turned on
      // bracketed paste first, or a multi-line prompt would arrive as keys.
      // Not ready because Claude asks a question at its start (the folder trust dialog comes
      // before the input box): the page then says the true cause.
      if (attached && !t.inputReady(id)) {
        const dialog = t.dialogOn ? await t.dialogOn(id).catch(() => false) : false;
        return { code: 409, body: { reason: "starting", ...(dialog ? { dialog: true as const } : {}) } };
      }
      if (opts.hold && (await opts.hold())) return { code: 409, body: { reason: "busy" } };
      // Asked before the paste: the line itself starts a turn of an idle agent.
      const busy = fromUser && (await this.d.isBusy?.(id).catch(() => false)) === true;
      this.d.onTyped?.(id, pasteOf(text) + "\r");
      const typed = await typeIntoAgentWhy(this.d.terminals, id, text, this.d.sleep, { msgId });
      // A dialog of Claude is on its screen: the line would answer it. As a TUI that is not ready.
      if (typed === "dialog") return { code: 409, body: { reason: "starting", dialog: true } };
      if (typed === "too-large") return { code: 413, body: { reason: "too-large", error: TOO_LARGE_TEXT } };
      if (typed !== "sent") return this.notLive(id);
      if (fromUser) this.d.onUserLine?.(id);
      this.remember(id, msgId);
      return { code: 200, body: { delivered: true, ...(busy ? { busy: true as const } : {}) } };
    });
  }
}

// The chief's capture of composer lines (spec §6.2 source 2). index.ts passes
// it only while the chief is active.
export type ComposerCapture = {
  isUser(req: FastifyRequest): Promise<boolean>;
  // From the agent record: kind (fleet master → master-tab), prUrl, repo.
  lineFor(agentId: string): Promise<{ via: "composer" | "master-tab"; prUrl?: string; repo?: string }>;
  capture(line: CaptureLine): Promise<{ hint?: string }>;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// A delivered line of a USER caller, after its PTY write and outside the
// typing lock. Best effort: any error is logged and the line keeps its 200.
// The capture is awaited (a decision line and, for `rule:`, the rule add) so a
// duplicate rule's hint can go in the body; it never waits on Telegram.
async function captureLine(c: ComposerCapture, req: FastifyRequest, agentId: string, text: string): Promise<string | undefined> {
  try {
    if (!(await c.isUser(req))) return undefined;
    const line = await c.lineFor(agentId);
    return (await c.capture({ text, agentId, ...line })).hint;
  } catch (e) {
    console.warn(`[composer] capture for ${agentId} failed:`, errText(e));
    return undefined;
  }
}

export function registerComposerApi(app: FastifyInstance, gate: ComposerGate, capture?: ComposerCapture): void {
  app.post("/api/agents/:id/input", { bodyLimit: 256 * 1024 }, async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const r = await gate.input(id, req.body);
    // Only a delivered, non-duplicate line is captured (plan ambiguity 14).
    // A line kept for the start of a waiting worker is the user's line too; its own hint stays.
    if (!capture || r.code !== 200 || ("duplicate" in r.body && r.body.duplicate)) return reply.code(r.code).send(r.body);
    const hint = await captureLine(capture, req, id, (req.body as { text: string }).text);
    return reply.code(r.code).send(hint && !("kept" in r.body) ? { ...r.body, hint } : r.body);
  });
}
