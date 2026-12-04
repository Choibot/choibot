// bin/lib/secret.ts — `secret list` and `secret run`: an agent, a recurring task or a widget script
// uses a secret of Settings › Secrets by its name (the broker of the secrets design).
//   list  the names and notes. Never a value.
//   run   asks the console for the named values, then starts the command with each NAME as an
//         env variable of that one process. The value is never in an argv and never in this
//         process's env. stdout and stderr of the command go through the mask (`[secret NAME]`);
//         --raw gives the three streams to the command as they are.
// The two routes get ONLY the agent headers of the env: never a user token or the console token.
// So this file builds its requests itself, with no createConsoleClient (that one can send them).
// No error text of this file holds a value or the pass.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { constants as osConstants } from "node:os";
import type { Writable, Readable } from "node:stream";
import { agentHeadersFromEnv, consoleBase, CliError, defaultIo } from "./client.js";
import { flushed } from "./exit.js";
import type { MsgDeps } from "./msg.js";
import { createStreamMask } from "./secret-mask.mjs";
import { CLI_NAME } from "../../server/brand.js";
import { AGENT_TOKEN_HEADER } from "../../server/chief/auth.js";
import { envRead } from "../../server/names.mjs";
import { nameProblem, SECRET_ERR, SECRET_MANY_NAMES, SECRET_NAME_RE, SECRET_NAMES_PER_USE, valueProblem } from "../../server/secrets/rules.js";

export const SECRET_USAGE = `usage: ${CLI_NAME} secret list | secret run [--raw] NAME [NAME…] -- command [args…]`;
const NOT_AGENT = "This command is for an agent, a recurring task or a widget script.";
const OLD_WIDGET_RUNNER = "Update the server to use secrets in a widget script.";
const NO_SECRETS = "No secrets. The user adds them in Settings › Secrets.";

// Sent on to the command while it runs. SIGQUIT too: so it does not end this process with a core file.
const FORWARD: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];
// A signal of this list writes a core file of the process that it ends. This process holds the
// values in its memory, so it never raises one of them on itself: it ends with 128 + n.
const CORE_SIGNALS: ReadonlySet<string> = new Set(["SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGSEGV", "SIGXCPU", "SIGXFSZ", "SIGSYS"]);

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type SecretDeps = MsgDeps & {
  // The words after the first `--` of the raw argv (secretArgs): the command and its args.
  command: string[];
  spawn: SpawnFn;
  // Where the command's stdout and stderr go (through the mask).
  stdout: Writable;
  stderr: Writable;
  onSignal: (sig: NodeJS.Signals, handler: () => void) => void;
  offSignal: (sig: NodeJS.Signals, handler: () => void) => void;
  // Raises the command's end signal on this process (process.kill).
  kill: (pid: number, sig: NodeJS.Signals) => void;
};

// The raw words after `secret`: the part before the first `--` is for this command, the part
// after it is the command to run, unchanged (parseCli would take its flags).
export function secretArgs(words: readonly string[]): { sub: string | undefined; rest: string[]; command: string[] } {
  const cut = words.indexOf("--");
  const head = cut < 0 ? [...words] : words.slice(0, cut);
  return { sub: head[0], rest: head.slice(1), command: cut < 0 ? [] : words.slice(cut + 1) };
}

// An end of this command with a code and one line on stderr.
class Stop extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

type Answer = { ok: boolean; status: number; json: any };

export async function runSecret(sub: string | undefined, rest: string[], overrides?: Partial<SecretDeps>): Promise<number> {
  const d: SecretDeps = {
    ...defaultIo(),
    command: [],
    spawn: nodeSpawn as SpawnFn,
    stdout: process.stdout,
    stderr: process.stderr,
    onSignal: (sig, h) => { process.on(sig, h); },
    offSignal: (sig, h) => { process.off(sig, h); },
    kill: (pid, sig) => { process.kill(pid, sig); },
    ...overrides,
  };
  try {
    switch (sub) {
      case "list": {
        if (rest.length > 0 || d.command.length > 0) throw new Stop(2, SECRET_USAGE);
        return await list(d);
      }
      case "run":
        return await run(d, rest);
      case "--help":
      case "-h":
        d.out(SECRET_USAGE);
        return 0;
      default:
        throw new Stop(2, SECRET_USAGE);
    }
  } catch (e) {
    // Only the texts of this file and of consoleBase: another error's text can hold a value.
    if (e instanceof Stop) { d.err(e.message); return e.code; }
    if (e instanceof CliError) { d.err(e.message); return 1; }
    d.err("The secret command failed.");
    return 1;
  }
}

// The agent headers of the env (the id and the pass), or the reason why there are none.
function agentHeaders(d: SecretDeps): Record<string, string> {
  const h = agentHeadersFromEnv(d.env);
  if (h?.[AGENT_TOKEN_HEADER]) return h;
  // A widget script of a server from before the secrets gets no pass.
  throw new Stop(1, envRead(d.env, "WIDGET_DIR") ? OLD_WIDGET_RUNNER : NOT_AGENT);
}

async function ask(d: SecretDeps, headers: Record<string, string>, method: "GET" | "POST", path: string, body?: unknown): Promise<Answer> {
  const base = consoleBase(d.env);
  let res: Response;
  try {
    res = await d.fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? { ...headers } : { ...headers, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      // A redirect would send the pass to another address.
      redirect: "manual",
    });
  } catch {
    // The error of fetch is not printed: one fixed line.
    throw new Stop(1, `No answer from the console at ${base}.`);
  }
  let json: any = null;
  try { json = await res.json(); } catch { /* no JSON body */ }
  return { ok: res.status >= 200 && res.status < 300, status: res.status, json };
}

function refusal(a: Answer): Stop {
  const text = typeof a.json?.error === "string" && a.json.error.trim() ? a.json.error.trim().split(/\r?\n/)[0] : `The console answered with status ${a.status}.`;
  return new Stop(1, text);
}

const isName = (v: unknown): v is string => typeof v === "string" && SECRET_NAME_RE.test(v);

async function list(d: SecretDeps): Promise<number> {
  const a = await ask(d, agentHeaders(d), "GET", "/api/secrets/names");
  if (!a.ok) throw refusal(a);
  const secrets: unknown = a.json?.secrets;
  if (!Array.isArray(secrets)) throw new Stop(1, "The console gave an answer that is not valid.");
  const rows = secrets.filter((s) => isName(s?.name));
  if (rows.length === 0) { d.out(NO_SECRETS); return 0; }
  // Only the name and the note of each row: never another field of the answer.
  for (const s of rows) {
    const note = typeof s.note === "string" ? s.note.replace(/[\r\n]+/g, " ").trim() : "";
    d.out(note ? `${s.name}  ${note}` : s.name);
  }
  return 0;
}

async function run(d: SecretDeps, rest: string[]): Promise<number> {
  let raw = false;
  const names: string[] = [];
  for (const w of rest) {
    if (w === "--raw") { raw = true; continue; }
    // The rules of the store: also no reserved name (LD_PRELOAD, PATH…), so no request for one.
    if (nameProblem(w) !== null) throw new Stop(2, SECRET_USAGE);
    if (!names.includes(w)) names.push(w);
  }
  if (names.length === 0 || d.command.length === 0 || d.command[0] === "") throw new Stop(2, SECRET_USAGE);
  if (names.length > SECRET_NAMES_PER_USE) throw new Stop(2, SECRET_MANY_NAMES);

  const a = await ask(d, agentHeaders(d), "POST", "/api/secrets/use", { names });
  if (a.status === 404 && Array.isArray(a.json?.names)) {
    const known = (a.json.names as unknown[]).filter(isName);
    throw new Stop(2, `${SECRET_ERR.unknown} Names: ${known.length ? known.join(", ") : "none"}`);
  }
  if (!a.ok) throw refusal(a);
  const values: unknown = a.json?.values;
  // Only the asked names: a name that the answer adds stays out of the env.
  const pairs = names.map((name) => {
    const value = typeof values === "object" && values !== null ? (values as Record<string, unknown>)[name] : undefined;
    // The rules of the store: a string of 8 to 4096 bytes with no line break and no NUL. A shorter
    // value is one that the mask cannot mask.
    if (valueProblem(value) !== null) throw new Stop(1, `The console gave no valid value for ${name}.`);
    return { name, value: value as string };
  });
  return start(d, raw, pairs);
}

// One stream of the command through one mask. A closed target (a reader that went away: EPIPE)
// closes the source too, so the command gets the same end as with no mask between.
function pipeMasked(src: Readable, dst: Writable, pairs: { name: string; value: string }[]): void {
  const mask = createStreamMask(pairs);
  let broken = false;
  let waiting = false;
  dst.on("error", () => { broken = true; src.destroy(); });
  const write = (b: Buffer) => {
    if (broken || dst.destroyed || b.length === 0) return;
    if (!dst.write(b) && !waiting) {
      waiting = true;
      src.pause();
      dst.once("drain", () => { waiting = false; src.resume(); });
    }
  };
  src.on("data", (chunk: Buffer) => write(mask.push(chunk)));
  src.on("end", () => write(mask.end()));
  src.on("error", () => { /* the command's end comes through "close" */ });
}

function start(d: SecretDeps, raw: boolean, pairs: { name: string; value: string }[]): Promise<number> {
  const [cmd, ...args] = d.command;
  // The values go to the command through spawn's env only, never through process.env.
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const p of pairs) env[p.name] = p.value;
  let child: ChildProcess;
  try {
    child = d.spawn(cmd, args, { env, stdio: raw ? "inherit" : ["inherit", "pipe", "pipe"] });
  } catch {
    // Node's text of this error can hold the env.
    throw new Stop(1, `The command did not start: ${cmd}`);
  }
  return new Promise<number>((resolve) => {
    let startError: NodeJS.ErrnoException | undefined;
    const handlers = FORWARD.map((sig) => [sig, () => { child.kill(sig); }] as const);
    for (const [sig, h] of handlers) d.onSignal(sig, h);
    let hooked = true;
    const unhook = () => {
      if (!hooked) return;
      hooked = false;
      for (const [sig, h] of handlers) d.offSignal(sig, h);
    };
    child.on("error", (e: NodeJS.ErrnoException) => { if (child.pid === undefined) startError = e; });
    child.on("exit", unhook);
    if (!raw) {
      pipeMasked(child.stdout!, d.stdout, pairs);
      pipeMasked(child.stderr!, d.stderr, pairs);
    }
    // "close" comes after the end of the process and of both its streams.
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      unhook();
      void (async () => {
        await Promise.all([flushed(d.stdout), flushed(d.stderr)]);
        if (startError) {
          if (startError.code === "ENOENT") { d.err(`Command not found: ${cmd}`); resolve(127); return; }
          if (startError.code === "EACCES") { d.err(`Permission denied: ${cmd}`); resolve(126); return; }
          d.err(`The command did not start: ${cmd}`);
          resolve(1);
          return;
        }
        if (signal) {
          if (!CORE_SIGNALS.has(signal)) d.kill(process.pid, signal);
          // Here when this process lives on: an ignored signal (SIGPIPE), a test, a core signal.
          resolve(128 + (osConstants.signals[signal] ?? 0));
          return;
        }
        resolve(code ?? 1);
      })();
    });
  });
}
