// server/settings/noterminal.ts — Settings > Agents with no terminal: one button that turns on
// the three switches (agents/switches.mjs NO_TERMINAL_KEYS) for an install from before. A new
// install gets them from set-up (bin/lib/steps.ts).
//   GET  /api/settings/no-terminal   any session: { on, ready, why, canSave, saved?, some?, bootAt };
//                                    "ready" is false when the check did not run (on, or a save
//                                    cannot follow); "saved": the file has the keys and the
//                                    running console does not use them yet; "some": true when one
//                                    or two of the three switches are on (never a key name). On:
//                                    "why" is the sentence of the boot's hold, else null
//                                    (headless/wiring.ts headlessHoldWhy)
//   POST /api/settings/no-terminal   USER (gateUser): { on: true } only; 200 is { ok, restarting,
//                                    bootAt }. bootAt: when this console started (the value of the
//                                    Telegram route, api.ts): the page sees the restart as a new
//                                    value. In this order: the gate,
//                                    the body, no other save or restart running, the machine
//                                    check again, the write of the three keys "1" through the one
//                                    .env writer (envfile.ts), then the restart that applies them.
//                                    Keys saved and not used yet: no write, the restart again.
//                                    The running env is not changed: the restart reads the file.
// This version only turns the switches on. A turn-off is not part of it (the body refuses
// { on: false }); the settings file stays the place to change them back.
//
// "ready" is the machine check: basic protection can start a systemd user scope (the probe of
// agents/headless/local.ts); strong protection has a helper with the h-verbs for the workers'
// account and, when there is one, for the leads' account; on both, the Claude of the launch is at
// the floor of the stream path or later (agents/launch.ts STREAM_MIN_CLAUDE). No answer and no log
// line holds a path or a value: each reason is a fixed sentence.
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { NO_TERMINAL_KEYS, noTerminalOn, switchOn } from "../agents/switches.mjs";
import { WHY_TERMINAL } from "../agents/headless/wiring.js";
import { streamClaudeOld } from "../agents/launch.js";
import { oneRetry, probeUserScope, type ScopeProbe } from "../agents/headless/local.js";
import { helperCaps, type AgentExec, type Caps } from "../agents/terminal.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { envFileWritable, envWriteBusy, readEnvFileKeys, writeEnvFile, type EnvChanges } from "./envfile.js";
import { NEEDS_CHIEF } from "./api.js";
import type { Restarter } from "./setup.js";

type Env = Record<string, string | undefined>;
export type Ready = { ready: boolean; why: string | null };

// The reasons of the machine check (basic protection: WHY_TERMINAL.noScope).
export const NOT_READY = {
  helperOld: "Your server's helper is too old for agents with no terminal. Update it first.",
  noHelper: "Your server's helper does not answer. Agents with no terminal need it.",
  oldClaude: "Claude on your server is too old for agents with no terminal. Update Claude first.",
  failed: "The check of your server did not work. Try again in a moment.",
} as const;

const BUSY = "Another save is running. Try again in a moment.";
const RESTARTING = "The console restarts now. Try again after it is back.";
const SAVED_WAITS = "Saved. It is used after the next restart of the console.";
const NO_GATE = "Saving needs a paired device: the chief of staff is off";
// The words of the Telegram card for the same case (TelegramSettings.tsx), with no detail.
const CHIEF_BROKEN = "Saving needs a paired device: the chief of staff does not start";
const NOT_WRITTEN = "Not saved: the settings file of your server could not be written.";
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
  // headless/wiring.ts headlessHoldWhy: the wiring's hold; with no wiring, headlessOffWhy).
  holdWhy?: () => string | null;
  now?: () => number;
  log?: (s: string) => void;
};

// No turn-off in this version: true is the only value.
const saveBody = z.object({ on: z.literal(true) }).strict();

const ALL_ON: EnvChanges = Object.fromEntries(NO_TERMINAL_KEYS.map((k) => [k, "1"]));

export function registerNoTerminalSettings(app: FastifyInstance, d: NoTerminalSettingsDeps): void {
  const env = d.env ?? process.env;
  const now = d.now ?? Date.now;
  const log = d.log ?? ((s: string) => console.warn(s));
  const bootAt = d.bootAt;
  const done = (restarting: boolean) => ({ ok: true as const, restarting, bootAt });
  // As the Telegram form (api.ts): the restarter's pending, else a restart from here.
  let restartedHere = false;
  const restarting = (): boolean => (d.restarter?.pending ? d.restarter.pending() : restartedHere);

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

  // Saved and not used yet: the file has the three keys "1", the running env does not.
  const savedNotUsed = async (): Promise<boolean> => {
    if (!d.envFile) return false;
    try { return noTerminalOn(await readEnvFileKeys(d.envFile)); } catch { return false; }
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

  // The machine check runs only when a save could follow: switches off, a gate that works, a
  // writable file, no restart pending, nothing saved that is not used yet. Else "ready" is false
  // and "why" gives the first reason. Saved and not used yet: "saved" true and no machine check
  // (the press, the same POST, restarts the console with no check) when the console can restart
  // itself, else no press and "why" says so.
  app.get("/api/settings/no-terminal", async () => {
    const on = noTerminalOn(env);
    // On: "why" is the boot's hold (new agents still start in a terminal), else null.
    if (on) return { on, ready: false, why: d.holdWhy?.() ?? null, canSave: false, bootAt };
    // Not all three on: "some" when one or two are on (agents/switches.mjs, the one reader).
    const some = NO_TERMINAL_KEYS.some((k) => switchOn(env[k])) ? { some: true as const } : {};
    const before = async (): Promise<string | null> => {
      if (!d.gate) return NO_GATE;
      if (d.gate.misconfigured !== null) return CHIEF_BROKEN;
      const file = d.envFile ? await envFileWritable(d.envFile) : { ok: false as const, why: "the console has no settings file (.env)" };
      if (!file.ok) return `Saving is off: ${file.why}`;
      return restarting() ? RESTARTING : null;
    };
    const stop = await before();
    if (stop !== null) return { on, ready: false, why: stop, canSave: false, ...some, bootAt };
    if (await savedNotUsed()) {
      return (await armedOk())
        ? { on, ready: true, why: null, canSave: true, saved: true, ...some, bootAt }
        : { on, ready: true, why: SAVED_WAITS, canSave: false, saved: true, ...some, bootAt };
    }
    const r = await readyForRead();
    if (!r.ready) return { on, ready: false, why: r.why, canSave: false, ...some, bootAt };
    return { on, ready: true, why: null, canSave: true, ...some, bootAt };
  });

  app.post("/api/settings/no-terminal", async (req, reply) => {
    if (!d.envFile) return reply.code(404).send({ error: "not found" });
    if (!d.gate) return reply.code(403).send(NEEDS_CHIEF);
    const caller = await gateUser(d.gate, req, reply);
    if (!caller) return reply;
    const b = saveBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: "The request was not understood." });
    if (noTerminalOn(env)) return done(false);
    if (envWriteBusy()) return reply.code(409).send({ error: BUSY });
    if (restarting()) return reply.code(409).send({ error: RESTARTING });
    // Saved by an earlier press and not used yet (no restart came, or it did not start): nothing
    // more to write; the restart is tried again.
    if (await savedNotUsed()) {
      const again = await restartNow();
      log(`[settings] agents with no terminal: saved before; ${again ? "the console restarts" : "restart the console to use it"}`);
      return done(again);
    }
    const file = await envFileWritable(d.envFile);
    if (!file.ok) return reply.code(409).send({ error: `Saving is off: ${file.why}` });
    const r = await fresh();
    if (!r.ready) {
      const why = r.why ?? NOT_READY.failed;
      log(`[settings] agents with no terminal not turned on: ${why}`);
      return reply.code(409).send({ error: why, why });
    }
    // The check took time: a save or a restart may have started meanwhile.
    if (envWriteBusy()) return reply.code(409).send({ error: BUSY });
    if (restarting()) return reply.code(409).send({ error: RESTARTING });
    try {
      await writeEnvFile(d.envFile, ALL_ON);
    } catch {
      // The writer's error names the file: not for the answer or the log.
      log("[settings] agents with no terminal not saved: the settings file could not be written");
      return reply.code(500).send({ error: NOT_WRITTEN });
    }
    const device = caller.device ?? "?";
    const scheduled = await restartNow();
    log(`[settings] agents with no terminal: turned on by device ${device}; ${scheduled ? "the console restarts" : "restart the console to use it"}`);
    return done(scheduled);
  });
}
