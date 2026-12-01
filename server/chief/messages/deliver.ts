// server/chief/messages/deliver.ts — types each open message into its receiver as a
// `[msg <id> from …]` line (lines.ts), by the paths of the reminder deliverer (remind/deliver.ts):
// - a worker: ComposerGate.inputInternal with noResume and no hold, so it goes in at once (Claude
//   takes it during a turn); the gate's typing lock, msgId dedup and readiness check apply;
// - the fleet master, a lead or the Coordinator: its MasterInbox, surface-neutral, which holds
//   the line until the agent is idle (a 3 min timeout puts the message back to stored).
// A receiver that is stopped but not closed (a stop record, a wait for a login, status
// done/error, no live session, or for a persistent kind no inbox) makes the message `waiting`
// with the reason; it goes out
// when the receiver runs again. The console does not start a receiver for a message.
// 24 h after its `at` with no delivery a message is `expired`; a receiver whose record file is
// gone makes it `failed` (a record file that is there but does not read keeps it open). For both,
// an agent sender gets one notice (notDeliveredLine): not a message, with no id of its own, not
// stored, sent once on the same paths when the sender can take a line now; a notice that does not
// go out is only logged (spec, lead point 5).
// At least once: the state on disk is open (stored, delivering or waiting) before the line goes
// out and `delivered` after, so a message that a restart left open goes out again with the same id
// (the prompt says the same id twice is a repeat). The file gets a line only when the state really
// changes: stored once, delivering once (the first try), waiting when the reason changes, and the
// end (delivered, failed or expired). A try that fails keeps the state on disk; its retry is in
// memory only (retryAt), so a receiver that cannot take a line for a day adds no line.
// Order: of one sender and one receiver, a message goes out only after each earlier one of that
// pair has ended ("do X" then "stop X" never swap), also while the earlier one waits for a retry.
// A 5 s tick and each kick (after a POST) walk the open messages; two walks never run at once.
import type { ComposerGate, InputResult } from "../../agents/composer.js";
import { isPersistentKind, type AgentRecord, type SessionStore } from "../../agents/store.js";
import { BUSY_TIMEOUT_MS, InboxError, type MasterInbox } from "../../master/inbox.js";
import { canReceive } from "../access.js";
import { leadId } from "../leads/areas.js";
import { formatMsgLine, notDeliveredLine, oneLineTitle, type MsgSender } from "./lines.js";
import type { Message, MessageStore } from "./store.js";

export const TICK_MS = 5_000;
// A message with no delivery this long after its `at` expires.
export const MAX_AGE_MS = 24 * 3_600_000;
// After a worker's gate answers starting, busy or not-live (or throws, or the receiver's record
// does not read), the next try of that message waits this long.
export const RETRY_MS = 30_000;

// The reasons of a stopped receiver (the 202 note and the `waiting` state).
export const STOP_REASONS = {
  limit: "usage limit",
  model: "model not available",
  login: "waits for sign-in",
  notRunning: "not running",
} as const;

export type MessageDelivererDeps = {
  store: MessageStore;
  // load gives null on a read error too; exists tells a record file that is gone (decision 37).
  agents: Pick<SessionStore, "load" | "exists">;
  composer: Pick<ComposerGate, "inputInternal">;
  // The MasterInbox of the fleet master, a lead or the Coordinator; undefined while it has none.
  inboxFor: (id: string) => Pick<MasterInbox, "pushConsole"> | undefined;
  // A tracked PTY or a surviving session.
  isLive: (id: string) => Promise<boolean>;
  // The area is in areas.json (a lead of a removed area cannot receive).
  areaKnown: (area: string) => Promise<boolean>;
  // The sender of the header: the user, or an agent with its kind and title.
  senderOf: (from: string) => Promise<MsgSender>;
  now?: () => number;
  tickMs?: number;
  log?: (s: string) => void;
};

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// Why `rec` cannot take a message now, or null when it can. `live`: its session is up (for the
// fleet master, a lead or the Coordinator: its session is up and it has an inbox).
export function stoppedReason(rec: AgentRecord, live: boolean): string | null {
  if (rec.stop) return STOP_REASONS[rec.stop.why] ?? STOP_REASONS.notRunning;
  // A worker that waits for a login has no session yet: it cannot take a turn.
  if (rec.waitsLogin) return STOP_REASONS.login;
  if (!live || rec.status === "done" || rec.status === "error") return STOP_REASONS.notRunning;
  return null;
}

const LEAD_PREFIX = leadId("");
// The title of a receiver in a notice: its label through the one-line filter, else its id (as the
// route's note does).
const titleOf = (rec: AgentRecord | null, id: string): string => oneLineTitle(rec?.label ?? "") || id;

// What receiverNow needs: the route and the deliverer give the same deps.
export type ReceiverDeps = {
  // The inbox of the fleet master, a lead or the Coordinator; undefined while it has none.
  inboxFor: (id: string) => unknown;
  isLive: (id: string) => Promise<boolean>;
  areaKnown: (area: string) => Promise<boolean>;
};
export type ReceiverNow = { open: false } | { open: true; reason: string | null };

// Can `rec` take a message now: the one rule of the route (its 409, 202 and peers state) and the
// deliverer. open false: it never takes one (canReceive: closed, removed, or a lead of an area that
// is gone; the area is looked up first, as canReceive's ctx is sync). Else `reason` is why it is
// stopped now (stoppedReason), or null when it takes one now. The fleet master, a lead or the
// Coordinator is live only with an inbox and a live session.
export async function receiverNow(rec: AgentRecord, d: ReceiverDeps): Promise<ReceiverNow> {
  const area = rec.kind === "lead" && rec.id.startsWith(LEAD_PREFIX) ? rec.id.slice(LEAD_PREFIX.length) : undefined;
  const known = area !== undefined && (await d.areaKnown(area));
  if (!canReceive(rec, { areaKnown: (a) => known && a === area })) return { open: false };
  const live = isPersistentKind(rec.kind) ? d.inboxFor(rec.id) !== undefined && (await d.isLive(rec.id)) : await d.isLive(rec.id);
  return { open: true, reason: stoppedReason(rec, live) };
}

export class MessageDeliverer {
  private timer?: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  // A tick or a kick came while a walk ran: walk once more after it.
  private again = false;
  // Message ids whose send is out now (an inbox push can wait minutes).
  private readonly inflight = new Set<string>();
  // Message ids whose next try waits until then (RETRY_MS): the retry state, in memory only.
  private readonly retryAt = new Map<string, number>();
  // Message ids that ended in this process (delivered, failed, expired): a list read before the
  // end (an inbox push that ends while a walk holds it) never sends one again.
  private readonly ended = new Set<string>();
  private readonly now: () => number;
  private readonly log: (s: string) => void;

  constructor(private readonly d: MessageDelivererDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((s) => console.warn(s));
  }

  // A walk now (after a POST). Never throws.
  kick(): void {
    void this.tick();
  }

  // The 5 s tick. The timer does not keep the process alive. Returns stop.
  start(): () => void {
    if (!this.timer) {
      this.timer = setInterval(() => this.kick(), this.d.tickMs ?? TICK_MS);
      this.timer.unref?.();
    }
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // At boot: the first walk. A message that a restart left `delivering` may not have arrived (an
  // inbox queue is in memory); it is open, so this walk sends it again with the same id and no new
  // line. Resolves after that walk; never rejects.
  bootScan(): Promise<void> {
    return this.tick();
  }

  // One walk over the open messages; a call while one runs makes it walk once more and resolves
  // after that. Never rejects.
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      try {
        do {
          this.again = false;
          await this.walk();
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    this.running = run;
    return run;
  }

  private async walk(): Promise<void> {
    let list: Message[];
    try {
      list = await this.d.store.open();
    } catch (e) {
      this.log(`[msg] tick failed: ${errText(e)}`);
      return;
    }
    const open = new Set(list.map((m) => m.id));
    for (const id of this.retryAt.keys()) if (!open.has(id)) this.retryAt.delete(id);
    // An id that is not open any more never comes back.
    for (const id of this.ended) if (!open.has(id)) this.ended.delete(id);
    // The pairs (sender, receiver) with an earlier message that is still open: their later
    // messages wait. open() gives the messages oldest first.
    const held = new Set<string>();
    for (const m of list) {
      if (this.ended.has(m.id)) continue;
      const pair = `${m.from}\n${m.to}`;
      if (held.has(pair)) continue;
      if (!this.inflight.has(m.id)) {
        try {
          await this.deliverOne(m);
        } catch (e) {
          this.log(`[msg] ${m.id} failed: ${errText(e)}`);
        }
      }
      if (!this.ended.has(m.id)) held.add(pair);
    }
  }

  // The end of a message: its last line; a walk never picks it again.
  private async end(id: string, state: "delivered" | "failed" | "expired", reason?: string): Promise<void> {
    await this.d.store.setState(id, state, reason);
    this.ended.add(id);
    this.retryAt.delete(id);
  }

  // The one `delivering` line, before the first try (a message that is already `delivering` or
  // `waiting` keeps its line: the state on disk is open either way).
  private async starting(m: Message): Promise<void> {
    if (m.state === "stored") await this.d.store.setState(m.id, "delivering");
  }

  private async deliverOne(m: Message): Promise<void> {
    const now = this.now();
    // Never an empty body (a text that open() could not give).
    if (m.text === "") {
      this.log(`[msg] ${m.id}: the text is empty; the message failed`);
      return this.end(m.id, "failed", "empty text");
    }
    const rec = await this.d.agents.load(m.to);
    if (now - m.at >= MAX_AGE_MS) {
      await this.end(m.id, "expired");
      return this.notice(m, titleOf(rec, m.to), "expired");
    }
    if (!rec) {
      if (await this.present(m.to)) return this.unreadable(m.id, m.to, now);
      await this.end(m.id, "failed", "deleted");
      return this.notice(m, m.to, "deleted");
    }
    const r = await receiverNow(rec, this.d);
    if (!r.open) return this.end(m.id, "failed", "closed");
    if (r.reason !== null) return this.wait(m, r.reason);
    const until = this.retryAt.get(m.id);
    if (until !== undefined && now < until) return;
    this.retryAt.delete(m.id);
    const line = formatMsgLine(m.id, await this.d.senderOf(m.from), m.text);
    if (isPersistentKind(rec.kind)) return this.toInbox(m, rec, line);
    return this.toWorker(m, rec, line);
  }

  // The push is not awaited: it may wait minutes in the inbox, and `inflight` keeps the next
  // walks off it. Surface-neutral (null), as a reminder: written on neither surface. A push that
  // times out (it waited BUSY_TIMEOUT_MS) goes again at the next walk; another failure waits
  // RETRY_MS. Neither writes a line.
  private async toInbox(m: Message, rec: AgentRecord, line: string): Promise<void> {
    const inbox = this.d.inboxFor(rec.id);
    if (!inbox) return this.wait(m, STOP_REASONS.notRunning);
    this.inflight.add(m.id);
    try {
      await this.starting(m);
    } catch (e) {
      this.inflight.delete(m.id);
      throw e;
    }
    let p: Promise<void>;
    try {
      p = inbox.pushConsole(line, null, { msgId: m.id, timeoutMs: BUSY_TIMEOUT_MS });
    } catch (e) {
      p = Promise.reject(e);
    }
    void p.then(
      () => this.end(m.id, "delivered"),
      (e: unknown) => {
        if (e instanceof InboxError) return;
        this.log(`[msg] ${m.id}: the inbox of ${rec.id}: ${errText(e)}`);
        this.retryAt.set(m.id, this.now() + RETRY_MS);
      },
    ).catch((e: unknown) => this.log(`[msg] ${m.id}: ${errText(e)}`))
      .finally(() => this.inflight.delete(m.id));
  }

  private async toWorker(m: Message, rec: AgentRecord, line: string): Promise<void> {
    this.inflight.add(m.id);
    try {
      await this.starting(m);
      let res: InputResult;
      try {
        res = await this.d.composer.inputInternal(rec.id, { msgId: m.id, text: line }, { noResume: true });
      } catch (e) {
        // The paste may have happened: at least once, so it goes again.
        this.log(`[msg] ${m.id}: ${rec.id}: ${errText(e)}`);
        return this.later(m.id);
      }
      switch (res.code) {
        case 200:
          return this.end(m.id, "delivered");
        case 409:
          if (res.body.reason === "not-live") {
            // The retry wait first: isLive may say live while the gate says not.
            this.retryAt.set(m.id, this.now() + RETRY_MS);
            return this.wait(m, STOP_REASONS.notRunning);
          }
          return this.later(m.id);
        case 404:
          // The gate answers 404 when load gives null; only a record file that is gone fails it.
          if (await this.present(rec.id)) {
            this.log(`[msg] ${m.id}: the gate did not find the record of ${rec.id}, but its file is there; the message stays open`);
            return this.later(m.id);
          }
          await this.end(m.id, "failed", "deleted");
          return this.notice(m, titleOf(rec, rec.id), "deleted");
        case 400:
        case 413:
          this.log(`[msg] ${m.id}: ${rec.id} refused the line: ${res.body.error}`);
          return this.end(m.id, "failed", res.body.error);
        default:
          // An answer this code does not know: never left `delivering`.
          this.log(`[msg] ${m.id}: ${rec.id}: the gate answered ${(res as { code: unknown }).code}`);
          return this.later(m.id);
      }
    } finally {
      this.inflight.delete(m.id);
    }
  }

  // A try that failed: the state on disk stays; the next try waits RETRY_MS.
  private later(id: string): void {
    this.retryAt.set(id, this.now() + RETRY_MS);
  }

  // Whether the record file of `id` is there; an error counts as there (the message stays open).
  private async present(id: string): Promise<boolean> {
    try {
      return await this.d.agents.exists(id);
    } catch {
      return true;
    }
  }

  // A record file that is there but does not read (a read error, a half-written file): the
  // message stays open in its state; one log line per try, the next try after RETRY_MS.
  private unreadable(id: string, to: string, now: number): void {
    const until = this.retryAt.get(id);
    if (until !== undefined && now < until) return;
    this.retryAt.set(id, now + RETRY_MS);
    this.log(`[msg] ${id}: the record of ${to} does not read; the message stays open`);
  }

  // One state line only when the state or the reason changes.
  private async wait(m: Message, reason: string): Promise<void> {
    if (m.state === "waiting" && m.reason === reason) return;
    await this.d.store.setState(m.id, "waiting", reason);
  }

  // The "not delivered" notice to an agent sender: once, best effort, only when the sender can
  // take a line now. Its key (the message id + "-notice") only names it for the inbox and the
  // gate's dedup; it is not a message id and is not stored. Never throws.
  private async notice(m: Message, title: string, why: "expired" | "deleted"): Promise<void> {
    if (m.from === "user") return;
    const line = notDeliveredLine(m.id, title, why);
    const key = `${m.id}-notice`;
    const skip = (what: string) => this.log(`[msg] ${m.id}: no notice to ${m.from}: ${what}`);
    try {
      const rec = await this.d.agents.load(m.from);
      if (!rec) return skip("the sender is gone");
      const r = await receiverNow(rec, this.d);
      if (!r.open) return skip("the sender is closed");
      if (r.reason !== null) return skip(r.reason);
      if (isPersistentKind(rec.kind)) {
        const inbox = this.d.inboxFor(rec.id);
        if (!inbox) return skip(STOP_REASONS.notRunning);
        void inbox.pushConsole(line, null, { msgId: key, timeoutMs: BUSY_TIMEOUT_MS })
          .catch((e: unknown) => skip(`the inbox did not take it (${errText(e)})`));
        return;
      }
      const res = await this.d.composer.inputInternal(rec.id, { msgId: key, text: line }, { noResume: true });
      if (res.code !== 200) skip(`the gate answered ${res.code}`);
    } catch (e) {
      skip(errText(e));
    }
  }
}
