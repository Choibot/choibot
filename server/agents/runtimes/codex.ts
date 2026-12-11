// server/agents/runtimes/codex.ts — the Codex runtime: a worker with no terminal, through the turn
// runner (turn-runner.cjs). The console starts `node -e <runner> -- turn <json>` in the holder of
// the worker (basic protection) or through the helper's `hspawn` (strong protection); the runner
// starts one `codex exec --json` per turn and speaks the console's side of Claude's message stream
// (headless/stream.ts). Codex has no hooks: the wiring posts the hooks of its status
// (headless/wiring.ts). A Codex agent never runs in a terminal.
//
// The program: the vendor's npm package, pinned in package.json and the lockfile. The console
// starts the binary of its platform part by its absolute path (codexBin). Only the part of the
// server's platform installs (each part has its "os" and "cpu"). CODEX_EXECUTABLE (an absolute
// path) is for tests: the made-up program of testdata/fake-codex.cjs. Only with it, CODEX_TEST_HOME (an
// absolute path) gives the Codex folder of a test instance (else: ~/.codex-agents of the account).
//
// RESTS ON THE PACKAGE LISTING, NOT ON A REAL RUN (the real-tool tests C1-C8 come later): the
// folder of the binary in a platform part (vendor/<target>/bin/codex), the folder of its search
// tool (vendor/<target>/codex-path), and that the agents' account can read the release's
// node_modules (C4).
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { hookToStatus } from "../hooks.js";
import type { AgentRuntime, ArgOpts, Preset } from "./types.js";

// The runner's code: one argument of `hspawn`. The helper takes an argument of at most 131071
// bytes with no control character but LF and TAB (deploy/choibot-agent-exec TEXT_MAX, text_ok).
export const ARG_MAX = 131_071;
export const RUNNER_CODE = readFileSync(new URL("./turn-runner.cjs", import.meta.url), "utf8");
// The JSON of the runner is a second argument: the agent's own text is in it. A longer one is
// refused with one line (a limit of this cut: the text goes in the argument, not in a file).
export const RUNNER_JSON_MAX = 120_000;
export const RUNNER_JSON_TOO_LARGE = "The instructions of this agent are too long for a Codex worker.";
// The id of the sign-in's run on the host of the workers (wiring.ts loginHost): never an agent id
// (an agent id is a UUID).
export const CODEX_LOGIN_ID = "codex-login";

const TARGETS: Record<string, string> = {
  "linux-x64": "x86_64-unknown-linux-musl",
  "linux-arm64": "aarch64-unknown-linux-musl",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
};

export type CodexProgram = { bin: string; version: string | null; pathDir: string | null; home?: string };

let found: { key: string; prog: CodexProgram | null } | null = null;

// The Codex program of this console, or null (no part for this platform, or not installed).
// Read once per value of CODEX_EXECUTABLE.
export function codexProgram(env: Record<string, string | undefined> = process.env): CodexProgram | null {
  const over = env.CODEX_EXECUTABLE?.trim() ?? "";
  const home = over ? env.CODEX_TEST_HOME?.trim() ?? "" : "";
  const key = `${over}|${home}|${process.platform}-${process.arch}`;
  if (found?.key === key) return found.prog;
  found = { key, prog: over ? overrideProgram(over, home) : packageProgram() };
  return found.prog;
}

function overrideProgram(bin: string, home: string): CodexProgram | null {
  if (!isAbsolute(bin) || !isFile(bin)) return null;
  return { bin, version: null, pathDir: null, ...(isAbsolute(home) ? { home } : {}) };
}

function packageProgram(): CodexProgram | null {
  const target = TARGETS[`${process.platform}-${process.arch}`];
  if (!target) return null;
  try {
    const req = createRequire(import.meta.url);
    const main = req.resolve("@openai/codex/package.json");
    const version = versionOf(main);
    const part = createRequire(main).resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`);
    const vendor = join(dirname(part), "vendor", target);
    const bin = join(vendor, "bin", "codex");
    if (!isFile(bin)) return null;
    const pathDir = join(vendor, "codex-path");
    return { bin, version, pathDir: isDir(pathDir) ? pathDir : null };
  } catch {
    return null;
  }
}

function versionOf(file: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : null;
  } catch { return null; }
}

function isFile(p: string): boolean { try { return statSync(p).isFile(); } catch { return false; } }
function isDir(p: string): boolean { try { return statSync(p).isDirectory(); } catch { return false; } }

// The runner's JSON (turn-runner.cjs reads it from argv). `id` names the agent's profile.
export function runnerJson(cfg: Record<string, unknown>): string {
  const json = JSON.stringify(cfg);
  if (Buffer.byteLength(json, "utf8") > RUNNER_JSON_MAX) throw new Error(RUNNER_JSON_TOO_LARGE);
  return json;
}

// The args of `node` for one mode of the runner.
export function runnerArgs(mode: "turn" | "login" | "status" | "logout", cfg: Record<string, unknown>): string[] {
  return ["-e", RUNNER_CODE, "--", mode, runnerJson(cfg)];
}

export function buildCodexArgs(preset: Preset, opts: ArgOpts = {}): string[] {
  const prog = codexProgram();
  if (!prog) throw new Error(CODEX_MISSING);
  return runnerArgs("turn", {
    bin: prog.bin,
    ...(prog.pathDir ? { pathDir: prog.pathDir } : {}),
    ...(prog.home ? { home: prog.home } : {}),
    ...(opts.id ? { id: opts.id } : {}),
    ...(preset.model ? { model: preset.model } : {}),
    ...(opts.resume ? { thread: opts.resume } : {}),
    ...(preset.systemPrompt ? { instructions: preset.systemPrompt } : {}),
    ...(prog.version ? { version: prog.version } : {}),
  });
}

export const CODEX_MISSING = "The Codex program is not on this server.";

// A Codex thread id (the runner says it at each init): as the runner's THREAD_RE.
const THREAD_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

export const codexRuntime: AgentRuntime = {
  id: "codex",
  // The runner is plain Node. The helper starts the bare word from the agents' PATH; the wiring
  // gives the local holder the console's own node (process.execPath).
  bin: () => "node",
  // Nothing to place: the runner makes the Codex folder of the account and the agent's profile.
  async prepare() { return {}; },
  buildArgs: buildCodexArgs,
  // The wiring posts SessionStart (a new thread), UserPromptSubmit (a turn takes a message) and
  // Stop (the end of a turn): the same map as Claude's hooks.
  hookToStatus,
  async canResume(rec) { return typeof rec.sessionId === "string" && THREAD_RE.test(rec.sessionId); },
  // No plan rail in this cut (the `todo_list` lines show in the thread).
  async readPlan() { return []; },
};
