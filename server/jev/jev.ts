// server/jev/jev.ts — the one outgoing path of the console's own jev checks (TypeSafe's Jev, a typed
// judge: yes/no, one of N, a score). Two checks use it: the rule check before a wake (rulefit.ts) and
// the ticket checks at add (ticketcheck.ts). Off by default: Settings > TypeSafe checks writes the
// .env key TYPESAFE_CHECKS ("1" on), read at each call.
//
// The console finds jev as server/issues/guess.ts always did: ~/.local/bin/jev, else `jev` on PATH. It
// keeps no key: jev reads its own ($TYPESAFE_API_KEY, else ~/.config/typesafe/api_key); the console
// only looks whether one of them is there (it never reads the file).
//
// What leaves the machine: only the `state` a check gives jevBatch, after the secret mask
// (server/secrets/mask.ts) — see jevBatch. Each failure (no program, an exit code, bad JSON, the time
// limit) gives null, and the caller then does what the console did before the checks.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { maskDeep } from "../secrets/mask.js";

export const CHECKS_KEY = "TYPESAFE_CHECKS";
// The brainstorm's real calls (w193, made-up text): median 0.36 s, max 0.56 s.
export const JEV_TIMEOUT_MS = 4000;
// One request holds about 32,000 tokens; the checks stay far below it.
export const JEV_STATE_MAX = 60_000;

type Env = Record<string, string | undefined>;

export function checksOn(env: Env = process.env): boolean {
  return env[CHECKS_KEY] === "1";
}

// The jev program: ~/.local/bin/jev (a systemd user service's PATH may lack ~/.local/bin), else the
// first `jev` on PATH that this user may run. null: none.
export function jevPath(env: Env = process.env, home: string = homedir()): string | null {
  const local = join(home, ".local", "bin", "jev");
  if (existsSync(local)) return local;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, "jev");
    try { accessSync(p, constants.X_OK); return p; } catch { /* next */ }
  }
  return null;
}

// Why the checks cannot run on this machine: no program, or no key that jev can find. null: they can.
export type JevMissing = "program" | "key" | null;
export function jevMissing(env: Env = process.env, home: string = homedir()): JevMissing {
  if (jevPath(env, home) === null) return "program";
  if (!(env.TYPESAFE_API_KEY ?? "").trim() && !existsSync(join(home, ".config", "typesafe", "api_key"))) return "key";
  return null;
}

// The switch is on and jev can run: a check may call it.
export function jevReady(env: Env = process.env, home: string = homedir()): boolean {
  return checksOn(env) && jevMissing(env, home) === null;
}

// Runs jev with these arguments; resolves its stdout, rejects on an exit code or the time limit.
export type JevRunner = (args: string[], timeoutMs: number) => Promise<string>;

// The env of jev: only what it needs. The program starts through `/usr/bin/env node` (PATH), and it
// finds its key in TYPESAFE_API_KEY or under HOME, and its address in TYPESAFE_BASE_URL. No other value
// of the console's env goes to it.
export const JEV_ENV_KEYS = ["PATH", "HOME", "TYPESAFE_API_KEY", "TYPESAFE_BASE_URL"] as const;
export function jevEnv(env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of JEV_ENV_KEYS) {
    const v = env[k];
    if (v !== undefined) out[k] = v;
  }
  return out;
}

// One jev program. stdin is /dev/null: jev reads a state from a stdin that is not a terminal, and an
// open empty pipe fails that read (EAGAIN). It settles at the time limit itself, also when a child of
// jev keeps stdout open after the kill (then "close" comes late or never).
export function runJev(bin: string, args: string[], timeoutMs: number, env: Env = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      f();
    };
    const child: ChildProcessByStdio<null, Readable, null> = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"], env: jevEnv(env) as unknown as NodeJS.ProcessEnv });
    const stop = (why: string) => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      settle(() => reject(new Error(why)));
    };
    const timer = setTimeout(() => stop(`jev stopped at the time limit (${timeoutMs} ms)`), timeoutMs);
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      out += c;
      if (out.length > 1024 * 1024) stop("jev wrote more than 1 MB");
    });
    child.on("error", (e) => settle(() => reject(e)));
    child.on("close", (code, signal) =>
      settle(() => (code === 0 ? resolve(out) : reject(new Error(`jev ended with ${code ?? signal}`)))));
  });
}
export const execJev: JevRunner = (args, timeoutMs) => runJev(jevPath() ?? "jev", args, timeoutMs);

export type JevQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> };
export type JevAnswer = { noul?: number; choice?: string; confidence?: number };

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

// At most this many jev programs run at once (each is a node process); a call above it is not made
// (null), so a burst (the re-add of the open items at boot) cannot fill the memory of a small server.
export const JEV_PARALLEL_MAX = 2;
let running = 0;

// One `jev batch` call: the questions run in parallel over one state. The whole request (the state and
// the questions, whose options can hold ticket titles) is masked here, so no secret of the Secrets
// store leaves; a request over JEV_STATE_MAX characters is not sent. The request file is in a new 0600
// temp folder, removed after the call. null: no answer (any failure, or JEV_PARALLEL_MAX calls running).
export async function jevBatch(state: unknown, questions: Record<string, JevQuestion>,
  o: { run?: JevRunner; timeoutMs?: number } = {}): Promise<Record<string, JevAnswer> | null> {
  if (Object.keys(questions).length === 0) return null;
  const body = JSON.stringify(maskDeep({ state, questions }));
  if (body.length > JEV_STATE_MAX) return null;
  if (running >= JEV_PARALLEL_MAX) return null;
  running++;
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "console-jev-"));
    const file = join(dir, "batch.json");
    await writeFile(file, body, { mode: 0o600 });
    const out = JSON.parse(await (o.run ?? execJev)(["batch", file, "--raw"], o.timeoutMs ?? JEV_TIMEOUT_MS)) as { answers?: unknown };
    if (!out || typeof out.answers !== "object" || out.answers === null) return null;
    const answers: Record<string, JevAnswer> = {};
    for (const id of Object.keys(questions)) {
      const a = (out.answers as Record<string, unknown>)[id] as Record<string, unknown> | undefined;
      if (!a || typeof a !== "object") continue;
      answers[id] = {
        ...(num(a.noul) !== undefined ? { noul: num(a.noul) } : {}),
        ...(typeof a.choice === "string" ? { choice: a.choice } : {}),
        ...(num(a.confidence) !== undefined ? { confidence: num(a.confidence) } : {}),
      };
    }
    return answers;
  } catch {
    return null;
  } finally {
    running--;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => { /* tmp */ });
  }
}

// The words of a ticket page for a check: no comment, no <style> or <script>, no tags, the common
// entities, one space between words, at most `max` characters. One pass by hand, so the time grows
// with the page size only: tag patterns on the raw page took the square of it on a page of "<" with
// no ">". An open comment, <style> or <script> (no end) hides the rest of the page, as in a browser; a
// "<" with no ">" after it stays as text.
export function pageText(html: string, max = 6000): string {
  const low = html.toLowerCase();
  const parts: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) { parts.push(html.slice(i)); break; }
    parts.push(html.slice(i, lt), " ");
    if (low.startsWith("<!--", lt)) {
      const end = low.indexOf("-->", lt + 4);
      if (end === -1) break;
      i = end + 3;
      continue;
    }
    const raw = /^<(style|script)(?!\w)/.exec(low.slice(lt, lt + 8));
    if (raw) {
      const close = low.indexOf(`</${raw[1]}`, lt + 1);
      const gt = close === -1 ? -1 : low.indexOf(">", close);
      if (gt === -1) break;
      i = gt + 1;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) { parts.push(html.slice(lt)); break; }
    i = gt + 1;
  }
  return parts.join("")
    .replace(/&nbsp;/gi, " ").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'").replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

// Jev is not sure of a yes/no from here to here (the user's rule for jev).
export const NOT_SURE_LOW = 0.2;
export const NOT_SURE_HIGH = 0.8;
// A one-of-N pick is sure from this confidence.
export const CHOICE_SURE = 0.7;
