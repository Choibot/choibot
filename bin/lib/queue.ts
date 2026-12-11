// bin/lib/queue.ts — `pnpm choibot queue <sub>`: the decision queue over the console API.
// JSON on stdout; errors on stderr with exit 1.
import { lstatSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { consoleTokenOf, createConsoleClient, msg, CliError, defaultIo, readStdinJson, type CliEnv } from "./client.js";
import type { Cli } from "./cli.js";
import { CLI_NAME } from "../../server/brand.js";
import { envKey, envRead } from "../../server/names.mjs";
import { oneLine } from "../../server/text.js";
import { SITE_MAX_FILES } from "../../server/sites/check.js";
import { onHold } from "../../server/chief/queue/backlog.js";

const HELP = `${CLI_NAME} queue — the decision queue

  add               add an item; JSON on stdin; prints {id}
                    a site: {"kind": "site", "title", "body", "site": {"dir": "<folder>"}}: the
                    files of the folder are listed here (no link); prints {id, site}
                    a live example on another kind: "live": {"dir": "<folder>"}, listed the same way
                    a secret: {"kind": "question", "title", "body", "secret": {"name": "NAME",
                    "note"?}}: the user types the value in the ticket; you get "Saved NAME" or "No"
  show <id>         show one item
  list [--open] [--area a] [--mine]   list items (--open: open only; --mine: your own)
  withdraw <id>     withdraw one of your items
  recommend <id>    set your recommendation; JSON on stdin
  answer <id>       master: answer an item by rule; JSON on stdin (a downgrade reason goes to stderr)
  undo <id>         master: undo your own auto answer
  notice            a script of the console's own account adds a plain ticket; JSON on stdin:
                    {"title": one line, "body": at most 6 lines}; prints {id}; nobody waits for it

  A lead keeps the work of an answered item in its work list: \`${CLI_NAME} work\`.`;

// Same rule as the store: q + 8 base36. Keeps dot segments out of the URL path.
const ITEM_ID_RE = /^q[0-9a-z]{8}$/;
// The note of `queue show` for a ticket on hold (backlog.ts).
export const HOLD_NOTE = "This ticket is on hold: the user keeps it for later. Do not wait for it. Keep it open: the user answers it later.";

export type QueueDeps = {
  fetch: typeof fetch;
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  stderrIsTTY: boolean;
  out: (s: string) => void;
  err: (s: string) => void;
  env: CliEnv;
  flags: Cli["flags"];
  readFile: (p: string) => string | null;
  // The folder that a site's relative dir starts from (default: the current folder).
  cwd?: () => string;
};

const code = (e: unknown): string => (e as NodeJS.ErrnoException | undefined)?.code ?? "error";

// A site ticket (server/sites), or a live example (`part` "live"): this CLI runs as the agent and
// lists the files of the folder, as relative paths with forward slashes. No link is followed: a
// link is refused. The console is the authority: it checks each name and reads each file itself.
export function walkSite(cwd: string, dir: string, part: "site" | "live" = "site"): string[] {
  const top = resolve(cwd, dir);
  const shown = (rel: string) => (rel ? `${dir.replace(/\/+$/, "")}/${rel}` : dir);
  const stat = (rel: string) => {
    try {
      return lstatSync(rel ? `${top}/${rel}` : top);
    } catch (e) {
      throw new CliError(code(e) === "ENOENT" ? `${part}: ${shown(rel)} is not found` : `${part}: ${shown(rel)}: ${code(e)}`);
    }
  };
  const first = stat("");
  if (first.isSymbolicLink()) throw new CliError(`${part}: ${dir} is a link`);
  if (!first.isDirectory()) throw new CliError(`${part}: ${dir} is not a folder`);
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(rel ? `${top}/${rel}` : top).sort()) {
      const sub = rel ? `${rel}/${name}` : name;
      const st = stat(sub);
      if (st.isSymbolicLink()) throw new CliError(`${part}: ${shown(sub)} is a link`);
      if (st.isDirectory()) walk(sub);
      else if (st.isFile()) files.push(sub);
      else throw new CliError(`${part}: ${shown(sub)} is not a file or a folder`);
      if (files.length > SITE_MAX_FILES) throw new CliError(`${part}: ${dir} has more than ${SITE_MAX_FILES} files. The limit is ${SITE_MAX_FILES}.`);
    }
  };
  walk("");
  return files.sort();
}

// The body of `queue add`: for a site, and for a live example on any kind, the walk's own file
// list (a list that the agent sent is replaced). Any other body goes unchanged.
function withSiteFiles(body: any, cwd: string): any {
  const listed = (b: any, part: "site" | "live"): any => {
    const p = b?.[part];
    if (p === null || typeof p !== "object" || Array.isArray(p)) return b;
    const dir = p.dir;
    if (typeof dir !== "string" || dir === "") throw new CliError(`${part}: needs "dir", the folder of the ${part === "site" ? "site" : "live example"}`);
    return { ...b, [part]: { ...p, files: walkSite(cwd, dir, part) } };
  };
  return listed(body?.kind === "site" ? listed(body, "site") : body, "live");
}

function defaultDeps(): QueueDeps {
  return defaultIo();
}

export async function runQueue(sub: string | undefined, rest: string[], overrides?: Partial<QueueDeps>): Promise<number> {
  const d: QueueDeps = { ...defaultDeps(), ...overrides };
  const print = (v: unknown) => d.out(JSON.stringify(v, null, 2));
  const needId = () => {
    if (!rest[0]) throw new CliError(`usage: ${CLI_NAME} queue ${sub} <id>`);
    if (!ITEM_ID_RE.test(rest[0])) throw new CliError(`invalid item id: ${rest[0]}`);
    return rest[0];
  };
  const stdinJson = () => readStdinJson(d, sub);
  const flagValue = (name: string): string | undefined => {
    const v = d.flags[name];
    if (v === true || v === "") throw new CliError(`--${name} needs a value`);
    return v;
  };

  try {
    switch (sub) {
      case "add": {
        const body = withSiteFiles(await stdinJson(), (d.cwd ?? (() => process.cwd()))());
        const r = await createConsoleClient(d).call("POST", "/api/queue", body);
        print({ id: r.id, ...(typeof r.site === "string" ? { site: r.site } : {}), ...(r.note ? { note: r.note } : {}) });
        return 0;
      }
      case "show": {
        const id = needId();
        const item = await createConsoleClient(d).call("GET", `/api/queue/${id}`);
        print(item);
        // A page (rich part) is not in the JSON: say that the item has one and where the copy is.
        if (item?.html) d.err(`This item has a page (${item.html.bytes} bytes): the user sees it in the Queue. The body is the text of the ticket. The copy of the page: ${item.html.copy ?? "in the queue's store"}`);
        if (Array.isArray(item?.files) && item.files.length > 0) d.err(`This item has ${item.files.length} file(s) for the user to download: they are the copies of your files at the add.`);
        if (typeof item?.doc?.bytes === "number") d.err(`This item has a document (${item.doc.name}, ${item.doc.bytes} bytes): the user sees it in the Queue. It is the copy of your file at the add.`);
        // On hold (backlog.ts): the JSON says "snoozed" with the mark; the note says what it means.
        if (item && onHold(item)) d.err(HOLD_NOTE);
        return 0;
      }
      case "list": {
        const area = flagValue("area");
        const mine = d.flags.mine === true;
        const me = mine ? (flagValue("agent") || envRead(d.env, "AGENT_ID")) : undefined;
        if (mine && !me) throw new CliError(`--mine needs ${envKey("AGENT_ID")} or --agent <id>`);
        const q = `status=${d.flags.open === true ? "open" : "all"}${area ? `&area=${encodeURIComponent(area)}` : ""}`;
        const r = await createConsoleClient(d).call("GET", `/api/queue?${q}`);
        const items: any[] = Array.isArray(r?.items) ? r.items : [];
        // A ticket on hold is never "snoozed" here: it has no end, and it waits for the user.
        const shown = items.map((i) => (i && onHold(i) ? { ...i, status: "on hold" } : i));
        print(mine ? shown.filter((i) => i?.agentId === me) : shown);
        return 0;
      }
      case "withdraw": {
        const id = needId();
        print(await createConsoleClient(d).call("POST", `/api/queue/${id}/withdraw`));
        return 0;
      }
      case "recommend": {
        const id = needId();
        const body = await stdinJson();
        print(await createConsoleClient(d).call("POST", `/api/queue/${id}/recommend`, body));
        return 0;
      }
      case "answer": {
        const id = needId();
        const body = await stdinJson();
        const { downgraded, ...item } = await createConsoleClient(d).call("POST", `/api/queue/${id}/answer`, body);
        print(item);
        if (downgraded !== undefined) d.err(`downgraded: ${downgraded}`);
        return 0;
      }
      case "undo": {
        const id = needId();
        print(await createConsoleClient(d).call("POST", `/api/queue/${id}/undo`));
        return 0;
      }
      case "notice": {
        // The shell of an agent and a call in the name of one: an agent has `add`.
        if (envRead(d.env, "AGENT_ID") !== undefined || d.flags.agent !== undefined) {
          throw new CliError("queue notice is for a script of the console's own account. An agent uses `queue add`.");
        }
        const token = consoleTokenOf(d.env);
        if (!token) throw new CliError("the token of the console is not readable: run this as the console's own account, with the console started");
        const body = await stdinJson();
        const r = await createConsoleClient({ ...d, consoleToken: () => token }).callBare("POST", "/api/queue/notice", body);
        if (!ITEM_ID_RE.test(String(r.id))) throw new CliError("the console gave no ticket id");
        d.out(JSON.stringify({ id: r.id }));
        return 0;
      }
      default:
        d.out(HELP);
        return 2;
    }
  } catch (e) {
    // A script keeps the one line of a failure (a parse error can hold line ends).
    d.err(sub === "notice" ? oneLine(msg(e)) : msg(e));
    return 1;
  }
}
