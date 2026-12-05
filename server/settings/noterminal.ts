// server/settings/noterminal.ts — Settings > Agents with no terminal: two presses over the four
// switches (agents/switches.mjs NO_TERMINAL_KEYS). "Turn on" writes "1" to the four keys; "Use
// terminals" writes "0" to the three headless keys (never to CLAUDE_ONE_SIGN_IN). A new install gets
// the keys from set-up (bin/lib/steps.ts).
//   GET  /api/settings/no-terminal   any session: { on, any, ready, why, canSave, canOff, saved?,
//                                    savedOff?, some?, waits?, bootAt }. "on": the running env has
//                                    the three headless keys on (default rule) and, with strong
//                                    protection, the one sign-in. "any": at least one headless key
//                                    is on (the page offers "Use terminals"). "ready" is false when
//                                    the check did not run (on, or a save cannot follow); "saved" /
//                                    "savedOff": the file holds the new state and the running
//                                    console does not use it yet; "some": not on, but a headless key is on
//                                    (never a key name); "waits": the console restarts when
//                                    the agents are idle. On: "why" is the sentence of a failed
//                                    stream check or of the boot's hold, else null
//                                    (headless/wiring.ts headlessHoldWhy)
//   POST /api/settings/no-terminal   USER (gateUser): { on: boolean } only; 200 is { ok, restarting,
//                                    bootAt, waits? }. bootAt: when this console started (the value
//                                    of the Telegram route, api.ts): the page sees the restart as a
//                                    new value. In this order: the gate, the body, no other save or
//                                    restart running, (for on:true) the machine check again, the
//                                    write through the one .env writer (envfile.ts), then the
//                                    restart that applies it. The restart waits until no lead, fleet
//                                    master or Coordinator is in a turn (deps.busy; every 5 s, at most
//                                    10 min): then "waits": true. A press while it waits answers
//                                    "restarting" again: no second wait, no second write.
//                                    Keys saved and not used yet: no write, the restart again.
//                                    The running env is not changed: the restart reads the file.
//
// "ready" is the machine check: basic protection can start a systemd user scope (the probe of
// agents/headless/local.ts); strong protection has a helper with the h-verbs for the workers'
// account and, when there is one, for the leads' account; on both, the Claude of the launch is at
// the floor of the stream path or later (agents/launch.ts STREAM_MIN_CLAUDE). No answer and no log
// line holds a path or a value: each reason is a fixed sentence.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { HEADLESS_KEYS, NO_TERMINAL_KEYS, headlessOn, keyOn, noTerminalOn, oneSignInOn } from "../agents/switches.mjs";
import { WHY_TERMINAL } from "../agents/headless/wiring.js";
import { streamClaudeOld } from "../agents/launch.js";
import { oneRetry, probeUserScope, type ScopeProbe } from "../agents/headless/local.js";
import { helperCaps, type AgentExec, type Caps } from "../agents/terminal.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { envFileWritable, envWriteBusy, readEnvFileKeys, writeEnvFile, type EnvChanges } from "./envfile.js";
import { NEEDS_CHIEF } from "./api.js";
import type { Restarter } from "./setup.js";
import { computerWord } from "../edition.js";

type Env = Record<string, string | undefined>;
export type Ready = { ready: boolean; why: string | null };

// The reasons of the machine check (basic protection: WHY_TERMINAL.noScope).
export const NOT_READY = {
  get helperOld(): string { return `${computerWord({ start: true })}'s helper is too old for agents with no terminal. Update it first.`; },
  get noHelper(): string { return `${computerWord({ start: true })}'s helper does not answer. Agents with no terminal need it.`; },
  get oldClaude(): string { return `Claude on ${computerWord()} is too old for agents with no terminal. Update Claude first.`; },
  get failed(): string { return `The check of ${computerWord()} did not work. Try again in a moment.`; },
};

const BUSY = "Another save is running. Try again in a moment.";
const RESTARTING = "The console restarts now. Try again after it is back.";
const SAVED_WAITS = "Saved. It is used after the next restart of the console.";
const NO_GATE = "Saving needs a paired device: the chief of staff is off";
// The words of the Telegram card for the same case (TelegramSettings.tsx), with no detail.
const CHIEF_BROKEN = "Saving needs a paired device: the chief of staff does not start";
const notWritten = (): string => `Not saved: the settings file of ${computerWord()} could not be written.`;
// The machine check of a read is kept this long (a press always checks again).
const READY_TTL_MS = 30_000;

// The machine check of this console. Basic protection: one probe of a systemd user scope. Strong
// protection: the caps of the helper of each account (the leads' account only when it has an
// exec), each with the h-verbs; a caps with no answer is tried once more. The same checks as the
// boot (headless/wiring.ts setupHeadless).
// Then, both protections: the version of the launch's Claude (index.ts: launch.ts
// streamClaudeVersion), read at the same time. Below STREAM_MIN_CLAUDE: too old. Not known: the
// check did not work (unlike the boot, a press never turns the switches on with no version).
export function noTerminalReady(o: {
  env?: Env;
  agentExec?: AgentExec;
  chiefExec?: AgentExec;
  claudeVersion: () => Promise<string | null>;
  probe?: () => Promise<ScopeProbe>;
  caps?: (x: AgentExec) => Promise<Caps>;
}): () => Promise<Ready> {
  const probe = o.probe ?? (() => probeUserScope());
  const caps = o.caps ?? ((x: AgentExec) => helperCaps(x));
  const machine = async (): Promise<Ready> => {
    if (!hardenedDeployment(o.env ?? process.env)) {
      const p = await probe();
      return p.ok ? { ready: true, why: null } : { ready: false, why: WHY_TERMINAL.noScope };
    }
    if (!o.agentExec) return { ready: false, why: NOT_READY.noHelper };
    for (const x of [o.agentExec, ...(o.chiefExec ? [o.chiefExec] : [])]) {
      const c = await oneRetry(() => caps(x), (first) => "failed" in first);
      if (c.hverbs) continue;
      return { ready: false, why: "failed" in c ? NOT_READY.noHelper : NOT_READY.helperOld };
    }
    return { ready: true, why: null };
  };
  return async () => {
    const version = o.claudeVersion().catch(() => null);
    const m = await machine();
    if (!m.ready) return m;
    const v = await version;
    if (v === null) return { ready: false, why: NOT_READY.failed };
    return streamClaudeOld(v) ? { ready: false, why: NOT_READY.oldClaude } : { ready: true, why: null };
  };
}

export type NoTerminalSettingsDeps = {
  envFile?: string;
  gate?: ChiefGate;
  // The running env (process.env): read only. A save never changes it.
  env?: Env;
  ready: () => Promise<Ready>;
  // The one restarter of the Settings saves (index.ts gives the Telegram form the same one).
  restarter?: Restarter;
  // When this console started (epoch ms): index.ts gives the Telegram route (api.ts) the same value.
  bootAt: number;
  // With the switches on: why new agents still start in a terminal, or null (index.ts gives
  // headless/wiring.ts headlessHoldWhy: a failed stream check, else the wiring's hold; with no
  // wiring, headlessOffWhy).
  holdWhy?: () => string | null;
  now?: () => number;
  // True while a lead, the fleet master or the Coordinator is in a turn (index.ts). With it, a save
  // restarts the console at an idle moment.
  busy?: () => Promise<boolean>;
  // The pause between two idle checks (tests inject a fake clock).
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
};

const saveBody = z.object({ on: z.boolean() }).strict();

const ALL_ON: EnvChanges = Object.fromEntries(NO_TERMINAL_KEYS.map((k) => [k, "1"]));
// The way back: the three headless keys "0"; the one sign-in is never touched.
const HEADLESS_OFF: EnvChanges = Object.fromEntries(HEADLESS_KEYS.map((k) => [k, "0"]));

// The idle wait before a restart.
export const IDLE_CHECK_MS = 5_000;
export const IDLE_MAX_MS = 10 * 60_000;

export function registerNoTerminalSettings(app: FastifyInstance, d: NoTerminalSettingsDeps): void {
  const env = d.env ?? process.env;
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms).unref?.(); }));
  const log = d.log ?? ((s: string) => console.warn(s));
  const bootAt = d.bootAt;
  const done = (restarting: boolean, waits = false) => ({ ok: true as const, restarting, bootAt, ...(waits ? { waits: true as const } : {}) });
  // As the Telegram form (api.ts): the restarter's pending, else a restart from here.
  let restartedHere = false;
  // True from a save until the restart is scheduled (the idle wait).
  let waiting = false;
  const restarting = (): boolean => waiting || (d.restarter?.pending ? d.restarter.pending() : restartedHere);

  // The card's state: the three headless keys on and, with strong protection, the one sign-in.
  const strong = hardenedDeployment(env);
  const stateOn = (e: Env): boolean => headlessOn(e) && (!strong || oneSignInOn(e));
  const anyHeadless = (e: Env): boolean => HEADLESS_KEYS.some((k) => keyOn(k, e));

  // The check, never a throw: a check that throws is "not ready" with a fixed reason.
  const check = async (): Promise<Ready> => {
    try { return await d.ready(); } catch { return { ready: false, why: NOT_READY.failed }; }
  };
  let kept: { at: number; r: Ready } | null = null;
  let running: Promise<Ready> | null = null;
  const fresh = async (): Promise<Ready> => {
    running ??= check().finally(() => { running = null; });
    const r = await running;
    kept = { at: now(), r };
    return r;
  };
  const readyForRead = async (): Promise<Ready> => (kept && now() - kept.at < READY_TTL_MS ? kept.r : fresh());

  // Saved and not used yet: the file gives another state than the running env.
  const fileKeys = async (): Promise<Env | null> => {
    if (!d.envFile) return null;
    try { return await readEnvFileKeys(d.envFile); } catch { return null; }
  };
  const savedOn = async (): Promise<boolean> => {
    const k = await fileKeys();
    return !!k && noTerminalOn(k);
  };
  const savedOff = async (): Promise<boolean> => {
    const k = await fileKeys();
    return !!k && !anyHeadless(k);
  };

  // The console can restart itself: it is the main process of its unit.
  const armedOk = async (): Promise<boolean> => {
    if (!d.restarter) return false;
    const armed = await d.restarter.armed().catch(() => ({ ok: false as const, why: "" }));
    return armed.ok;
  };

  // The restart that applies the file: true when it is scheduled (the answer's "restarting").
  const restartNow = async (): Promise<boolean> => {
    if (!d.restarter || !(await armedOk())) return false;
    try { await d.restarter.schedule(); } catch { return false; }
    restartedHere = true;
    return true;
  };

  const isBusy = async (): Promise<boolean> => {
    if (!d.busy) return false;
    try { return await d.busy(); } catch { return false; }
  };

  // The restart at an idle moment: now when no lead, fleet master or Coordinator is in a turn, else
  // after the turn (checked every 5 s, at most 10 min, then anyway). The answer comes at once.
  const restartWhenIdle = async (): Promise<{ scheduled: boolean; waits: boolean }> => {
    if (!d.restarter) return { scheduled: false, waits: false };
    if (!(await isBusy())) return { scheduled: await restartNow(), waits: false };
    if (!(await armedOk())) return { scheduled: false, waits: false };
    waiting = true;
    void (async () => {
      const start = now();
      try {
        for (;;) {
          await sleep(IDLE_CHECK_MS);
          if (!(await isBusy()) || now() - start >= IDLE_MAX_MS) break;
        }
        waiting = false;
        const ok = await restartNow();
        log(`[settings] agents with no terminal: ${ok ? "the console restarts" : "restart the console to use it"}`);
      } catch {
        log("[settings] agents with no terminal: the restart did not start");
      } finally {
        waiting = false;
      }
    })();
    return { scheduled: true, waits: true };
  };

  // The machine check runs only when a save could follow: not on, a gate that works, a writable
  // file, no restart pending, nothing saved that is not used yet. Else "ready" is false and "why"
  // gives the first reason. Saved and not used yet: "saved" true and no machine check (the press,
  // the same POST, restarts the console with no check) when the console can restart itself, else no
  // press and "why" says so. "Use terminals" needs no machine check: "canOff".
  app.get("/api/settings/no-terminal", async () => {
    const on = stateOn(env);
    const any = anyHeadless(env);
    const waits = waiting ? { waits: true as const } : {};
    // Partly: one or two headless keys on, not the card's state.
    const some = !on && any ? { some: true as const } : {};
    const before = async (): Promise<string | null> => {
      if (!d.gate) return NO_GATE;
      if (d.gate.misconfigured !== null) return CHIEF_BROKEN;
      const file = d.envFile ? await envFileWritable(d.envFile) : { ok: false as const, why: "the console has no settings file (.env)" };
      if (!file.ok) return `Saving is off: ${file.why}`;
      return restarting() ? RESTARTING : null;
    };
    const stop = await before();
    // "Use terminals": any headless key on, nothing stops a save. Saved already: the restart again.
    let canOff = false;
    let savedOffNow = false;
    if (any && stop === null) {
      savedOffNow = await savedOff();
      canOff = savedOffNow ? await armedOk() : true;
    }
    const offBits = any ? { any: true as const, canOff, ...(savedOffNow ? { savedOff: true as const } : {}) } : {};
    // On: "why" is a failed stream check or the boot's hold (new agents still start in a terminal), else null.
    if (on) return { on, ready: false, why: d.holdWhy?.() ?? null, canSave: false, ...offBits, ...waits, bootAt };
    if (stop !== null) return { on, ready: false, why: waiting ? null : stop, canSave: false, ...offBits, ...some, ...waits, bootAt };
    if (await savedOn()) {
      return (await armedOk())
        ? { on, ready: true, why: null, canSave: true, saved: true, ...offBits, ...some, bootAt }
        : { on, ready: true, why: SAVED_WAITS, canSave: false, saved: true, ...offBits, ...some, bootAt };
    }
    const r = await readyForRead();
    if (!r.ready) return { on, ready: false, why: r.why, canSave: false, ...offBits, ...some, bootAt };
    return { on, ready: true, why: null, canSave: true, ...offBits, ...some, bootAt };
  });

  app.post("/api/settings/no-terminal", async (req, reply) => {
    if (!d.envFile) return reply.code(404).send({ error: "not found" });
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = saveBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "The request was not understood." });
    const turnOn = b.data.on;
    // A press while the console waits for an idle moment: the same answer, no second wait or write.
    if (waiting) return done(true, true);
    if (turnOn ? stateOn(env) : !anyHeadless(env)) return done(false);
    if (envWriteBusy()) return reply.code(409).send({ error: BUSY });
    if (restarting()) return reply.code(409).send({ error: RESTARTING });
    const device = caller.device ?? "?";
    const verb = turnOn ? "turned on" : "turned off";
    // Saved by an earlier press and not used yet (no restart came, or it did not start): nothing
    // more to write; the restart is tried again.
    if (turnOn ? await savedOn() : await savedOff()) {
      const again = await restartWhenIdle();
      log(`[settings] agents with no terminal: saved before; ${again.scheduled ? "the console restarts" : "restart the console to use it"}`);
      return done(again.scheduled, again.waits);
    }
    const file = await envFileWritable(d.envFile);
    if (!file.ok) return reply.code(409).send({ error: `Saving is off: ${file.why}` });
    if (turnOn) {
      const r = await fresh();
      if (!r.ready) {
        const why = r.why ?? NOT_READY.failed;
        log(`[settings] agents with no terminal not turned on: ${why}`);
        return reply.code(409).send({ error: why, why });
      }
      // The check took time: a save or a restart may have started meanwhile.
      if (waiting) return done(true, true);
      if (envWriteBusy()) return reply.code(409).send({ error: BUSY });
      if (restarting()) return reply.code(409).send({ error: RESTARTING });
    }
    try {
      await writeEnvFile(d.envFile, turnOn ? ALL_ON : HEADLESS_OFF);
    } catch {
      // The writer's error names the file: not for the answer or the log.
      log("[settings] agents with no terminal not saved: the settings file could not be written");
      return reply.code(500).send({ error: notWritten() });
    }
    const r = await restartWhenIdle();
    log(`[settings] agents with no terminal: ${verb} by device ${device}; ${r.scheduled ? (r.waits ? "the console restarts when idle" : "the console restarts") : "restart the console to use it"}`);
    return done(r.scheduled, r.waits);
  });
}
