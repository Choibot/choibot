// bin/lib/msg.ts — `pnpm choibot msg <sub>`: messages to other agents through the
// console. JSON on stdout; errors on stderr with exit 1. The caller's identity
// comes from CHOIBOT_AGENT_ID/CHOIBOT_AGENT_PASS (or the user token in a human shell).
import { createConsoleClient, msg, CliError, defaultIo, type CliEnv } from "./client.js";
import type { Cli } from "./cli.js";
import { CLI_NAME } from "../../server/brand.js";

const HELP = `${CLI_NAME} msg — messages to other agents

  msg send --to <who> [--text "<message>"]
                    send a message; the text is --text or stdin.
                    at most 30 000 characters; each line counts 2 more (its indent)
                    <who>: an agent id, lead, master, coordinator or lead:<area>
                    prints {id, state, note[, reason]}
  msg peers         the agents you may write to
  msg log [--with <id>] [--n 20]
                    the messages you sent and got, new first, each with its state:
                    stored, delivering, delivered, waiting, expired or failed.
                    the console sends no notice when a state changes: read it here

  limits for an agent (429 above them): 30 messages a minute, 500 messages and
  2 MB in 24 h, 50 open messages to one receiver`;

const OFF = "messages are off: this console runs without the chief of staff (CHIEF_ENABLED=1)";

export type MsgDeps = {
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

const iso = (ms: unknown): unknown => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : ms);

export async function runMsg(sub: string | undefined, _rest: string[], overrides?: Partial<MsgDeps>): Promise<number> {
  const d: MsgDeps = { ...defaultIo(), ...overrides };
  const print = (v: unknown) => d.out(JSON.stringify(v, null, 2));
  const value = (name: string): string | undefined => {
    const v = d.flags[name];
    if (v === true || v === "") throw new CliError(`--${name} needs a value`);
    return v;
  };
  const client = () => createConsoleClient(d);

  try {
    switch (sub) {
      case "send": {
        const to = value("to");
        let text = value("text");
        if (to === undefined) throw new CliError("give --to and a text");
        if (text === undefined && !d.stdinIsTTY) text = await d.readStdin();
        if (text === undefined || text === "") throw new CliError("give --to and a text");
        const r = await client().call("POST", "/api/messages", { to, text });
        print({ id: r.id, state: r.state, ...(r.reason !== undefined ? { reason: r.reason } : {}), note: r.note });
        return 0;
      }
      case "peers": {
        print(await client().call("GET", "/api/messages/peers"));
        return 0;
      }
      case "log": {
        const q = new URLSearchParams();
        const w = value("with"), n = value("n");
        if (w !== undefined) q.set("with", w);
        if (n !== undefined) q.set("limit", n);
        const r = await client().call("GET", `/api/messages?${q.toString()}`);
        const list: Record<string, unknown>[] = Array.isArray(r) ? r : [];
        print(list.map((m) => ({
          id: m.id, at: iso(m.at), from: m.from, to: m.to, state: m.state, text: m.text,
          ...(m.reason !== undefined ? { reason: m.reason } : {}),
        })));
        return 0;
      }
      default:
        d.out(HELP);
        return 2;
    }
  } catch (e) {
    // No route at all (Next's HTML 404, no JSON body): the feature is off.
    if (e instanceof CliError && e.status === 404 && (e.body === null || e.body === undefined)) d.err(OFF);
    else d.err(msg(e));
    return 1;
  }
}
