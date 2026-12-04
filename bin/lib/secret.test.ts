// bin/lib/secret.test.ts — `secret list` and `secret run`: a fake console (fetch) and real child
// processes (node -e). The values here are made up. The last part runs bin/choibot.ts as a process.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { maskText } from "./secret-mask.mjs";
import { envKeys } from "../../server/names.mjs";
import { runSecret, secretArgs, type SecretDeps } from "./secret.js";

const PASS = "fake-pass-test-0001";
const USER_TOKEN = "fake-user-token-test-0001";
const VALUES: Record<string, string> = {
  HELIUS_RPC_URL: "https://fake-rpc.test/key-0001?a=1",
  COINGECKO_API_KEY: "fake-cg-key-test-0002",
  DUNE_API_KEY: "fake-dune-key-test-0003",
};
const NODE = process.execPath;
const node = (js: string, ...args: string[]): string[] => [NODE, "-e", js, ...args];

// The env of the machine can hold a key with a test name: the children of this file start with
// no such key, and no check prints the machine's value.
const OUTER: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const n of [...Object.keys(VALUES), "ALCHEMY_API_KEY"]) { OUTER[n] = process.env[n]; delete process.env[n]; }
});
afterAll(() => {
  for (const [n, v] of Object.entries(OUTER)) if (v !== undefined) process.env[n] = v;
});
const USAGE = /^usage: \S+ secret list \| secret run \[--raw\] NAME \[NAME…\] -- command \[args…\]$/;

type Call = { method: string; path: string; body: any; headers: Record<string, string> };
type Route = (body: any) => { status?: number; body?: unknown; raw?: string };

// The console's use route over a store of `store`: the asked values, or the 404 of an unknown name.
const useRoute = (store: Record<string, string> = VALUES): Route => (body) => {
  const missing = (body.names as string[]).filter((n) => !(n in store));
  if (missing.length) return { status: 404, body: { error: "No secret with this name.", missing, names: Object.keys(store) } };
  return { body: { values: Object.fromEntries((body.names as string[]).map((n) => [n, store[n]])) } };
};

function sink() {
  const chunks: Buffer[] = [];
  const w = new Writable({ write(c: Buffer, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  return { w, buf: () => Buffer.concat(chunks), text: () => Buffer.concat(chunks).toString("utf8") };
}

function world(routes: Record<string, Route>, o: Partial<SecretDeps> = {}) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const log: string[] = [];
  const handlers = new Map<string, () => void>();
  const kills: { pid: number; sig: string }[] = [];
  const stdout = sink();
  const stderr = sink();
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname, body, headers: { ...(init?.headers ?? {}) } as Record<string, string> });
    const h = routes[`${method} ${u.pathname}`];
    const r = h ? h(body) : { status: 404, raw: "<!DOCTYPE html><title>404</title>" };
    return new Response(r.raw ?? JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  const deps: Partial<SecretDeps> = {
    fetch: f, readStdin: async () => "", stdinIsTTY: false, stderrIsTTY: false,
    out: (s) => out.push(s), err: (s) => err.push(s),
    env: { HOME: "/nonexistent/secret-test-home", PORT: "4321", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: PASS },
    flags: {}, readFile: () => null,
    command: [], spawn: nodeSpawn, stdout: stdout.w, stderr: stderr.w,
    onSignal: (s, h) => { log.push(`on:${s}`); handlers.set(s, h); },
    offSignal: (s, h) => { log.push(`off:${s}`); if (handlers.get(s) === h) handlers.delete(s); },
    kill: (pid, sig) => { log.push(`kill:${sig}`); kills.push({ pid, sig }); },
    ...o,
  };
  // Everything the CLI and the command wrote, for the check that no pass and no value shows.
  const all = () => [...out, ...err, stdout.text(), stderr.text()].join("\n");
  return { calls, out, err, log, handlers, kills, stdout, stderr, deps, all };
}

const noSecretShown = (text: string) => {
  expect(text).not.toContain(PASS);
  expect(text).not.toContain(USER_TOKEN);
  for (const v of Object.values(VALUES)) expect(text).not.toContain(v);
};

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("secretArgs: the raw split at the first --", () => {
  it("keeps the words after the first -- as the command, unchanged", () => {
    expect(secretArgs(["run", "--raw", "HELIUS_RPC_URL", "--", "cmd", "--help", "--", "-x"]))
      .toEqual({ sub: "run", rest: ["--raw", "HELIUS_RPC_URL"], command: ["cmd", "--help", "--", "-x"] });
  });
  it("gives an empty command when there is no --", () => {
    expect(secretArgs(["run", "HELIUS_RPC_URL"])).toEqual({ sub: "run", rest: ["HELIUS_RPC_URL"], command: [] });
    expect(secretArgs([])).toEqual({ sub: undefined, rest: [], command: [] });
    expect(secretArgs(["--", "x"])).toEqual({ sub: undefined, rest: [], command: ["x"] });
  });
});

describe("secret: usage errors", () => {
  it.each([
    ["no sub-command", undefined, [], []],
    ["the sub-command get", "get", ["HELIUS_RPC_URL"], []],
    ["an unknown sub-command", "show", [], []],
    ["run with no --", "run", ["HELIUS_RPC_URL"], []],
    ["run with no name", "run", [], ["true"]],
    ["run with only --raw", "run", ["--raw"], ["true"]],
    ["run with no command after --", "run", ["HELIUS_RPC_URL"], []],
    ["run with an empty command word", "run", ["HELIUS_RPC_URL"], [""]],
    ["run with a name in small letters", "run", ["helius_rpc_url"], ["true"]],
    ["run with a name of one letter", "run", ["H"], ["true"]],
    ["run with a reserved name (LD_PRELOAD)", "run", ["LD_PRELOAD"], ["true"]],
    ["run with a reserved name (PATH) after a good one", "run", ["HELIUS_RPC_URL", "PATH"], ["true"]],
    ["run with a reserved name (NODE_OPTIONS) and --raw", "run", ["--raw", "NODE_OPTIONS"], ["true"]],
    ["run with an unknown flag", "run", ["--user-token", USER_TOKEN, "HELIUS_RPC_URL"], ["true"]],
    ["list with a word", "list", ["HELIUS_RPC_URL"], []],
    ["list with a command", "list", [], ["true"]],
  ] as [string, string | undefined, string[], string[]][])("%s: exit 2, the usage line, no request", async (_n, sub, rest, command) => {
    const w = world({ "POST /api/secrets/use": useRoute(), "GET /api/secrets/names": () => ({ body: { secrets: [] } }) }, { command });
    expect(await runSecret(sub, rest, w.deps)).toBe(2);
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toMatch(USAGE);
    expect(w.out).toEqual([]);
    expect(w.calls).toEqual([]);
    expect(w.log).toEqual([]);
    noSecretShown(w.all());
  });
  it("run with 21 names: exit 2, one line with the limit, no request; 20 names pass", async () => {
    const many = Array.from({ length: 21 }, (_, i) => `TEST_NAME_${i}`);
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: ["true"] });
    expect(await runSecret("run", many, w.deps)).toBe(2);
    expect(w.err).toEqual(["One run can use at most 20 secrets."]);
    expect(w.calls).toEqual([]);
    const ok = world({ "POST /api/secrets/use": useRoute() }, { command: ["true"] });
    await runSecret("run", many.slice(0, 20), ok.deps);
    expect(ok.calls).toHaveLength(1);
    expect(ok.err.join("\n")).not.toContain("at most 20");
  });
  it("--help prints the usage line on stdout with exit 0", async () => {
    const w = world({});
    expect(await runSecret("--help", [], w.deps)).toBe(0);
    expect(w.out).toHaveLength(1);
    expect(w.out[0]).toMatch(USAGE);
  });
});

describe("secret: the caller must be an agent", () => {
  const routes = { "POST /api/secrets/use": useRoute(), "GET /api/secrets/names": () => ({ body: { secrets: [] } }) };
  const human = { HOME: "/nonexistent/secret-test-home", PORT: "4321", CHOIBOT_USER_TOKEN: USER_TOKEN, CHOIBOT_USER_TOKEN: USER_TOKEN };
  it.each([
    ["no agent id and no pass", { ...human }],
    ["an agent id and no pass", { ...human, CHOIBOT_AGENT_ID: "a1" }],
    ["a pass and no agent id", { ...human, CHOIBOT_AGENT_PASS: PASS }],
    ["an empty pass", { ...human, CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: "" }],
  ])("%s: exit 1, one line, no request (also with a user token in the env and the flags)", async (_n, env) => {
    for (const [sub, rest, command] of [["list", [], []], ["run", ["HELIUS_RPC_URL"], node("0")]] as const) {
      const w = world(routes, { env, command: [...command], flags: { "user-token": USER_TOKEN, agent: "a1" }, stderrIsTTY: true, readFile: () => USER_TOKEN });
      expect(await runSecret(sub, [...rest], w.deps)).toBe(1);
      expect(w.err).toEqual(["This command is for an agent, a recurring task or a widget script."]);
      expect(w.calls).toEqual([]);
      noSecretShown(w.all());
    }
  });
  it.each(envKeys("WIDGET_DIR"))("a widget script (%s set) with no pass: exit 1, update the server", async (key) => {
    for (const env of [{ PORT: "4321", [key]: "/w/dir", CHOIBOT_AGENT_ID: "a1" }, { PORT: "4321", [key]: "/w/dir" }]) {
      const w = world(routes, { env, command: node("0") });
      expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
      expect(w.err).toEqual(["Update the server to use secrets in a widget script."]);
      expect(w.calls).toEqual([]);
    }
  });
  it.each(envKeys("AGENT_ID"))("reads the agent id and the pass under each spelling (%s)", async (idKey) => {
    const passKey = idKey.replace("AGENT_ID", "AGENT_PASS");
    const w = world({ "GET /api/secrets/names": () => ({ body: { secrets: [] } }) }, { env: { PORT: "4321", [idKey]: "a9", [passKey]: PASS } });
    expect(await runSecret("list", [], w.deps)).toBe(0);
    expect(w.calls[0].headers).toEqual({ "x-choibot-agent": "a9", "x-choibot-agent-token": PASS });
  });
});

describe("secret list", () => {
  it("prints NAME  note per secret, and never a value", async () => {
    const w = world({ "GET /api/secrets/names": () => ({ body: { secrets: [
      { name: "HELIUS_RPC_URL", note: "the RPC of the bot", value: VALUES.HELIUS_RPC_URL },
      { name: "DUNE_API_KEY", note: "" },
    ] } }) });
    expect(await runSecret("list", [], w.deps)).toBe(0);
    expect(w.out).toEqual(["HELIUS_RPC_URL  the RPC of the bot", "DUNE_API_KEY"]);
    expect(w.err).toEqual([]);
    noSecretShown(w.all());
  });
  it("says where the user adds them when there is none", async () => {
    const w = world({ "GET /api/secrets/names": () => ({ body: { secrets: [] } }) });
    expect(await runSecret("list", [], w.deps)).toBe(0);
    expect(w.out).toEqual(["No secrets. The user adds them in Settings › Secrets."]);
  });
  it("sends ONLY the agent headers: no user token and no console token, also when the env and the flags hold them", async () => {
    const w = world({ "GET /api/secrets/names": () => ({ body: { secrets: [] } }) }, {
      env: { PORT: "4321", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: PASS, CHOIBOT_USER_TOKEN: USER_TOKEN, CHOIBOT_USER_TOKEN: USER_TOKEN },
      flags: { "user-token": USER_TOKEN, agent: "other-agent" }, stderrIsTTY: true, readFile: () => USER_TOKEN,
    });
    expect(await runSecret("list", [], w.deps)).toBe(0);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]).toMatchObject({ method: "GET", path: "/api/secrets/names" });
    expect(w.calls[0].headers).toEqual({ "x-choibot-agent": "a1", "x-choibot-agent-token": PASS });
  });
  it.each([
    [403, "Only agents use secrets."],
    [429, "Too many uses. Try again in a minute."],
    [500, "The file of the secrets is damaged."],
  ])("a %i gives exit 1 and the server's text", async (status, error) => {
    const w = world({ "GET /api/secrets/names": () => ({ status, body: { error } }) });
    expect(await runSecret("list", [], w.deps)).toBe(1);
    expect(w.err).toEqual([error]);
    expect(w.out).toEqual([]);
    noSecretShown(w.all());
  });
  it("no server: exit 1, one line", async () => {
    const w = world({}, { fetch: (async () => { throw new Error(`connect ECONNREFUSED ${PASS}`); }) as typeof fetch });
    expect(await runSecret("list", [], w.deps)).toBe(1);
    expect(w.err).toEqual(["No answer from the console at http://127.0.0.1:4321."]);
    noSecretShown(w.all());
  });
});

describe("secret run: the request", () => {
  it("asks the named values with ONLY the agent headers, also when the env and the flags hold a user token", async () => {
    const w = world({ "POST /api/secrets/use": useRoute() }, {
      env: { PORT: "4321", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: PASS, CHOIBOT_USER_TOKEN: USER_TOKEN, CHOIBOT_USER_TOKEN: USER_TOKEN },
      flags: { "user-token": USER_TOKEN, agent: "other-agent" }, stderrIsTTY: true, readFile: () => USER_TOKEN,
      command: node("0"),
    });
    expect(await runSecret("run", ["HELIUS_RPC_URL", "DUNE_API_KEY", "HELIUS_RPC_URL"], w.deps)).toBe(0);
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]).toMatchObject({ method: "POST", path: "/api/secrets/use", body: { names: ["HELIUS_RPC_URL", "DUNE_API_KEY"] } });
    expect(w.calls[0].headers).toEqual({ "x-choibot-agent": "a1", "x-choibot-agent-token": PASS, "content-type": "application/json" });
  });
  it("an unknown name: exit 2, the names of the answer, no command", async () => {
    let spawned = false;
    const w = world({ "POST /api/secrets/use": useRoute({ COINGECKO_API_KEY: VALUES.COINGECKO_API_KEY, DUNE_API_KEY: VALUES.DUNE_API_KEY }) },
      { command: node("0"), spawn: ((...a: Parameters<typeof nodeSpawn>) => { spawned = true; return nodeSpawn(...a); }) as typeof nodeSpawn });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(2);
    expect(w.err).toEqual(["No secret with this name. Names: COINGECKO_API_KEY, DUNE_API_KEY"]);
    expect(spawned).toBe(false);
    noSecretShown(w.all());
  });
  it("an unknown name and no secret at all: Names: none", async () => {
    const w = world({ "POST /api/secrets/use": useRoute({}) }, { command: node("0") });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(2);
    expect(w.err).toEqual(["No secret with this name. Names: none"]);
  });
  it.each([
    [403, "Only agents use secrets."],
    [429, "Too many uses. Try again in a minute."],
    [503, "The console cannot read the secrets now."],
  ])("a %i gives exit 1 and the server's text", async (status, error) => {
    const w = world({ "POST /api/secrets/use": () => ({ status, body: { error } }) }, { command: node("0") });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toEqual([error]);
    noSecretShown(w.all());
  });
  it("a 404 with no JSON (no such route): exit 1, one line", async () => {
    const w = world({}, { command: node("0") });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toHaveLength(1);
  });
  it("no server: exit 1, one line", async () => {
    const w = world({}, { command: node("0"), fetch: (async () => { throw new Error(`connect ECONNREFUSED ${PASS}`); }) as typeof fetch });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toEqual(["No answer from the console at http://127.0.0.1:4321."]);
    noSecretShown(w.all());
  });
  it("a 302 answer: exit 1, one request, the redirect is not followed (the pass goes to no other address)", async () => {
    const hits: string[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      hits.push(req.url ?? "");
      if (req.url === "/api/secrets/use") { res.statusCode = 302; res.setHeader("location", "/elsewhere-test"); res.end(); return; }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ values: VALUES }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = String((server.address() as AddressInfo).port);
      const w = world({}, { fetch: globalThis.fetch, env: { PORT: port, CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: PASS }, command: node("0") });
      expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
      expect(w.err).toEqual(["The console answered with status 302."]);
      expect(hits).toEqual(["/api/secrets/use"]);
      noSecretShown(w.all());
    } finally {
      server.close();
    }
  });
  it("an answer with no value for an asked name: exit 1, no command", async () => {
    let spawned = false;
    const w = world({ "POST /api/secrets/use": () => ({ body: { values: { DUNE_API_KEY: VALUES.DUNE_API_KEY } } }) },
      { command: node("0"), spawn: ((...a: Parameters<typeof nodeSpawn>) => { spawned = true; return nodeSpawn(...a); }) as typeof nodeSpawn });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toEqual(["The console gave no valid value for HELIUS_RPC_URL."]);
    expect(spawned).toBe(false);
    noSecretShown(w.all());
  });
  it.each([[[]], [["--raw"]]])("a command that does not exist (%j): exit 127, one line, no value", async (flags) => {
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: ["no-such-command-test-1", "a"] });
    expect(await runSecret("run", [...flags, "HELIUS_RPC_URL"], w.deps)).toBe(127);
    expect(w.err).toEqual(["Command not found: no-such-command-test-1"]);
    expect(w.handlers.size).toBe(0);
    noSecretShown(w.all());
  });
  it.each([
    ["a NUL", "fake-value\0-test-0009"],
    ["a line break", "fake-value\n-test-0010"],
    ["a number", 12345678901],
    ["an empty text", ""],
    ["a text under 8 bytes (the mask cannot mask it)", "fake-1"],
    ["a text over 4096 bytes", `fake-test-${"v".repeat(4096)}`],
    ["null", null],
    ["an object", { value: "fake-value-test-0011" }],
  ])("a value in the answer that the store rules refuse (%s): exit 1, a fixed line, no command, never the value", async (_n, bad) => {
    let spawned = false;
    const w = world({ "POST /api/secrets/use": () => ({ body: { values: { HELIUS_RPC_URL: bad } } }) },
      { command: node("0"), spawn: ((...a: Parameters<typeof nodeSpawn>) => { spawned = true; return nodeSpawn(...a); }) as typeof nodeSpawn });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toEqual(["The console gave no valid value for HELIUS_RPC_URL."]);
    expect(spawned).toBe(false);
    expect(w.all()).not.toContain("fake-");
  });
  it("a spawn that throws an error with the value in its text: only the fixed line", async () => {
    const throwing = (() => { throw new Error(`spawn failed: env HELIUS_RPC_URL=${VALUES.HELIUS_RPC_URL} pass ${PASS}`); }) as unknown as typeof nodeSpawn;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: ["some-command-test", "a"], spawn: throwing });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(1);
    expect(w.err).toEqual(["The command did not start: some-command-test"]);
    expect(w.log).toEqual([]);
    noSecretShown(w.all());
  });
});

describe("secret run: the command", () => {
  it("gives the values in the env of the command only: never in its argv, never in this process's env", async () => {
    const seen: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const spy = ((cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      seen.push({ args: [cmd, ...args], env: opts.env });
      return nodeSpawn(cmd, args, opts as never);
    }) as unknown as typeof nodeSpawn;
    const js = `const fs = require("fs");
      const argv = fs.readFileSync("/proc/self/cmdline", "utf8");
      const v = process.env.HELIUS_RPC_URL, k = process.env.COINGECKO_API_KEY;
      process.stdout.write(JSON.stringify({ inArgv: argv.includes(v) || argv.includes(k), v: "<" + v + ">", k: "<" + k + ">", duneAbsent: process.env.DUNE_API_KEY === undefined }));`;
    const w = world({ "POST /api/secrets/use": () => ({ body: { values: VALUES } }) }, { command: node(js), spawn: spy });
    expect(await runSecret("run", ["HELIUS_RPC_URL", "COINGECKO_API_KEY"], w.deps)).toBe(0);
    // The mask matched each exact value between the brackets: the child had the exact bytes.
    expect(JSON.parse(w.stdout.text())).toEqual({ inArgv: false, v: "<[secret HELIUS_RPC_URL]>", k: "<[secret COINGECKO_API_KEY]>", duneAbsent: true });
    expect(JSON.stringify(seen.map((s) => s.args))).not.toMatch(/fake-|key-0001/);
    // Checks with true/false only: a failure prints no value of an env.
    expect(seen[0].env?.HELIUS_RPC_URL === VALUES.HELIUS_RPC_URL).toBe(true);
    expect(seen[0].env?.DUNE_API_KEY === undefined).toBe(true); // a name that was not asked stays out
    expect(seen[0].env?.PATH === process.env.PATH).toBe(true);
    expect(process.env.HELIUS_RPC_URL === undefined).toBe(true);
    expect(process.env.COINGECKO_API_KEY === undefined).toBe(true);
    expect(w.err).toEqual([]);
  });
  it.each([0, 3])("passes the exit code %i of the command", async (code) => {
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(`process.exit(${code})`) });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(code);
    expect(w.kills).toEqual([]);
    expect(w.handlers.size).toBe(0);
  });
  it("masks each value on stdout and on stderr", async () => {
    const js = `process.stdout.write("out " + process.env.HELIUS_RPC_URL + " and " + process.env.DUNE_API_KEY + "\\n");
      process.stderr.write("err " + process.env.DUNE_API_KEY + "\\n");`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    expect(await runSecret("run", ["HELIUS_RPC_URL", "DUNE_API_KEY"], w.deps)).toBe(0);
    expect(w.stdout.text()).toBe("out [secret HELIUS_RPC_URL] and [secret DUNE_API_KEY]\n");
    expect(w.stderr.text()).toBe("err [secret DUNE_API_KEY]\n");
    noSecretShown(w.all());
  });
  it("masks a value that the command cuts over two writes", async () => {
    const js = `const v = process.env.HELIUS_RPC_URL;
      process.stdout.write("a " + v.slice(0, 9)); process.stderr.write("b " + v.slice(0, 13));
      setTimeout(() => { process.stdout.write(v.slice(9) + " c"); process.stderr.write(v.slice(13) + " d"); }, 150);`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(0);
    expect(w.stdout.text()).toBe("a [secret HELIUS_RPC_URL] c");
    expect(w.stderr.text()).toBe("b [secret HELIUS_RPC_URL] d");
  });
  it("writes the kept-back bytes at the end when the output has no end newline", async () => {
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(`process.stdout.write("ok"); process.stderr.write("e")`) });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(0);
    expect(w.stdout.text()).toBe("ok");
    expect(w.stderr.text()).toBe("e");
  });
  it("a grandchild that keeps the pipe open after the command ends: its late output comes out masked, the code is the command's", async () => {
    const w = world({ "POST /api/secrets/use": useRoute() }, {
      command: ["sh", "-c", `(sleep 0.3; printf 'late %s' "$HELIUS_RPC_URL"; printf 'late-err %s' "$HELIUS_RPC_URL" >&2) & printf 'first '; exit 4`],
    });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(4);
    expect(w.stdout.text()).toBe("first late [secret HELIUS_RPC_URL]");
    expect(w.stderr.text()).toBe("late-err [secret HELIUS_RPC_URL]");
    expect(w.handlers.size).toBe(0);
    noSecretShown(w.all());
  });
  it("a command that closes its stdout early: the kept-back bytes of stdout come out at once, stderr goes on, both masked", async () => {
    // fd 1 is closed for real (fs.closeSync), so the stream of this process ends before the command does.
    const js = `const v = process.env.HELIUS_RPC_URL;
      process.stdout.write("out " + v + " tail"); require("fs").closeSync(1);
      setTimeout(() => { process.stderr.write("err " + v + " more" + ".".repeat(100)); setTimeout(() => process.exit(0), 300); }, 150);`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    const done = runSecret("run", ["HELIUS_RPC_URL"], w.deps);
    await until(() => w.stderr.text().startsWith("err"));
    // stdout was complete before the command ended.
    expect(w.stdout.text()).toBe("out [secret HELIUS_RPC_URL] tail");
    expect(await done).toBe(0);
    expect(w.stderr.text()).toBe(`err [secret HELIUS_RPC_URL] more${".".repeat(100)}`);
    noSecretShown(w.all());
  });
  it("1 MiB of output with no end newline: nothing lost, the order of each stream kept", async () => {
    // One text for the child and for the check: values at many places, cut at odd write sizes.
    function big(v: string, k: string, size: number, tag: string): string {
      const parts: string[] = [];
      let n = 0;
      for (let i = 0; n < size; i++) {
        const p = `${tag}${i} ${i % 7 === 0 ? v : i % 11 === 0 ? k : "plain"} ü ${i % 13 === 0 ? v + k : ""}\n`;
        parts.push(p);
        n += p.length;
      }
      return `${parts.join("")}tail ${v}`;
    }
    const js = `const big = ${big.toString()};
      const v = process.env.HELIUS_RPC_URL, k = process.env.DUNE_API_KEY;
      function pump(stream, s, step) { let p = 0; (function go() { while (p < s.length) { const piece = s.slice(p, p += step); if (!stream.write(piece)) return stream.once("drain", go); } })(); }
      pump(process.stdout, big(v, k, 1048576, "o"), 4093);
      pump(process.stderr, big(v, k, 262144, "e"), 1021);`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    expect(await runSecret("run", ["HELIUS_RPC_URL", "DUNE_API_KEY"], w.deps)).toBe(0);
    const pairs = [{ name: "HELIUS_RPC_URL", value: VALUES.HELIUS_RPC_URL }, { name: "DUNE_API_KEY", value: VALUES.DUNE_API_KEY }];
    const wantOut = maskText(big(VALUES.HELIUS_RPC_URL, VALUES.DUNE_API_KEY, 1048576, "o"), pairs);
    const wantErr = maskText(big(VALUES.HELIUS_RPC_URL, VALUES.DUNE_API_KEY, 262144, "e"), pairs);
    expect(Buffer.byteLength(big(VALUES.HELIUS_RPC_URL, VALUES.DUNE_API_KEY, 1048576, "o"))).toBeGreaterThan(1048576);
    const gotOut = w.stdout.text(), gotErr = w.stderr.text();
    expect(gotOut.length).toBe(wantOut.length);
    expect(gotOut === wantOut).toBe(true);
    expect(gotErr === wantErr).toBe(true);
    expect(gotOut.endsWith("tail [secret HELIUS_RPC_URL]")).toBe(true);
    noSecretShown(gotOut + gotErr);
  }, 20000);
  it("a closed stdout (EPIPE): no crash, no stack trace, the command's own end", async () => {
    let writes = 0;
    const closed = new Writable({ write(_c, _e, cb) { writes++; cb(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })); } });
    const js = `process.stdout.on("error", () => process.exit(9));
      const s = "x".repeat(65536); (function go() { while (process.stdout.write(s)) {} process.stdout.once("drain", go); })();`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js), stdout: closed });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(9);
    expect(writes).toBe(1);
    expect(w.err).toEqual([]);
    expect(w.stderr.text()).toBe("");
  });
});

describe("secret run: signals", () => {
  it("a command that ends by SIGTERM: the handlers go, then this process gets SIGTERM", async () => {
    const js = `process.stdout.write("bye " + process.env.HELIUS_RPC_URL); process.kill(process.pid, "SIGTERM")`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(143);
    expect(w.kills).toEqual([{ pid: process.pid, sig: "SIGTERM" }]);
    expect(w.log).toEqual(["on:SIGINT", "on:SIGTERM", "on:SIGHUP", "on:SIGQUIT", "off:SIGINT", "off:SIGTERM", "off:SIGHUP", "off:SIGQUIT", "kill:SIGTERM"]);
    expect(w.stdout.text()).toBe("bye [secret HELIUS_RPC_URL]");
    expect(w.err).toEqual([]);
  });
  it.each([["ABRT", 134], ["QUIT", 131]])("a command that ends by SIG%s (a core file signal): exit %i, this process does not raise it", async (sig, code) => {
    // ulimit -c 0: the test makes no core file of its own.
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: ["sh", "-c", `ulimit -c 0; kill -${sig} $$`] });
    expect(await runSecret("run", ["HELIUS_RPC_URL"], w.deps)).toBe(code);
    expect(w.kills).toEqual([]);
    expect(w.handlers.size).toBe(0);
  });
  it.each(["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const)("%s to this process goes to the command", async (sig) => {
    // The padding pushes "ready" past the bytes that the mask keeps back.
    const js = `process.on(${JSON.stringify(sig)}, () => { process.stdout.write("got ${sig}"); process.exit(7); });
      process.stdout.write("ready" + ".".repeat(200)); setInterval(() => {}, 1000);`;
    const w = world({ "POST /api/secrets/use": useRoute() }, { command: node(js) });
    const done = runSecret("run", ["HELIUS_RPC_URL"], w.deps);
    await until(() => w.stdout.text().includes("ready"));
    w.handlers.get(sig)!();
    expect(await done).toBe(7);
    expect(w.stdout.text()).toContain(`got ${sig}`);
    expect(w.kills).toEqual([]);
    expect(w.handlers.size).toBe(0);
  });
});

// bin/choibot.ts as a process: the split at the first --, stdin, --raw, and real signals.
describe.concurrent("bin/choibot.ts secret run, as a process", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const heard: { path: string; headers: Record<string, string | string[] | undefined> }[] = [];
  let server: Server;
  let port = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c));
      req.on("end", () => {
        heard.push({ path: req.url ?? "", headers: req.headers });
        const r = useRoute()(JSON.parse(body || "{}"));
        res.statusCode = r.status ?? 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(r.body));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => { server.close(); });

  function cli(words: string[], o: { stdin?: string; onStdout?: (text: string, child: ChildProcess) => void } = {}) {
    return new Promise<{ code: number | null; signal: string | null; stdout: Buffer; stderr: string }>((resolve) => {
      const child = nodeSpawn(NODE, ["--import", "tsx", "bin/choibot.ts", "secret", ...words], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", PORT: String(port), CHIEF_TEST: "1", CHOIBOT_AGENT_ID: "a1", CHOIBOT_AGENT_PASS: PASS } as unknown as NodeJS.ProcessEnv,
      });
      const out: Buffer[] = [];
      let err = "";
      child.stdout.on("data", (c: Buffer) => { out.push(c); o.onStdout?.(Buffer.concat(out).toString("utf8"), child); });
      child.stderr.on("data", (c: Buffer) => (err += c));
      child.stdin.end(o.stdin ?? "");
      child.on("close", (code, signal) => resolve({ code, signal, stdout: Buffer.concat(out), stderr: err }));
    });
  }

  it("masked: the words after the first -- reach the command unchanged; stdin passes; only the agent headers go", async () => {
    const js = `let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), stdin: s, v: process.env.HELIUS_RPC_URL })));`;
    const r = await cli(["run", "HELIUS_RPC_URL", "--", NODE, "-e", js, "a", "--help", "--", "--raw", "x"], { stdin: "in-test\n" });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout.toString("utf8"))).toEqual({ argv: ["a", "--help", "--", "--raw", "x"], stdin: "in-test\n", v: "[secret HELIUS_RPC_URL]" });
    const h = heard.find((x) => x.path === "/api/secrets/use")!.headers;
    expect(h["x-choibot-agent"]).toBe("a1");
    expect(h["x-choibot-agent-token"]).toBe(PASS);
    expect(h["x-choibot-user"]).toBeUndefined();
    expect(h["x-choibot"]).toBeUndefined();
  }, 20000);

  it("--raw: the raw bytes, no mask, on stdout and stderr; stdin passes", async () => {
    const js = `let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      process.stdout.write(Buffer.from([0xff, 0x00, 0x41])); process.stdout.write(process.env.HELIUS_RPC_URL);
      process.stderr.write("in=" + s + " v=" + process.env.HELIUS_RPC_URL); });`;
    const r = await cli(["run", "--raw", "HELIUS_RPC_URL", "--", NODE, "-e", js], { stdin: "in-test" });
    expect(r.code).toBe(0);
    expect(r.stdout.equals(Buffer.concat([Buffer.from([0xff, 0x00, 0x41]), Buffer.from(VALUES.HELIUS_RPC_URL)]))).toBe(true);
    expect(r.stderr === `in=in-test v=${VALUES.HELIUS_RPC_URL}`).toBe(true);
  }, 20000);

  it("a command that ends by SIGTERM ends the CLI by SIGTERM, after its output", async () => {
    const js = `process.stdout.write("bye " + process.env.HELIUS_RPC_URL); process.kill(process.pid, "SIGTERM")`;
    const r = await cli(["run", "HELIUS_RPC_URL", "--", NODE, "-e", js]);
    expect(r.signal).toBe("SIGTERM");
    expect(r.stdout.toString("utf8")).toBe("bye [secret HELIUS_RPC_URL]");
    expect(r.stderr).toBe("");
  }, 20000);

  it("SIGTERM to the CLI goes to the command; the CLI ends with the command's code", async () => {
    const js = `process.on("SIGTERM", () => { process.stdout.write("got SIGTERM"); process.exit(5); });
      process.stdout.write("ready" + ".".repeat(200)); setInterval(() => {}, 1000);`;
    let sent = false;
    const r = await cli(["run", "HELIUS_RPC_URL", "--", NODE, "-e", js], {
      onStdout: (text, child) => { if (!sent && text.includes("ready")) { sent = true; child.kill("SIGTERM"); } },
    });
    expect(sent).toBe(true);
    expect(r.signal).toBe(null);
    expect(r.code).toBe(5);
    expect(r.stdout.toString("utf8")).toContain("got SIGTERM");
  }, 20000);
});
