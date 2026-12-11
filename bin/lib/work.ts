// bin/lib/work.ts — `pnpm choibot work <sub>`: a lead's own work list over the console API.
// The caller is the lead itself (its agent headers). No route of the page and no user token: the
// CLI gives no way to write as the user. Errors on stderr with exit 1.
import { createConsoleClient, msg, CliError, defaultIo, readStdinJson, type CliEnv } from "./client.js";
import type { Cli } from "./cli.js";
import { CLI_NAME } from "../../server/brand.js";
import { contextText } from "../../server/chief/work/text.js";
import type { Goal, OwnKind, WorkView } from "../../server/chief/work/types.js";
import { oneLine } from "../../server/text.js";

const HELP = `${CLI_NAME} work — the lead's work list

  list [--area <a>] [--json]   your list; --area: the list of one lead (the fleet master); --json: with --area, the view
  add                          add an item; JSON on stdin {"title", "note"?, "from"?, "after"?, "kind"?, "goal"?}; prints its id
  set <id>                     change an item; JSON on stdin {"title"?, "note"?, "after"?, "open"?, "kind"?, "goal"?}; null clears
  goals                        the goals of the user, one per line (id and name); only the user makes a goal
  kinds                        all kinds: the built-in ones, then the added ones (id and name)
  kinds add                    add a kind only when no kind fits; JSON on stdin {"name"}; prints its id
  link <id> <ref>              link a ticket, a worker or a pull request url to an item
  done <id> [line]             mark an item done
  drop <id> <line>             drop an item; the line says why
  dismiss <ticket> <line>      an answered ticket that is no work; the line says why

  kind: feature, bug, infra, chore, marketing, research, design or admin, or an added kind (its id or its name).
  goal: the id of a goal of the user (g1, g2, ...).`;

export type WorkDeps = {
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

export async function runWork(sub: string | undefined, rest: string[], overrides?: Partial<WorkDeps>): Promise<number> {
  const d: WorkDeps = { ...defaultIo(), ...overrides };
  const usage = (args: string): CliError => new CliError(`usage: ${CLI_NAME} work ${sub} ${args}`);
  const enc = encodeURIComponent;
  const id = (args: string): string => { if (!rest[0]) throw usage(args); return rest[0]; };
  const call = (method: "GET" | "POST", path: string, body?: unknown): Promise<any> => createConsoleClient(d).call(method, path, body);
  try {
    switch (sub) {
      case "list": {
        const { area, json } = d.flags;
        if (area === true) throw new CliError("--area needs an area name");
        if (json !== undefined && area === undefined) throw new CliError("--json needs --area <area>");
        if (typeof area === "string") {
          const view = (await call("GET", `/api/work/${enc(area)}`)) as WorkView;
          d.out(json === true ? JSON.stringify(view, null, 2) : contextText(view, { cli: CLI_NAME }));
        } else {
          d.out(String(((await call("GET", "/api/lead-work")) as { text: string }).text));
        }
        return 0;
      }
      case "add": {
        const r = await call("POST", "/api/lead-work/items", await readStdinJson(d, sub));
        d.out(String(r.item.id));
        return 0;
      }
      case "set": {
        const w = id("<id>");
        const r = await call("POST", `/api/lead-work/items/${enc(w)}`, await readStdinJson(d, sub));
        d.out(String(r.item.id));
        return 0;
      }
      case "goals": {
        const { goals } = (await call("GET", "/api/lead-work/goals")) as { goals: Goal[] };
        d.out(goals.length > 0 ? goals.map((g) => `${g.id}  ${oneLine(g.name)}`).join("\n") : "There is no goal yet: only the user makes one.");
        return 0;
      }
      case "kinds": {
        if (rest[0] === "add") {
          const r = (await call("POST", "/api/lead-work/kinds", await readStdinJson(d, "kinds add"))) as { kind: OwnKind };
          d.out(r.kind.id);
          return 0;
        }
        if (rest[0] !== undefined) throw usage("[add]");
        const { builtIn, kinds } = (await call("GET", "/api/lead-work/kinds")) as { builtIn: string[]; kinds: OwnKind[] };
        d.out([`built in: ${builtIn.join(", ")}`, ...(kinds.length > 0 ? kinds.map((k) => `${k.id}  ${oneLine(k.name)}`) : ["no added kind yet"])].join("\n"));
        return 0;
      }
      case "link": {
        if (!rest[0] || !rest[1]) throw usage("<id> <ref>");
        const r = await call("POST", `/api/lead-work/items/${enc(rest[0])}/link`, { ref: rest[1] });
        d.out(String(r.item.id));
        return 0;
      }
      case "done": {
        const w = id("<id> [line]");
        const line = rest.slice(1).join(" ").trim();
        const r = await call("POST", `/api/lead-work/items/${enc(w)}/done`, line ? { line } : {});
        d.out(String(r.item.id));
        return 0;
      }
      case "drop": {
        const w = id("<id> <line>");
        const line = rest.slice(1).join(" ").trim();
        if (!line) throw new CliError("a drop needs a line");
        const r = await call("POST", `/api/lead-work/items/${enc(w)}/drop`, { line });
        d.out(String(r.item.id));
        return 0;
      }
      case "dismiss": {
        const t = id("<ticket> <line>");
        const line = rest.slice(1).join(" ").trim();
        if (!line) throw new CliError("a dismiss needs a line");
        await call("POST", `/api/lead-work/dismiss/${enc(t)}`, { line });
        d.out(t);
        return 0;
      }
      default:
        d.out(HELP);
        return 2;
    }
  } catch (e) {
    d.err(msg(e));
    return 1;
  }
}
