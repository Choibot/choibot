// server/agents/headless/transport.ts — the holder side of a headless worker, behind one interface.
// The host (host.ts) keeps the console's part: the queue per id, the send log, the resend and the
// ack by uuid, the stream check, the size limit, the writer lock and the read place. A transport
// holds the worker's part: its folder, FIFO, out.jsonl and generation, its pid, exit code, passed
// ids and err.log, and the start and the stop of its program.
//   local (local.ts): the console's own user runs holder.sh in a systemd user scope (today's code).
//   helper: a root helper runs the holder as another user (h-verbs).
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// The state of a worker's program. holder: a holder can still write the exit code (local: a pid
// file of this boot). tool: the program runs. started: a program started and its end was not taken
// yet (local: the pid file is there). exit: the code that the holder wrote.
export type Alive = {
  holder: boolean;
  tool: boolean;
  started: boolean;
  gen: string | null;
  exit: { code: number; signal: string | null; at: number } | null;
};
// env: the program's whole environment (nothing of the console's own goes to it).
// claude: the one sign-in's launch (launch.ts `hspawn-claude`): the helper picks the Claude binary
// and adds the stream flags; `command` is then "" and `args` are only Claude's args. Only the
// helper transport runs it.
export type LaunchSpec = { id: string; cwd: string; command: string; args: string[]; env: Record<string, string | undefined>; claude?: { clone: string | null } };
export type LaunchResult = { ok: true } | { ok: false; why: string; code: number | null };
// buf: the bytes of out.jsonl at [from, from + buf.length); size: the length of the file now.
// ino: local only (the inode of out.jsonl).
export type Peeked = { gen: string; from: number; size: number; buf: Buffer; ino?: number };

export interface HolderTransport {
  readonly kind: "local" | "helper";
  lockFile(id: string): string;                 // the console's writer lock (its folder: the host makes it, 0700)
  known(id: string): boolean;                   // a folder of this id exists for this transport
  ids(): string[];                              // each id with a folder
  liveNow(id: string): boolean;                 // sync, cheap: the program of the last launch or attach runs
  alive(id: string): Promise<Alive>;
  // A reattach to a program that runs: the console's handles of it, and the output up to its end
  // is readable by peek when it resolves (local: at once).
  attach(id: string): Promise<void>;
  detach(id: string): void;                     // the console lets go of its handles of one id (no kill)
  drainBefore(id: string): Promise<void>;       // before a start, under the lock: what the host's drain of the old output needs
  passed(id: string): Promise<Set<string>>;     // the ids that the relay gave to the program
  launch(s: LaunchSpec): Promise<LaunchResult>; // a new generation, the env, the start, the wait for the pid
  write(id: string, frame: Buffer, cancelled?: () => boolean): Promise<void>; // one whole frame; rejects when it stops
  peek(id: string, gen: string | null, off: number, max: number, ino?: number): Peeked | null; // another gen or file: from its start
  // A drain read all that peek gives now: true when more can come for it (it waits for that),
  // false at the end of the output that was there. Only a transport whose output comes in a
  // stream has it (local: none, its file is all there).
  more?(id: string): Promise<boolean>;
  consumed(id: string, gen: string, off: number): void; // the host read out.jsonl up to off
  genNow(id: string): string | null;
  exitCode(id: string): Promise<number | null>; // the code that the holder wrote, now (no wait)
  taken(id: string): void;                      // the host reported the end of the program: not again
  errTail(id: string): Promise<string>;         // the last 64 KiB of err.log; "" for none; rejects when the read fails
  // A transport with an interrupt of its own. Without it, the host writes the control frame
  // through its write queue (one frame at a time).
  interrupt?(id: string): Promise<boolean>;
  stop(id: string): Promise<void>;              // the program and its scope go
  purge(id: string): Promise<void>;             // the worker's folder goes
  sweep(underLock: (id: string, f: () => void) => boolean): void; // clean-ups when a host is made
  close(): void;                                // the console stops: no kill, only the console's own handles
}

// The throw of a call that the console's stop cut (recovery.ts: no "error" for such a start).
export const CONSOLE_STOPS = "the console stops";

export const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

// The boot of this machine: a pid and a start time name one process only within one boot.
export const BOOT_ID = (() => {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || "-"; } catch { return "-"; }
})();

// The process is there, not a zombie, and the same one (its start time in /proc/<pid>/stat):
// a pid that the system gave to another process later is not the worker.
export function processLives(pid: number, start: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const s = readFileSync(`/proc/${pid}/stat`, "utf8");
    const f = s.slice(s.lastIndexOf(") ") + 2).split(" ");
    return f[0] !== "Z" && f[19] === start;
  } catch { return false; }
}

// A folder of a worker: 0700, a real folder (not a link).
export function ownDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  chmodSync(dir, 0o700);
}

export function atomicWrite(file: string, data: string): void {
  writeFileSync(`${file}.tmp`, data, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export const codeOf = (err: unknown) => (err as NodeJS.ErrnoException | null)?.code;
export const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const warn = (id: string, what: string, err?: unknown) =>
  console.warn(`[headless] ${id}: ${what}${err === undefined ? "" : `: ${messageOf(err)}`}`);
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
