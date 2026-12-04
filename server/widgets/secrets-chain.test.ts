// server/widgets/secrets-chain.test.ts — the whole way of a secret to a widget script, with no
// fake part: a console (Fastify with the secrets routes) on loopback, a WidgetStore with the same
// RunPassStore, and a refresh script that runs `<cli> secret run NAME -- …` through bin/choibot.ts
// with the pass and the port of its env. No strong protection here (runner.test.ts has the
// helper). The value is made up; the temp folders stay (no recursive remove on a variable path).
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../agents/store.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER } from "../chief/auth.js";
import { makeChiefCore } from "../chief/boot.js";
import { registerSecretsApi } from "../secrets/api.js";
import { PASS_RE, RunPassStore } from "../secrets/pass.js";
import { SecretStore, secretsDirOf } from "../secrets/store.js";
import { WidgetStore } from "./store.js";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const NAME = "HELIUS_RPC_URL";
const VALUE = "fake-helius-value-test-0001";
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// The command in the script: a marker when the variable is set, and the variable itself (the mask
// of `secret run` makes it `[secret NAME]`).
const PRINT = `process.stdout.write(JSON.stringify({ marker: process.env.${NAME} ? "set-test" : "unset", v: process.env.${NAME} ?? "" }))`;
const SCRIPT = [
  "#!/bin/sh",
  // bin/choibot.ts runs with tsx, as in bin/lib/secret.test.ts: from the repo.
  `cd ${sq(REPO)} || exit 9`,
  `exec ${sq(process.execPath)} --import tsx bin/choibot.ts secret run ${NAME} -- ${sq(process.execPath)} -e ${sq(PRINT)}`,
  "",
].join("\n");

const rec: AgentRecord = {
  id: "a1", label: "Price watcher", repo: "/ws/app", worktree: "/w", branch: "b", baseBranch: "main", sessionId: null,
  hookToken: "tok-a1", status: "idle", createdAt: 1,
};

let app: FastifyInstance;
let port: number;
let base: string;
let secrets: SecretStore;
let passes: RunPassStore;
let logs: string[];
let consoleOut: string[];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "secrets-chain-"));
  logs = [];
  consoleOut = [];
  for (const m of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { consoleOut.push(a.map(String).join(" ")); });
  }
  const chief = join(base, "chief");
  const env = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_DATA_DIR: chief };
  const agents = { load: async (id: string) => (id === "a1" ? rec : null) };
  const core = makeChiefCore(env, { agents, log: (s) => { logs.push(s); } });
  secrets = new SecretStore(secretsDirOf(chief));
  passes = new RunPassStore();
  await secrets.add({ name: NAME, value: VALUE, note: "made up", by: "test" });
  app = Fastify();
  registerSecretsApi(app, {
    gate: core.gate, store: secrets, passes, agents,
    runner: { devices: core.devices, token: () => core.noticeToken },
    log: (s) => { logs.push(s); },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as { port: number }).port;
  vi.stubEnv("PORT", String(port));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await app.close();
});

describe("a widget script uses a secret by its name", () => {
  it("the refresh runs `secret run` with the pass of its env: the data has the marker, never the value; after the run the pass gets 403", async () => {
    const made: string[] = [];
    const store = new WidgetStore(join(base, "widgets"), {
      timeoutMs: 20_000,
      runPass: { make: (o, t) => { const p = passes.make(o, t); made.push(p); return p; }, end: (p) => passes.end(p) },
    });
    const dir = join(base, "widgets", "a1", "prices");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "widget.html"), "<p>prices</p>");
    await writeFile(join(dir, "refresh"), SCRIPT);
    await chmod(join(dir, "refresh"), 0o755);
    const cwd = join(base, "work");
    await mkdir(cwd);

    const r = await store.refreshScript("a1", "prices", cwd, undefined);
    expect(r.status).toMatchObject({ ok: true });
    expect(r.data).toEqual({ marker: "set-test", v: `[secret ${NAME}]` });
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(PASS_RE);
    expect((await secrets.auditLines()).map((l) => `${l.act} ${l.name} ${l.by}`)).toEqual([`add ${NAME} test`, `use ${NAME} widget:a1/prices`]);

    // The pass ended with the run: the same request with it is refused.
    expect(passes.ownerOf(made[0])).toBeNull();
    const again = await fetch(`http://127.0.0.1:${port}/api/secrets/use`, {
      method: "POST",
      headers: { [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: made[0], "content-type": "application/json" },
      body: JSON.stringify({ names: [NAME] }),
    });
    expect(again.status).toBe(403);
    expect(await again.text()).not.toContain(VALUE);

    // No value and no pass in a file of the widget, a log line or the audit.
    const files = (await readdir(dir, { recursive: true })).map(String);
    const texts = await Promise.all(files.map((f) => readFile(join(dir, f), "utf8").catch(() => "")));
    expect(files).toEqual(expect.arrayContaining(["data.json", "status.json", "history.jsonl"]));
    const audit = join(secretsDirOf(join(base, "chief")), "audit.jsonl");
    texts.push(logs.join("\n"), consoleOut.join("\n"), existsSync(audit) ? await readFile(audit, "utf8") : "");
    for (const t of texts) {
      expect(t).not.toContain(VALUE);
      expect(t).not.toContain(made[0]);
    }
  }, 30_000);
});
