// server/agents/codexthread.ts — the thread file of a Codex worker.
//
// Codex keeps its own thread in its own form. The console writes a thread file for the page from
// the runner's stream (runtimes/turn-runner.cjs), with only the lines that parseSessionLine
// (thread.ts) reads: the messages that a turn took (the runner's acks, as plain user lines), the
// answers and the steps, the ends of the steps, and the notes of a turn (system/turn_note: the
// tokens, an end that is not ok), and the numbers of a turn's usage (system/turn_usage, from the
// runner's result: only numbers, for the Usage page). The thread route reads it as it reads a Claude session file
// (threadfile.ts sessionFileFor), with the console's own open (sessionread.ts openTranscript).
//
// One file per agent, in the console's own folder: <the headless folder>/threads/<id>.jsonl (0700
// folder, 0600 file). A close and a reopen keep it (the host removes only its run folder); the
// full delete of the agent removes it. A console that stops between a write here and the host's
// saved read gives the same lines again: a line whose uuid is in the file already is not written
// again (the uuids of the file's tail, read once per agent).
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolveAppDataDir, type Env } from "../defaults.js";
import { isAgentId } from "../ids.js";

// The folder of the headless hosts: AGENT_HEADLESS_DIR, else <the console's data dir>/headless.
export function headlessRoot(env: Env = process.env): string {
  return env.AGENT_HEADLESS_DIR?.trim() || join(resolveAppDataDir(env), "headless");
}

export function codexThreadDir(env: Env = process.env): string {
  return join(headlessRoot(env), "threads");
}

export function codexThreadPath(id: string, env: Env = process.env): string {
  if (!isAgentId(id)) throw new Error("invalid agent id");
  return join(codexThreadDir(env), `${id}.jsonl`);
}

// A path in the thread folder of this console (the reader opens it with the console's own open).
export function isCodexThread(path: string, env: Env = process.env): boolean {
  const p = resolve(path);
  return dirname(p) === resolve(codexThreadDir(env)) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.jsonl$/.test(basename(p));
}

// A longer line of the runner is not a thread line (the runner cuts a step's output to 4000).
const LINE_MAX = 1 << 20;
const TAIL_BYTES = 256 << 10;
const SEEN_MAX = 2048;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// The thread line of one line of the runner, or null (a line of another kind).
export function threadLineOf(raw: string, now: () => number = Date.now): { uuid: string; line: string } | null {
  if (!raw || raw.length > LINE_MAX || raw.charCodeAt(0) !== 123 /* { */) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (isObj(v) && v.type === "result") return usageLineOf(v, now);
  if (!isObj(v) || typeof v.uuid !== "string" || !v.uuid || typeof v.timestamp !== "string") return null;
  if (v.type === "user") {
    // The ack of a message: a plain user line (the reader skips nothing of it).
    const { isReplay: _replay, ...rest } = v;
    return { uuid: v.uuid, line: JSON.stringify(rest) };
  }
  if (v.type === "assistant" || (v.type === "system" && v.subtype === "turn_note")) return { uuid: v.uuid, line: JSON.stringify(v) };
  return null;
}

// The turn's result with usage → a line of its numbers only (system/turn_usage; the page shows
// nothing of it, the Usage page counts it: server/tokens/reader.ts codexTurnTokens). The result
// line has no time: the console's own time of the end of the turn.
function usageLineOf(v: Obj, now: () => number): { uuid: string; line: string } | null {
  if (typeof v.uuid !== "string" || !v.uuid || !isObj(v.usage)) return null;
  const usage: Record<string, number> = {};
  for (const [k, n] of Object.entries(v.usage)) {
    if (/^[a-z_]{1,48}$/.test(k) && typeof n === "number" && Number.isFinite(n) && n >= 0) usage[k] = n;
  }
  if (Object.keys(usage).length === 0) return null;
  return { uuid: v.uuid, line: JSON.stringify({ type: "system", subtype: "turn_usage", uuid: v.uuid, timestamp: new Date(now()).toISOString(), usage }) };
}

export class CodexThreads {
  private seen = new Map<string, Set<string>>();

  constructor(private env: Env = process.env) {}

  // Appends the thread line of one runner line of agent `id`. Never throws (a failed write loses
  // one line of the page, never the turn).
  append(id: string, raw: string, warn: (line: string) => void = () => {}): void {
    const t = threadLineOf(raw);
    if (!t) return;
    try {
      const path = codexThreadPath(id, this.env);
      const seen = this.seenOf(id, path);
      if (seen.has(t.uuid)) return;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
      try {
        if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
        writeSync(fd, `${t.line}\n`);
      } finally { closeSync(fd); }
      seen.add(t.uuid);
      if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value as string);
    } catch (err) {
      warn(`codex thread ${id}: a line was not written (${err instanceof Error ? err.message.split("\n")[0] : "error"})`);
    }
  }

  // The full delete of the agent.
  remove(id: string): void {
    this.seen.delete(id);
    removeCodexThread(id, this.env);
  }

  private seenOf(id: string, path: string): Set<string> {
    let s = this.seen.get(id);
    if (s) return s;
    s = new Set(tailUuids(path));
    this.seen.set(id, s);
    return s;
  }
}

// The uuids of the last lines of a thread file (none when there is no file).
function tailUuids(path: string): string[] {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return []; }
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const out: string[] = [];
    for (const l of buf.toString("utf8").split("\n")) {
      const m = /"uuid":"([^"\\]{1,128})"/.exec(l);
      if (m) out.push(m[1]);
    }
    return out.slice(-SEEN_MAX);
  } catch { return []; } finally { closeSync(fd); }
}

// The thread file of an agent goes (its full delete). None: nothing to do.
export function removeCodexThread(id: string, env: Env = process.env): void {
  try { unlinkSync(codexThreadPath(id, env)); } catch { /* no file, or not an agent id */ }
}
