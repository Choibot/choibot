// server/slack/runner.ts — the Slack add-on's work, once a minute while a link exists:
// 1. renew the access token in time (only with token rotation on), keep the new refresh token;
// 2. read the new to-dos (todos.list, the newest first, down to the mark), each one time;
// 3. give each new to-do to the fleet master as one line, as a reminder goes: when the fleet
//    master is not there or busy, the line waits and goes again. No to-do is lost; a line that went
//    twice (a restart in the middle) still makes one ticket (the queue takes one ticket per ref);
// 4. read the tickets of the to-dos: the person's own answer (never an auto answer) that is not
//    "Close" marks the to-do as done in Slack, after the undo time of the answer.
import { randomBytes } from "node:crypto";
import { BUSY_TIMEOUT_MS } from "../master/inbox.js";
import type { QueueItem } from "../chief/queue/types.js";
import { SlackError, type SlackApi } from "./api.js";
import { cleanPermalink, cleanTitle, isCloseLabel, LOST_ERRORS, masterLine } from "./lines.js";
import type { SlackData, SlackStore, SlackTodo } from "./store.js";

export const TICK_MS = 60_000;
// A to-do whose line reached the fleet master but has no ticket after 30 minutes: its line goes
// again, at most 3 lines in all.
export const RESEND_MS = 30 * 60_000;
export const MAX_SENDS = 3;
// Renew this long before the access token ends.
const RENEW_BEFORE_MS = 3600_000;
// After "to-dos are off" or another error of a read: the next read in 5 minutes.
const PAUSE_MS = 5 * 60_000;
const MAX_PAGES = 5;
const REF_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

export type RunnerDeps = {
  store: SlackStore;
  api: SlackApi;
  // The fleet master's inbox and its life (the reminders' way, chief/remind/deliver.ts).
  inbox: { pushConsole(text: string, surface: null, opts: { msgId?: string; timeoutMs?: number; since?: number }): Promise<void> } | null;
  isLive: () => Promise<boolean>;
  revive: () => Promise<unknown>;
  queue: { get(id: string): Promise<QueueItem | null>; list(): Promise<QueueItem[]> };
  // The undo time of an answer (QueueActions): no mark in Slack before it ends.
  undoMs: number;
  now?: () => number;
  log?: (line: string) => void;
  tz?: string;
  random?: (n: number) => Buffer;
};

export class SlackRunner {
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private busy = false;
  private readAfter = 0;
  // A read that stopped at MAX_PAGES: the next read goes on from its cursor, and the mark moves to
  // the newest of all its pages only at the end (a restart forgets it: the read starts again, and
  // the seen ids keep each to-do one time).
  private resume: { cursor: string; newest: number; access: string; mark: number } | null = null;
  // The lines on their way to the fleet master now (a restart forgets them: they go again).
  private readonly inflight = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly d: RunnerDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? ((l) => console.warn(l));
  }

  start(): () => void {
    void this.boot().catch((e) => this.log(`[slack] boot: ${errName(e)}`));
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    return () => { if (this.timer) clearInterval(this.timer); this.timer = null; };
  }

  // A ticket half made at a stop (reserved, no item id yet): bound to its item when the queue has
  // one, else free again.
  // `free` false (a tick): only the binding, as a queue add can be on its way between its reserve
  // and its bind (a failed bind write leaves the reserve with no item id).
  async boot(free = true): Promise<void> {
    const d = await this.d.store.read();
    if (!d.todos.some((t) => t.ticket === "")) return;
    const items = await this.d.queue.list();
    await this.d.store.update((s) => {
      for (const t of s.todos) {
        if (t.ticket !== "") continue;
        const item = items.find((i) => i.slack?.ref === t.ref);
        if (item) { t.ticket = item.id; t.state = "ticket"; } else if (free) delete t.ticket;
      }
    }, this.now());
  }

  // One round. Never two at once; a throw is logged by its error name only.
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const d = await this.d.store.read();
      if (!d.link) return;
      const live = await this.renew(d);
      if (live && d.on && this.now() >= this.readAfter) await this.read();
      await this.deliver();
      await this.boot(false);
      await this.answers();
      if (live) await this.complete();
    } catch (e) {
      this.log(`[slack] tick: ${errName(e)}`);
    } finally {
      this.busy = false;
    }
  }

  // False: no call to Slack now (the link is gone, or Slack asked to wait).
  private async renew(d: SlackData): Promise<boolean> {
    const link = d.link!;
    const now = this.now();
    if (d.problem?.kind === "lost") return false;
    if (d.problem?.kind === "slow" && now < d.problem.until) return false;
    if (!link.refresh || !link.expiresAt || link.expiresAt - now > RENEW_BEFORE_MS) return true;
    try {
      const a = await this.d.api.refresh(link.refresh, link.clientId);
      await this.d.store.update((s) => {
        if (!s.link || s.link.refresh !== link.refresh) return;
        s.link.access = a.access;
        if (a.refresh) s.link.refresh = a.refresh;
        if (a.expiresIn) s.link.expiresAt = this.now() + a.expiresIn * 1000;
      }, now);
      return true;
    } catch (e) {
      await this.problem(e);
      return false;
    }
  }

  private async read(): Promise<void> {
    const d = await this.d.store.read();
    if (!d.link) return;
    const fresh: { id: string; title: string; created: number; due?: number; permalink?: string }[] = [];
    // Only for the same link and the same mark (a new link or a switch on starts again from the top).
    const from = this.resume && this.resume.access === d.link.access && this.resume.mark === d.mark ? this.resume : null;
    let cursor: string | undefined = from?.cursor;
    let more = false;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const r = await this.d.api.listTodos(d.link.access, cursor);
        let older = false;
        for (const t of r.todos) {
          if (t.date_created < d.mark) { older = true; break; }
          if (t.status !== "pending") continue;
          fresh.push({ id: t.id, title: t.title, created: t.date_created, due: t.date_due, permalink: t.permalink });
        }
        if (older || !r.next) break;
        cursor = r.next;
        more = page === MAX_PAGES - 1;
      }
    } catch (e) {
      this.resume = null;
      await this.problem(e);
      return;
    }
    const newest = Math.max(from?.newest ?? 0, ...fresh.map((t) => t.created));
    this.resume = more && cursor ? { cursor, newest, access: d.link.access, mark: d.mark } : null;
    const now = this.now();
    await this.d.store.update((s) => {
      if (!s.link || s.link.access !== d.link!.access) return;
      const seen = new Set([...s.seen.map((x) => x.id), ...s.todos.map((x) => x.id)]);
      // The oldest first, so the refs and the lines keep Slack's order.
      for (const t of fresh.reverse()) {
        if (t.created < s.mark || seen.has(t.id)) continue;
        seen.add(t.id);
        s.seen.push({ id: t.id, at: t.created });
        s.todos.push({
          ref: this.newRef(s), id: t.id, team: s.link.team.id, title: cleanTitle(t.title),
          ...(cleanPermalink(t.permalink) ? { permalink: cleanPermalink(t.permalink) } : {}),
          ...(t.due ? { due: t.due } : {}),
          created: t.created, takenAt: now, state: "new", sends: 0,
        });
      }
      if (!more) s.mark = Math.max(s.mark, newest);
      s.lastRead = now;
      if (s.problem && s.problem.kind !== "lost") delete s.problem;
    }, now);
  }

  private newRef(s: SlackData): string {
    for (;;) {
      const b = (this.d.random ?? randomBytes)(6);
      const ref = `sk_${[...b].map((x) => REF_ALPHABET[x % REF_ALPHABET.length]).join("")}`;
      if (!s.todos.some((t) => t.ref === ref)) return ref;
    }
  }

  // The lines to the fleet master. One revive of the fleet master per round at most.
  private async deliver(): Promise<void> {
    const inbox = this.d.inbox;
    if (!inbox) return;
    const now = this.now();
    const d = await this.d.store.read();
    const due = d.todos.filter((t) => !this.inflight.has(t.ref) && t.ticket === undefined && (
      t.state === "new" || t.state === "delivering"
      || (t.state === "delivered" && t.sends < MAX_SENDS && now - (t.sentAt ?? 0) >= RESEND_MS)));
    if (due.length === 0) return;
    if (!(await this.d.isLive())) {
      await this.d.revive().catch((e: unknown) => this.log(`[slack] fleet master start: ${errName(e)}`));
      if (!(await this.d.isLive())) return;
    }
    for (const t of due) {
      const cur = await this.d.store.update((s) => {
        const x = s.todos.find((y) => y.ref === t.ref);
        if (!x || x.ticket !== undefined) return null;
        x.state = "delivering"; x.sends += 1; x.sentAt = now;
        return { ...x };
      }, now);
      if (!cur) continue;
      this.inflight.add(cur.ref);
      const back = (state: "delivered" | "new") => this.d.store.update((s) => {
        const x = s.todos.find((y) => y.ref === cur.ref);
        if (x && x.state === "delivering") x.state = state;
      }, this.now());
      void inbox.pushConsole(masterLine(cur, this.d.tz), null, { msgId: `slack-${cur.ref}-${cur.sends}`, timeoutMs: BUSY_TIMEOUT_MS, since: cur.takenAt })
        .then(() => back("delivered"), () => back("new"))
        .catch((e: unknown) => this.log(`[slack] ${cur.ref}: ${errName(e)}`))
        .finally(() => this.inflight.delete(cur.ref));
    }
  }

  // The answers of the tickets. Only the person's own answer counts, after its undo time.
  private async answers(): Promise<void> {
    const d = await this.d.store.read();
    const open = d.todos.filter((t) => t.state === "ticket" && t.ticket);
    if (open.length === 0) return;
    const now = this.now();
    const next = new Map<string, SlackTodo["state"]>();
    for (const t of open) {
      const item = await this.d.queue.get(t.ticket!);
      if (!item) { next.set(t.ref, "closed"); continue; }
      const a = item.answer;
      if (item.status === "answered" && a?.by === "user") {
        if (now - a.at < this.d.undoMs) continue;
        // The console's own option is the last one (chief/queue/add.ts): only its key keeps the to-do.
        // Its label is "Close", or the old label on a ticket made before.
        const last = item.choice?.options.at(-1);
        const close = last && isCloseLabel(last.label) ? last.key : undefined;
        next.set(t.ref, a.value === close ? "kept" : "completing");
      } else if (item.status === "withdrawn") next.set(t.ref, "closed");
    }
    if (next.size === 0) return;
    await this.d.store.update((s) => {
      for (const x of s.todos) { const st = next.get(x.ref); if (st && x.state === "ticket") x.state = st; }
    }, now);
  }

  private async complete(): Promise<void> {
    const d = await this.d.store.read();
    const now = this.now();
    const jobs = d.todos.filter((t) => t.state === "completing" && (t.nextAt ?? 0) <= now);
    for (const t of jobs) {
      const link = (await this.d.store.read()).link;
      if (!link) return;
      if (link.team.id !== t.team) { await this.setState(t.ref, "gone"); continue; }
      try {
        await this.d.api.completeTodo(link.access, t.id);
        await this.setState(t.ref, "done");
      } catch (e) {
        const name = e instanceof SlackError ? e.error : "";
        if (name === "invalid_todo_id" || name === "todo_not_found" || name === "not_found") { await this.setState(t.ref, "gone"); continue; }
        if (name === "ratelimited" || LOST_ERRORS.has(name)) { await this.problem(e); return; }
        await this.d.store.update((s) => {
          const x = s.todos.find((y) => y.ref === t.ref);
          if (!x) return;
          x.tries = (x.tries ?? 0) + 1;
          x.nextAt = this.now() + Math.min(3600_000, 60_000 * 2 ** Math.min(x.tries, 6));
        }, now);
        this.log(`[slack] ${t.ref}: mark done failed: ${name || "error"}`);
      }
    }
  }

  private setState(ref: string, state: SlackTodo["state"]): Promise<void> {
    return this.d.store.update((s) => { const x = s.todos.find((y) => y.ref === ref); if (x) x.state = state; }, this.now());
  }

  private async problem(e: unknown): Promise<void> {
    const now = this.now();
    const name = e instanceof SlackError ? e.error : "network";
    await this.d.store.update((s) => {
      if (LOST_ERRORS.has(name)) s.problem = { kind: "lost", at: now };
      else if (name === "ratelimited") s.problem = { kind: "slow", at: now, until: now + ((e as SlackError).retryAfter ?? 60) * 1000 };
      else if (name === "feature_not_enabled") s.problem = { kind: "off", at: now };
      else s.problem = { kind: "other", at: now, error: name };
    }, now);
    if (name !== "ratelimited" && !LOST_ERRORS.has(name)) this.readAfter = now + PAUSE_MS;
    this.log(`[slack] ${name}`);
  }

  // The switch: on again reads only the to-dos made from now on.
  async setOn(on: boolean): Promise<void> {
    const now = this.now();
    await this.d.store.update((s) => {
      if (!s.link) return;
      if (on && !s.on) { s.mark = Math.floor(now / 1000); s.seen = []; }
      s.on = on;
    }, now);
    if (on) { this.readAfter = 0; void this.tick(); }
  }

  // ---- the queue's side (chief/queue/add.ts): one ticket per to-do ----

  // Reserve the ticket of a to-do: refused when the ref is not known or has a ticket already.
  async reserve(ref: string): Promise<{ ok: true; todo: SlackTodo } | { ok: false; code: 404 | 409; error: string }> {
    return this.d.store.update((s) => {
      const t = s.todos.find((x) => x.ref === ref);
      if (!t) return { ok: false as const, code: 404 as const, error: `slack.todo: ${ref} is not a Slack to-do of this console` };
      if (t.ticket !== undefined) return { ok: false as const, code: 409 as const, error: `slack.todo: ${ref} has a ticket already${t.ticket ? ` (${t.ticket})` : ""}` };
      t.ticket = "";
      return { ok: true as const, todo: { ...t } };
    }, this.now());
  }

  bind(ref: string, itemId: string): Promise<void> {
    return this.d.store.update((s) => {
      const t = s.todos.find((x) => x.ref === ref);
      if (t) { t.ticket = itemId; t.state = "ticket"; }
    }, this.now());
  }

  release(ref: string): Promise<void> {
    return this.d.store.update((s) => {
      const t = s.todos.find((x) => x.ref === ref);
      if (t?.ticket === "") delete t.ticket;
    }, this.now());
  }
}

// Only an error's name goes to the log (a SlackError's name is [a-z_]).
function errName(e: unknown): string {
  if (e instanceof SlackError) return e.error;
  return e instanceof Error ? e.name : "error";
}
