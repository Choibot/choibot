// `queue notice`: a script of the console's own account adds a notice. Unit tests with a fake
// fetch, then the real command in a copy of the install with the env of a small timer unit.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CONSOLE_HEADER } from "../../server/chief/auth.js";
import { withInstallPort, type CliEnv } from "./client.js";
import { runQueue, type QueueDeps } from "./queue.js";

const TOKEN = "n".repeat(43);
const TEXT = { title: "The backup is old", body: "The last one is from Monday.\nLook at the disk." };
const AGENT_ERR = "queue notice is for a script of the console's own account. An agent uses `queue add`.";
const TOKEN_ERR = "the token of the console is not readable: run this as the console's own account, with the console started";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "queue-notice-")); dirs.push(d); return d; };

function world(o: Partial<QueueDeps> & { status?: number; answer?: unknown; token?: string | null } = {}) {
  const { status = 200, answer = { id: "q7k2m9x1a" }, token = TOKEN, ...over } = o;
  const chief = tmp();
  if (token !== null) writeFileSync(join(chief, "console-token"), `${token}\n`, { mode: 0o600 });
  const calls: { line: string; body: unknown; headers: Record<string, string> }[] = [];
  const out: string[] = [], err: string[] = [];
  let reads = 0;
  const deps: Partial<QueueDeps> = {
    fetch: (async (url: string | URL, init?: RequestInit) => {
      calls.push({ line: `${init?.method} ${String(url)}`, body: JSON.parse(String(init?.body)), headers: init?.headers as Record<string, string> });
      return new Response(JSON.stringify(answer), { status });
    }) as typeof fetch,
    readStdin: async () => { reads++; return JSON.stringify(TEXT); }, stdinIsTTY: false, stderrIsTTY: false,
    out: (s) => out.push(s), err: (s) => err.push(s),
    env: { HOME: "/nonexistent/queue-test-home", PORT: "4321", CHIEF_DATA_DIR: chief }, flags: {}, readFile: () => null,
    ...over,
  };
  return { calls, out, err, chief, reads: () => reads, run: () => runQueue("notice", [], deps), deps };
}
// Each failure: exit 1, nothing on stdout, one line on stderr, no token in it.
const fails = async (w: ReturnType<typeof world>, text: string | RegExp) => {
  expect(await w.run()).toBe(1);
  expect(w.out).toEqual([]);
  expect(w.err).toHaveLength(1);
  expect(w.err[0]).not.toMatch(/\n/);
  expect(w.err[0]).not.toContain(TOKEN);
  if (typeof text === "string") expect(w.err[0]).toBe(text); else expect(w.err[0]).toMatch(text);
};

describe("queue notice", () => {
  it("sends the JSON of stdin with the console token alone and prints {id} on one line", async () => {
    const w = world();
    expect(await w.run()).toBe(0);
    expect(w.calls).toEqual([{ line: "POST http://127.0.0.1:4321/api/queue/notice", body: TEXT, headers: { [CONSOLE_HEADER]: TOKEN, "content-type": "application/json" } }]);
    expect(w.out).toEqual(['{"id":"q7k2m9x1a"}']);
    expect(w.err).toEqual([]);
  });

  it("never sends a person's token, from a flag, the env or the file", async () => {
    const w = world({ stderrIsTTY: true, flags: { "user-token": "u".repeat(43) }, readFile: () => "u".repeat(43) });
    w.deps.env = { ...w.deps.env, CHOIBOT_USER_TOKEN: "u".repeat(43) };
    expect(await w.run()).toBe(0);
    expect(Object.keys(w.calls[0].headers).sort()).toEqual(["content-type", CONSOLE_HEADER]);
  });

  it("is refused in an agent's env, under both names and also with an empty id; nothing is read or sent", async () => {
    for (const mark of [{ CHOIBOT_AGENT_ID: "a1" }, { CHOIBOT_AGENT_ID: "a1" }, { CHOIBOT_AGENT_ID: "" }]) {
      const w = world();
      w.deps.env = { ...w.deps.env, ...mark };
      await fails(w, AGENT_ERR);
      expect([w.calls, w.reads()]).toEqual([[], 0]);
    }
    // --agent names another identity: it is refused too, not dropped.
    const f = world({ flags: { agent: "a1" } });
    await fails(f, AGENT_ERR);
    expect(f.calls).toEqual([]);
  });

  it("is refused when the token file is not there or is no token; nothing is read or sent", async () => {
    for (const token of [null, "not a token", ""]) {
      const w = world({ token });
      await fails(w, TOKEN_ERR);
      expect([w.calls, w.reads()]).toEqual([[], 0]);
    }
  });

  it("no JSON on stdin and a terminal as stdin: one line, nothing is sent", async () => {
    for (const bad of ["", "{nope", "{\n  \"title\": \"x\",\n  oops\n}", '{"title":"a\nb"}']) {
      const w = world({ readStdin: async () => bad });
      await fails(w, /^invalid JSON on stdin: /);
      expect(w.calls).toEqual([]);
    }
    const t = world({ stdinIsTTY: true });
    await fails(t, "notice reads JSON on stdin");
    expect(t.calls).toEqual([]);
  });

  it("each refusal of the console is its own words on one line", async () => {
    for (const [status, text] of [
      [400, "body must be at most 6 lines"], [403, "only a script of the console's own account"],
      [429, "20 notices are open. Close some first."], [503, "this console has no token for scripts: see its log, then start it again"],
    ] as const) await fails(world({ status, answer: { error: text } }), text);
    await fails(world({ status: 502, answer: "x" }), "HTTP 502");
    await fails(world({ status: 500, answer: { error: "two\nlines" } }), "two lines");
    await fails(world({ fetch: (async () => { throw new Error("connect\nrefused"); }) as typeof fetch }), "console unreachable at http://127.0.0.1:4321: connect refused");
  });

  it("an answer with no id is a failure, not a ticket", async () => {
    for (const answer of [{}, { id: 7 }, { id: "x" }]) await fails(world({ answer }), "the console gave no ticket id");
  });

  it("the help names it", async () => {
    const w = world();
    expect(await runQueue(undefined, [], w.deps)).toBe(2);
    expect(w.out.join("\n")).toMatch(/^ {2}notice {12}\S/m);
  });
});

// The install is a copy, so its settings file is a file of this test: the command must find the port
// and the token with no more than the env of a small timer unit, from a folder that is not the install.
describe("the command, as a timer runs it", () => {
  const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  it.each([["bin/choibot.ts"], ["bin/choibot.ts"]])("%s works with PATH, HOME and LANG alone, from another folder", async (entry) => {
    const install = join(tmp(), "app"), home = tmp(), away = tmp();
    for (const d of ["bin", "server", "src/lib"]) cpSync(join(ROOT, d), join(install, d), { recursive: true, filter: (f) => !/\.test\.tsx?$/.test(f) });
    for (const f of ["package.json", "tsconfig.json"]) cpSync(join(ROOT, f), join(install, f));
    symlinkSync(join(ROOT, "node_modules"), join(install, "node_modules"));
    const chief = join(home, ".local", "share", "choibot", "chief");
    mkdirSync(chief, { recursive: true, mode: 0o700 });
    writeFileSync(join(chief, "console-token"), `${TOKEN}\n`, { mode: 0o600 });
    const seen: unknown[] = [];
    const server = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        seen.push({ line: `${req.method} ${req.url}`, token: req.headers[CONSOLE_HEADER], body: JSON.parse(b) });
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: "q7k2m9x1a" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = String((server.address() as AddressInfo).port);
      writeFileSync(join(install, ".env"), `PORT=${port}\n`);
      const env = { PATH: process.env.PATH ?? "", HOME: home, LANG: "C.UTF-8" };
      // Before the command runs: with this env it takes the port of the test, not the default one.
      expect(withInstallPort(env as unknown as CliEnv, install).PORT).toBe(port);
      const r = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
        const child = spawn(join(install, "node_modules", ".bin", "tsx"), [join(install, entry), "queue", "notice"], { cwd: away, env: env as unknown as NodeJS.ProcessEnv, timeout: 60_000 });
        let out = "", err = "";
        child.stdout.on("data", (d: Buffer) => (out += d));
        child.stderr.on("data", (d: Buffer) => (err += d));
        child.on("error", (e) => resolve({ code: null, out, err: String(e) }));
        child.on("close", (code) => resolve({ code, out, err }));
        child.stdin.end(JSON.stringify(TEXT));
      });
      expect(r).toEqual({ code: 0, out: '{"id":"q7k2m9x1a"}\n', err: "" });
      expect(seen).toEqual([{ line: "POST /api/queue/notice", token: TOKEN, body: TEXT }]);
    } finally {
      server.close();
    }
  }, 90_000);
});
