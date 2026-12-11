// bin/lib/service.ts — `choibot service <sub>`: an agent proposes a long-running program and
// reads its state. The console's routes check every value and make the person's ticket; this
// file only shapes the request and prints the answer. It has no verb that starts, stops or
// removes a service: those presses belong to the person, on the page. `restart` only asks: the
// console restarts a running service, at most once in 10 minutes (svc/manager.ts restartNotByPerson).
// The program's own arguments follow the first `--`; bin/choibot.ts splits there before any flag
// parsing, so two --setting flags stay two and the flags of the program stay its own.
import { resolve } from "node:path";
import { createConsoleClient, msg, CliError, defaultIo, type CliEnv } from "./client.js";
import type { Cli } from "./cli.js";
import { CLI_NAME } from "../../server/brand.js";

export const SERVICE_HELP = `${CLI_NAME} service — long-running programs you propose

  service add <name> --dir <folder> --about "<one line>" [--setting K=V]… [--memory MB] -- <program> [args…]
                    propose a program; the person gets a ticket and decides. Prints {id, ticketId}.
                    Everything after the first -- is the program and its arguments, unchanged.
  service update <name> …
                    propose a new version of a service (same words as add)
  service status <name>
                    the state of one service
  service logs <name>
                    the last log lines of one service
  service restart <name>
                    restart a service that runs (one restart in 10 minutes). A stopped or
                    failed service stays down: the person starts it on the Server page.
  service list      all services`;

export type ServiceDeps = {
  fetch: typeof fetch;
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  stderrIsTTY: boolean;
  out: (s: string) => void;
  err: (s: string) => void;
  env: CliEnv;
  flags: Cli["flags"];
  readFile: (p: string) => string | null;
};

const VALUE_FLAGS = new Set(["dir", "about", "setting", "memory"]);

type Shaped = { name: string; dir: string; about: string; argv: string[]; settings: Record<string, string>; memoryMb?: number };

// The words of add and update: one name, the flags above, and the tail as argv.
function shape(verb: string, raw: string[], tail: string[]): Shaped {
  const usage = `usage: ${CLI_NAME} service ${verb} <name> --dir <folder> --about "<one line>" [--setting K=V] [--memory MB] -- <program> [args…]`;
  const words: string[] = [];
  const seen: Record<string, string | undefined> = {};
  // A Map: each key the caller writes reaches the server, which checks it.
  const settings = new Map<string, string>();
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (!w.startsWith("--")) { words.push(w); continue; }
    const key = w.slice(2);
    if (!VALUE_FLAGS.has(key)) throw new CliError(`unknown flag: ${w}`);
    const v = raw[++i];
    if (v === undefined) throw new CliError(`${w} needs a value`);
    if (key === "setting") {
      const eq = v.indexOf("=");
      if (eq < 1) throw new CliError(`--setting needs K=V, got: ${v}`);
      const k = v.slice(0, eq);
      if (settings.has(k)) throw new CliError(`--setting ${k} given twice`);
      settings.set(k, v.slice(eq + 1));
    } else {
      if (seen[key] !== undefined) throw new CliError(`--${key} given twice`);
      seen[key] = v;
    }
  }
  if (words.length !== 1) throw new CliError(usage);
  if (seen.dir === undefined || seen.dir === "") throw new CliError("--dir <folder> is required");
  if (seen.about === undefined || seen.about === "") throw new CliError('--about "<one line>" is required');
  let memoryMb: number | undefined;
  if (seen.memory !== undefined) {
    if (!/^[1-9][0-9]{0,8}$/.test(seen.memory)) throw new CliError("--memory needs a positive whole number of MB");
    memoryMb = Number(seen.memory);
  }
  if (tail.length === 0) throw new CliError("the program is required after --");
  return { name: words[0], dir: resolve(process.cwd(), seen.dir), about: seen.about, argv: [...tail], settings: Object.fromEntries(settings), ...(memoryMb !== undefined ? { memoryMb } : {}) };
}

export async function runService(raw: string[], tail: string[], overrides?: Partial<ServiceDeps>): Promise<number> {
  const d: ServiceDeps = { ...defaultIo(), ...overrides };
  const print = (v: unknown) => d.out(JSON.stringify(v, null, 2));
  const client = () => createConsoleClient({ ...d, flags: {} });
  const verb = raw[0];
  try {
    switch (verb) {
      case "add":
      case "update": {
        const s = shape(verb, raw.slice(1), tail);
        const r = await client().call("POST", "/api/svc/proposals", { ...s, update: verb === "update" });
        print({ id: r.id, ticketId: r.ticketId });
        return 0;
      }
      case "status":
      case "logs":
      case "restart": {
        const rest = raw.slice(1);
        if (rest.length !== 1 || rest[0].startsWith("--")) throw new CliError(`usage: ${CLI_NAME} service ${verb} <name>`);
        const name = encodeURIComponent(rest[0]);
        // The whole path stands in each call: the access test reads the calls of this folder.
        if (verb === "status") { print(await client().call("GET", `/api/svc/services/${name}`)); return 0; }
        if (verb === "restart") { await client().call("POST", `/api/svc/services/${name}/agent-restart`, {}); d.out(`restarted ${rest[0]}`); return 0; }
        const r = await client().call("GET", `/api/svc/services/${name}/logs`);
        for (const line of Array.isArray(r?.lines) ? r.lines : []) d.out(String(line));
        return 0;
      }
      case "list": {
        if (raw.length > 1) throw new CliError(`usage: ${CLI_NAME} service list`);
        print(await client().call("GET", "/api/svc/services"));
        return 0;
      }
      case undefined:
        d.out(SERVICE_HELP);
        return 2;
      case "--help":
      case "-h":
        d.out(SERVICE_HELP);
        return 0;
      default:
        throw new CliError(`unknown verb: ${verb}`);
    }
  } catch (e) {
    d.err(msg(e));
    return 1;
  }
}
