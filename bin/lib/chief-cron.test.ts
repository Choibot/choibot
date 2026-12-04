import { chmod, mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { parseJsonl } from "../../server/chief/files.js";
import { CONSOLE_HEADER as TS_CONSOLE_HEADER } from "../../server/chief/auth.js";
import { makeChiefCore } from "../../server/chief/boot.js";
import { BRAIN_PROMPT_HEAD as TS_HEAD, NO_MERGE_RULE as TS_RULE, readBrain, renderRules } from "../../server/chief/brain/prompt.js";
import { RuleStore, foldRules, type RuleEvent } from "../../server/chief/brain/store.js";
import { claudeConfigProblem as tsClaudeConfigProblem, hardenedDeployment } from "../../server/chief/hardened.js";
import { chiefCli, resolveChiefDataDir } from "../../server/chief/paths.js";
import { registerSecretsApi } from "../../server/secrets/api.js";
import { RunPassStore } from "../../server/secrets/pass.js";
import { SecretStore, secretsDirOf } from "../../server/secrets/store.js";
import { envKeys } from "../../server/names.mjs";
import { agentHeadersFromEnv, consoleTokenOf } from "./client.js";
import {
  BRAIN_PROMPT_HEAD, CONSOLE_HEADER, NO_MERGE_RULE, PASS_END_TIMEOUT_MS, PASS_TIMEOUT_MS, activeRuleIds, activeRules, alwaysSection,
  askRunPass, chiefCronArgs, chiefCronEnv, chiefDataDir, claudeConfigProblem, consoleToken, cronCli, cronPrompt, cronSecretsBlock, endRunPass,
  hardenedCron, hardenedCronArgs, hardenedRunRefusal, maskPairs, secretsDir,
} from "./chief-cron.mjs";
import { BRAIN_FIXTURE, RULES_FIXTURE } from "./chief-cron.fixtures.js";
import { secretsBrief } from "./secret-brief.mjs";
import { maskText, readPairsSync } from "./secret-mask.mjs";

const tmp = () => mkdtemp(join(tmpdir(), "chief-cron-"));

describe("chief-cron", () => {
  it("JS merge rule equals the TS constant", () => {
    expect(NO_MERGE_RULE).toBe(TS_RULE);
  });
  it("flag off: no args, same env object", () => {
    expect(chiefCronArgs({})).toEqual([]);
    expect(chiefCronArgs({ CHIEF_ENABLED: "0" })).toEqual([]);
    const e = { CHOIBOT_USER_TOKEN: "u" };
    expect(chiefCronEnv(e, "j1")).toBe(e);
  });
  it("flag on, no brain files: merge rule args only", async () => {
    const env = { CHIEF_ENABLED: "1", CHIEF_DATA_DIR: await tmp() };
    expect(chiefCronArgs(env)).toEqual([`--append-system-prompt=${NO_MERGE_RULE}`]);
  });
  it("flag on, unreadable brain (rules.jsonl is a directory): merge rule only, no throw", async () => {
    const d = await tmp();
    await mkdir(join(d, "brain", "rules.jsonl"), { recursive: true });
    expect(chiefCronArgs({ CHIEF_ENABLED: "1", CHIEF_DATA_DIR: d })).toEqual([`--append-system-prompt=${NO_MERGE_RULE}`]);
  });
  it("flag on with brain files: rule + head + Always section", async () => {
    const d = await tmp();
    await mkdir(join(d, "brain"), { recursive: true });
    await writeFile(join(d, "brain", "rules.jsonl"), RULES_FIXTURE);
    await writeFile(join(d, "brain", "BRAIN.md"), BRAIN_FIXTURE);
    const args = chiefCronArgs({ CHIEF_ENABLED: "1", CHIEF_DATA_DIR: d });
    expect(args).toHaveLength(1);
    expect(args[0]).toBe("--append-system-prompt=" + NO_MERGE_RULE + "\n\n" + BRAIN_PROMPT_HEAD + "## Always\n- always keep it short [r_aaaaa]\n- edited text [r_eeeee]");
  });
  it("flag off: argv unchanged even with brain files", async () => {
    const d = await tmp();
    await mkdir(join(d, "brain"), { recursive: true });
    await writeFile(join(d, "brain", "rules.jsonl"), RULES_FIXTURE);
    await writeFile(join(d, "brain", "BRAIN.md"), BRAIN_FIXTURE);
    expect(chiefCronArgs({ CHIEF_DATA_DIR: d })).toEqual([]);
    expect(chiefCronArgs({ CHIEF_ENABLED: "0", CHIEF_DATA_DIR: d })).toEqual([]);
  });
  it("chiefDataDir precedence", () => {
    expect(chiefDataDir({ CHIEF_DATA_DIR: "/a", XDG_DATA_HOME: "/x" })).toBe("/a");
    expect(chiefDataDir({ XDG_DATA_HOME: "/x" })).toBe("/x/choibot/chief");
    expect(chiefDataDir({ HOME: "/h" })).toMatch(/choibot\/chief$/);
  });
  it("parity: BRAIN_PROMPT_HEAD equals TS", () => {
    expect(BRAIN_PROMPT_HEAD).toBe(TS_HEAD);
  });
  it("parity: activeRuleIds equals TS foldRules active ids (hard cases)", () => {
    const ts = [...foldRules(parseJsonl<RuleEvent>(RULES_FIXTURE)).values()].filter((r) => r.state === "active").map((r) => r.id);
    expect([...activeRuleIds(RULES_FIXTURE)].sort()).toEqual(ts.sort());
    expect(ts.sort()).toEqual(["r_aaaaa", "r_ddddd", "r_eeeee"]);
  });
  it("parity: a rule scoped to each queue kind, doc too, is kept by both folds", () => {
    const lines = ["pr", "choice", "preview", "question", "doc"].map((kind, n) => JSON.stringify({
      ev: "add", id: `r_k${n}`, at: 1, text: `rule ${kind}`, scope: { area: "*", kind }, kind: "preference", source: { origin: "panel" }, confidence: 0.6, state: "active",
    })).join("\n");
    const ts = [...foldRules(parseJsonl<RuleEvent>(lines)).values()].filter((r) => r.state === "active").map((r) => r.id);
    expect(ts).toEqual(["r_k0", "r_k1", "r_k2", "r_k3", "r_k4"]);
    expect([...activeRuleIds(lines)].sort()).toEqual(ts);
  });
  it("parity: activeRules and alwaysSection equal TS foldRules and renderRules always", () => {
    const ts = [...foldRules(parseJsonl<RuleEvent>(RULES_FIXTURE)).values()].filter((r) => r.state === "active");
    expect(activeRules(RULES_FIXTURE)).toEqual(ts.map(({ id, text, scope }) => ({ id, text, scope })));
    expect(alwaysSection(activeRules(RULES_FIXTURE))).toBe(renderRules(ts, "always"));
    expect(alwaysSection(activeRules(RULES_FIXTURE))).not.toBe("");
    const odd = [
      { id: "r_1", text: "a\n## x", scope: { area: "*" } }, { id: "r_2", text: "b", scope: { area: "always" } },
      { id: "r_3", text: "c", scope: { area: "a b" } }, { id: "r_4", text: " ", scope: { area: "*" } },
      { id: "r_5", text: "d", scope: { area: "*", audience: "master" as const } },
      { id: "r_6", text: "use \x1b[31m red\x07\x7f now\r\n", scope: { area: "*" } }, { id: "r_7", text: "\x00\x1b", scope: { area: "*" } },
    ];
    expect(alwaysSection(odd)).toBe(renderRules(odd, "always"));
    // eslint-disable-next-line no-control-regex
    expect(alwaysSection(odd)).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
    expect(alwaysSection(odd)).toContain("- use [31m red now [r_6]");
    expect(alwaysSection(odd)).not.toContain("[r_7]");
    expect(alwaysSection([])).toBe("");
  });
  it("parity: a brain over 4000 chars is cut on a line boundary as TS readBrain does", async () => {
    const d = await tmp();
    await mkdir(join(d, "brain"), { recursive: true });
    const store = new RuleStore(join(d, "brain", "rules.jsonl"));
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      const text = `rule ${i} ${"word ".repeat(20).trim()}`;
      const { rule } = await store.add({ text, scope: { area: "*" }, kind: "preference", source: { origin: "panel" }, state: "active" });
      lines.push(`- ${text} [${rule.id}]`);
    }
    const ts = await readBrain(d, "always");
    expect(ts.length).toBeLessThanOrEqual(4000);
    expect(ts.length).toBeGreaterThan(3000);
    const args = chiefCronArgs({ CHIEF_ENABLED: "1", CHIEF_DATA_DIR: d });
    expect(args).toEqual(["--append-system-prompt=" + NO_MERGE_RULE + "\n\n" + BRAIN_PROMPT_HEAD + ts]);
  });
  it("flag on: agent id set, user token removed, input untouched", () => {
    const e = { CHIEF_ENABLED: "1", CHOIBOT_USER_TOKEN: "u", X: "y" };
    const out = chiefCronEnv(e, "j1");
    expect(out).toMatchObject({ CHOIBOT_AGENT_ID: "cron:j1", X: "y" });
    expect(out).not.toHaveProperty("CHOIBOT_USER_TOKEN");
    expect(e.CHOIBOT_USER_TOKEN).toBe("u");
  });
});

// Secrets in Settings: a recurring task gets a run pass from the console (POST /api/secrets/pass),
// so its commands can use a secret. Chief core on only. A failure never stops the run.
describe("secrets: the run pass of a task", () => {
  const TOKEN = "test-console-token-".padEnd(43, "0");
  // The shape of a pass of the route (server/secrets/pass.ts PASS_RE): 43 characters of base64url.
  const PASS = "test-run-pass-0001-".padEnd(43, "a");
  type Call = { url: string; init: RequestInit };
  const fakeFetch = (answer: (c: Call) => Response | Promise<Response>) => {
    const calls: Call[] = [];
    const fetch = async (url: string, init: RequestInit): Promise<Response> => { const c = { url, init }; calls.push(c); return answer(c); };
    return { fetch, calls };
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  // Never answers: only the time limit ends it.
  const hang = (c: Call) => new Promise<Response>((_, reject) => c.init.signal!.addEventListener("abort", () => reject(c.init.signal!.reason)));
  async function onEnv(token: string | null = TOKEN): Promise<Record<string, string>> {
    const d = await tmp();
    if (token !== null) await writeFile(join(d, "console-token"), `${token}\n`, { mode: 0o600 });
    return { CHIEF_ENABLED: "1", CHIEF_DATA_DIR: d, PORT: "4999" };
  }
  const bodyOf = (c: Call) => JSON.parse(String(c.init.body));
  const headersOf = (c: Call) => c.init.headers as Record<string, string>;

  it("the console token as the CLI reads it (consoleTokenOf), and its header", async () => {
    const good = await onEnv();
    const short = await onEnv(TOKEN.slice(1));
    const none = await onEnv(null);
    const dirEnv = await onEnv(null);
    await mkdir(join(dirEnv.CHIEF_DATA_DIR, "console-token"));
    const link = await onEnv(null);
    await symlink(join(good.CHIEF_DATA_DIR, "console-token"), join(link.CHIEF_DATA_DIR, "console-token"));
    const cases = [good, short, none, dirEnv, link, { ...good, CHOIBOT_AGENT_ID: "a1" }, { ...good, CHOIBOT_AGENT_ID: "a1" }];
    for (const env of cases) expect([env, consoleToken(env)]).toEqual([env, consoleTokenOf(env)]);
    expect(consoleToken(good)).toBe(TOKEN);
    expect(CONSOLE_HEADER).toBe(TS_CONSOLE_HEADER);
  });

  it("the secrets folder is the store's: secretsDirOf of the chief data dir", () => {
    for (const env of [{ CHIEF_DATA_DIR: "/x/chief" }, { XDG_DATA_HOME: "/x/data" }]) {
      expect(secretsDir(env)).toBe(secretsDirOf(resolveChiefDataDir(env)));
    }
  });

  it("the CLI line is the server's chiefCli (not pinned), also for a folder with a space or a quote", () => {
    for (const d of ["/srv/console", "/srv/my console", "/srv/it's here"]) expect(cronCli(d)).toBe(chiefCli(d));
  });

  it("the prompt: with a run pass, the secrets block and a blank line in front of the task's text; with no pass, the same text", () => {
    expect(cronSecretsBlock("/srv/c")).toBe(`${secretsBrief(chiefCli("/srv/c"))}\n\n`);
    expect(cronPrompt("do it", "/srv/c", PASS)).toBe(`${secretsBrief(chiefCli("/srv/c"))}\n\ndo it`);
    expect(cronPrompt("do it", "/srv/c", PASS).startsWith("Secrets: ")).toBe(true);
    for (const none of [null, undefined, ""]) expect(cronPrompt("do it", "/srv/c", none)).toBe("do it");
  });

  it("chief off: no call, no line, no pass", async () => {
    const env = { ...(await onEnv()), CHIEF_ENABLED: "0" };
    const { fetch, calls } = fakeFetch(() => json(200, { pass: PASS }));
    const lines: string[] = [];
    for (const e of [env, { ...env, CHIEF_ENABLED: undefined }]) {
      expect(await askRunPass(e, "j1", 7, { fetch, warn: (l) => lines.push(l) })).toBeNull();
    }
    expect([calls, lines]).toEqual([[], []]);
  });

  it("chief on: one POST with the console token for the task's limit; the answer's pass", async () => {
    const env = await onEnv();
    const { fetch, calls } = fakeFetch(() => json(200, { pass: PASS }));
    const lines: string[] = [];
    expect(await askRunPass(env, "j1", 7, { fetch, warn: (l) => lines.push(l) })).toBe(PASS);
    expect(lines).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:4999/api/secrets/pass");
    expect(calls[0].init.method).toBe("POST");
    expect(headersOf(calls[0])).toEqual({ "content-type": "application/json", "x-choibot": TOKEN });
    expect(bodyOf(calls[0])).toEqual({ job: "j1", minutes: 7 });
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    // No PORT: the console's default port, as the notify call.
    const { PORT: _p, ...noPort } = env;
    const other = fakeFetch(() => json(200, { pass: PASS }));
    await askRunPass(noPort, "j1", 7, { fetch: other.fetch, warn: () => {} });
    expect(other.calls[0].url).toBe("http://127.0.0.1:3100/api/secrets/pass");
  });

  it("minutes: the task's limit, cut to 720 (the server adds its own margin)", async () => {
    const env = await onEnv();
    const { fetch, calls } = fakeFetch(() => json(200, { pass: PASS }));
    for (const m of [1, 7, 720, 721, 1440]) await askRunPass(env, "j1", m, { fetch, warn: () => {} });
    expect(calls.map((c) => bodyOf(c).minutes)).toEqual([1, 7, 720, 720, 720]);
  });

  it("no pass: each failure gives null and one line with a fixed reason, never the token or the answer's text", async () => {
    const cases: [string, Record<string, string>, (c: Call) => Response | Promise<Response>][] = [
      ["no console token", await onEnv(null), () => json(200, { pass: PASS })],
      ["403", await onEnv(), () => json(403, { error: `bad token ${TOKEN}` })],
      ["404", await onEnv(), () => json(404, { error: "not found" })],
      ["503", await onEnv(), () => json(503, { error: "no token" })],
      ["500", await onEnv(), () => new Response("test body text", { status: 500 })],
      ["bad answer", await onEnv(), () => new Response("not json test", { status: 200 })],
      ["bad answer", await onEnv(), () => json(200, {})],
      ["bad answer", await onEnv(), () => json(200, { pass: 5 })],
      ["bad answer", await onEnv(), () => json(200, { pass: "short-test" })],
      ["bad answer", await onEnv(), () => json(200, { pass: "test pass with a space 0001" })],
      ["bad answer", await onEnv(), () => json(200, { pass: "test-run-pass\n0001-abcdefgh" })],
      ["bad answer", await onEnv(), () => json(200, { pass: "test-run-pass-\u0000-0001-abcdefgh" })],
      ["bad answer", await onEnv(), () => json(200, { pass: "test-".padEnd(600, "0") })],
      ["bad answer", await onEnv(), () => json(200, { pass: PASS.slice(1) })],
      ["bad answer", await onEnv(), () => json(200, { pass: `${PASS}a` })],
      ["bad answer", await onEnv(), () => json(200, { pass: "test.run+pass/0001=".padEnd(43, "a") })],
      ["no console", await onEnv(), () => Promise.reject(new TypeError("fetch failed"))],
    ];
    for (const [reason, env, answer] of cases) {
      const { fetch, calls } = fakeFetch(answer);
      const lines: string[] = [];
      expect([reason, await askRunPass(env, "j1", 7, { fetch, warn: (l) => lines.push(l) })]).toEqual([reason, null]);
      expect(lines).toEqual([`[cron-runner] j1: secrets: no run pass (${reason})`]);
      expect(lines.join("")).not.toContain("test-console-token");
      expect(calls).toHaveLength(reason === "no console token" ? 0 : 1);
    }
  });

  it("the time limit is 3 s: a console that does not answer in time gives no pass", async () => {
    expect(PASS_TIMEOUT_MS).toBe(3000);
    const { fetch } = fakeFetch(hang);
    const lines: string[] = [];
    expect(await askRunPass(await onEnv(), "j1", 7, { fetch, warn: (l) => lines.push(l), timeoutMs: 30 })).toBeNull();
    expect(lines).toEqual(["[cron-runner] j1: secrets: no run pass (time limit)"]);
  });

  it("the end: one POST of { end: pass } with the console token; no pass, no call; a failure or no answer is ignored", async () => {
    expect(PASS_END_TIMEOUT_MS).toBeLessThanOrEqual(PASS_TIMEOUT_MS);
    const env = await onEnv();
    const ok = fakeFetch(() => json(200, { ok: true }));
    await endRunPass(env, PASS, { fetch: ok.fetch });
    expect(ok.calls).toHaveLength(1);
    expect(ok.calls[0].url).toBe("http://127.0.0.1:4999/api/secrets/pass");
    expect(headersOf(ok.calls[0])).toEqual({ "content-type": "application/json", "x-choibot": TOKEN });
    expect(bodyOf(ok.calls[0])).toEqual({ end: PASS });
    await endRunPass(env, null, { fetch: ok.fetch });
    expect(ok.calls).toHaveLength(1);
    await expect(endRunPass(env, PASS, { fetch: fakeFetch(() => Promise.reject(new TypeError("fetch failed"))).fetch })).resolves.toBeUndefined();
    await expect(endRunPass(env, PASS, { fetch: fakeFetch(() => json(503, {})).fetch })).resolves.toBeUndefined();
    await expect(endRunPass(env, PASS, { fetch: fakeFetch(hang).fetch, timeoutMs: 30 })).resolves.toBeUndefined();
  });

  it("the env: on, the pass next to the agent id (one spelling, as the id); an inherited pass is dropped; off, the same object", () => {
    const on = { CHIEF_ENABLED: "1", CHOIBOT_USER_TOKEN: "test-user-token-0001", X: "y" };
    const out = chiefCronEnv(on, "j1", PASS);
    expect(out).toMatchObject({ CHOIBOT_AGENT_ID: "cron:j1", CHOIBOT_AGENT_PASS: PASS, X: "y" });
    expect(Object.keys(out).filter((k) => k.endsWith("AGENT_PASS"))).toEqual(["CHOIBOT_AGENT_PASS"]);
    expect(on).not.toHaveProperty("CHOIBOT_AGENT_PASS");
    const inherited = { ...on, CHOIBOT_AGENT_PASS: "test-old-pass-0001", CHOIBOT_AGENT_PASS: "test-old-pass-0002" };
    for (const k of envKeys("AGENT_PASS")) expect(chiefCronEnv(inherited, "j1")).not.toHaveProperty(k);
    expect(chiefCronEnv(inherited, "j1", PASS)).toMatchObject({ CHOIBOT_AGENT_PASS: PASS });
    expect(chiefCronEnv(inherited, "j1", PASS)).not.toHaveProperty("CHOIBOT_AGENT_PASS");
    const off = { CHOIBOT_USER_TOKEN: "test-user-token-0001" };
    expect(chiefCronEnv(off, "j1", PASS)).toBe(off);
  });

  it("the mask pairs: the values of the secrets file, and the run pass under its env key", async () => {
    const env = await onEnv();
    await mkdir(join(env.CHIEF_DATA_DIR, "secrets"));
    const rec = (value: string) => ({ value, note: "", createdAt: 1, changedAt: 1, changedBy: "test", usedAt: null, usedBy: null });
    await writeFile(join(env.CHIEF_DATA_DIR, "secrets", "secrets.json"), JSON.stringify({ v: 1, secrets: { HELIUS_RPC_URL: rec("https://fake-rpc.test/value-0001") } }));
    const file = readPairsSync(join(env.CHIEF_DATA_DIR, "secrets"));
    expect(file).toEqual([{ name: "HELIUS_RPC_URL", value: "https://fake-rpc.test/value-0001" }]);
    expect(maskPairs(env, null)).toEqual(file);
    expect(maskPairs(env, PASS)).toEqual([...file, { name: "CHOIBOT_AGENT_PASS", value: PASS }]);
    expect(maskText(`rpc https://fake-rpc.test/value-0001 pass ${PASS}`, maskPairs(env, PASS))).toBe("rpc [secret HELIUS_RPC_URL] pass [secret CHOIBOT_AGENT_PASS]");
    // No secrets file: the pass alone (or nothing).
    expect(maskPairs(await onEnv(), null)).toEqual([]);
  });

  // The real route (server/secrets/api.ts) on a real loopback listener, with a real chief core (its
  // gate and its console token file), the real pass store and a secrets file in a temp folder.
  it("against the real route: the pass of the task, the use with the id that `secret run` sends (cron:<job>), the end", async () => {
    const root = await tmp();
    const core = makeChiefCore({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_DATA_DIR: root }, { agents: { load: async () => null }, log: () => {} });
    core.writeConsoleToken();
    const store = new SecretStore(secretsDirOf(root));
    await store.add({ name: "DUNE_API_KEY", value: "fake-dune-key-0001", by: "test" });
    const passes = new RunPassStore();
    const app = Fastify();
    registerSecretsApi(app, { gate: core.gate, store, passes, agents: { load: async () => null }, runner: { devices: core.devices, token: () => core.noticeToken }, log: () => {} });
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const env = { CHIEF_ENABLED: "1", CHIEF_DATA_DIR: root, PORT: String((app.server.address() as AddressInfo).port) };
      const lines: string[] = [];
      const pass = await askRunPass(env, "price-check", 7, { warn: (l) => lines.push(l) });
      expect(lines).toEqual([]);
      expect(pass).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(passes.ownerOf(pass!)).toBe("task:price-check");
      // What `secret run` of the task sends: the headers of its env (bin/lib/client.ts agentHeadersFromEnv).
      const use = async (job: string) => {
        const r = await fetch(`http://127.0.0.1:${env.PORT}/api/secrets/use`, {
          method: "POST", headers: { "content-type": "application/json", ...agentHeadersFromEnv(chiefCronEnv(env, job, pass)) },
          body: JSON.stringify({ names: ["DUNE_API_KEY"] }),
        });
        return { status: r.status, has: (await r.text()).includes("fake-dune-key-0001") };
      };
      expect(await use("price-check")).toEqual({ status: 200, has: true });
      expect(await use("other-task")).toEqual({ status: 403, has: false });
      await endRunPass(env, pass);
      expect(passes.ownerOf(pass!)).toBeNull();
      expect(await use("price-check")).toEqual({ status: 403, has: false });
    } finally {
      await app.close();
    }
  });
});

// Ruling 2c-8-a (b): the runner's copy of hardenedDeployment (P4), the only
// non-TS reader. Parity on the cases that decide it.
describe("hardenedCron", () => {
  const LOG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" };
  const TG = {
    CHIEF_ENABLED: "1", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", TELEGRAM_BOT_TOKEN: "t",
    TELEGRAM_ISSUES_USER_ID: "42", TELEGRAM_MASTER_CHAT_ID: "-100123", TELEGRAM_MASTER_THREAD_ID: "7",
  };
  const CASES: Record<string, string | undefined>[] = [
    {}, { CHIEF_AGENT_UID: "1001" }, { ...LOG }, { ...LOG, CHIEF_AGENT_UID: "1001" }, { ...LOG, CHIEF_AGENT_UID: " 1001 " },
    { ...LOG, CHIEF_AGENT_UID: "0" }, { ...LOG, CHIEF_AGENT_UID: "-1" }, { ...LOG, CHIEF_AGENT_UID: "01001" },
    { ...LOG, CHIEF_AGENT_UID: "4294967294" }, { ...LOG, CHIEF_AGENT_UID: "4294967295" }, { ...LOG, CHIEF_AGENT_UID: "1e3" },
    { ...LOG, CHIEF_AGENT_UID: "12345678901" }, { ...LOG, CHIEF_ENABLED: "0", CHIEF_AGENT_UID: "1001" },
    { ...LOG, CHIEF_ENABLED: "true", CHIEF_AGENT_UID: "1001" }, { ...LOG, CHIEF_CONSOLE_URL: "", CHIEF_AGENT_UID: "1001" },
    { ...LOG, CHIEF_USER_AUTH: "magic", CHIEF_AGENT_UID: "1001" }, { ...LOG, CHIEF_USER_AUTH: "", CHIEF_AGENT_UID: "1001" },
    { ...TG, CHIEF_USER_AUTH: "log", CHIEF_AGENT_UID: "1001" }, { ...TG, CHIEF_AGENT_UID: "1001" },
    { ...TG, CHIEF_USER_AUTH: "telegram", CHIEF_AGENT_UID: "1001" }, { ...TG, TELEGRAM_MASTER_THREAD_ID: "0", CHIEF_AGENT_UID: "1001" },
    { ...TG, TELEGRAM_MASTER_CHAT_ID: "100", CHIEF_AGENT_UID: "1001" }, { ...TG, TELEGRAM_ISSUES_USER_ID: "x", CHIEF_AGENT_UID: "1001" },
    { ...TG, TELEGRAM_BOT_TOKEN: "", CHIEF_AGENT_UID: "1001" }, { ...TG, TELEGRAM_MASTER_CHAT_ID: " -100123 ", CHIEF_AGENT_UID: "1001" },
    { ...TG, TELEGRAM_MASTER_THREAD_ID: "99999999999999999999", CHIEF_AGENT_UID: "1001" },
  ];
  it("equals the server's hardenedDeployment on every case", () => {
    for (const env of CASES) expect(hardenedCron(env), JSON.stringify(env)).toBe(hardenedDeployment(env));
    expect(CASES.filter((e) => hardenedCron(e)).length).toBeGreaterThan(2);
    expect(CASES.filter((e) => !hardenedCron(e)).length).toBeGreaterThan(10);
  });
  it("hardenedCronArgs: the two flags when hardened, else none", () => {
    expect(hardenedCronArgs({ ...LOG, CHIEF_AGENT_UID: "1001" })).toEqual(["--setting-sources", "user", "--strict-mcp-config"]);
    expect(hardenedCronArgs({ ...LOG })).toEqual([]);
    expect(hardenedCronArgs({})).toEqual([]);
  });
});

// Ruling F1: the runner's port of the server's claudeConfigProblem.
describe("claudeConfigProblem (runner port)", () => {
  it("equals the server's on every fixture", async () => {
    const self = process.getuid!();
    const d = await tmp();
    const cases: [string, () => Promise<void>][] = [
      ["0700, no settings", async () => { await chmod(d, 0o700); }],
      ["0770 dir", async () => { await chmod(d, 0o770); }],
      ["0755 dir, 0600 settings", async () => { await chmod(d, 0o755); await writeFile(join(d, "settings.json"), "{}"); await chmod(join(d, "settings.json"), 0o600); }],
      ["0664 settings", async () => { await chmod(join(d, "settings.json"), 0o664); }],
      ["0646 settings", async () => { await chmod(join(d, "settings.json"), 0o646); }],
    ];
    for (const [what, set] of cases) {
      await set();
      for (const uid of [self, self + 1]) {
        expect(claudeConfigProblem(d, uid), what).toBe(tsClaudeConfigProblem(d, uid));
      }
    }
    expect(claudeConfigProblem(join(d, "missing"), self)).toBeNull();
    expect(tsClaudeConfigProblem(join(d, "missing"), self)).toBeNull();
  });
  it("hardenedRunRefusal: hardened only; CLAUDE_CONFIG_DIR, else HOME/.claude", async () => {
    const LOG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" };
    const d = await tmp();
    await chmod(d, 0o770);
    const cwd = await tmp(); // mkdtemp: 0700, ours
    expect(hardenedRunRefusal({ ...LOG, CLAUDE_CONFIG_DIR: d }, cwd)).toBe(`claude config ${d} mode 0770 is group- or other-writable`);
    expect(hardenedRunRefusal({ ...LOG, CHIEF_AGENT_UID: "", CLAUDE_CONFIG_DIR: d }, cwd)).toBeNull();
    const home = await tmp();
    await mkdir(join(home, ".claude"));
    await chmod(join(home, ".claude"), 0o777);
    expect(hardenedRunRefusal({ ...LOG, HOME: home }, cwd)).toBe(`claude config ${join(home, ".claude")} mode 0777 is group- or other-writable`);
    await chmod(join(home, ".claude"), 0o700);
    expect(hardenedRunRefusal({ ...LOG, HOME: home }, cwd)).toBeNull();
    await chmod(cwd, 0o770);
    expect(hardenedRunRefusal({ ...LOG, HOME: home }, cwd)).toMatch(/^job cwd .* mode 0770 lets a group or others write it/);
  });
});

// Strong protection with the agents' login (pick A): the runner's copies of the server's helper
// call. The keep list and the defaults must equal server/agents/terminal.ts and agentlogin.ts.
describe("strong task: parity with the server's helper call", () => {
  const STRONG = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "1001", AGENT_CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude" };
  it("the keep list is SUDO_ENV_KEEP", async () => {
    const { SUDO_ENV_KEEP } = await import("../../server/agents/terminal.js");
    const { STRONG_ENV_KEEP } = await import("./chief-cron.mjs");
    expect([...STRONG_ENV_KEEP]).toEqual([...SUDO_ENV_KEEP]);
  });
  it("on and off as the server's agentAuthOf, with the same sudo, helper, uid and folder", async () => {
    const { agentAuthOf } = await import("../../server/agents/agentlogin.js");
    const { strongTask } = await import("./chief-cron.mjs");
    for (const env of [
      STRONG, { ...STRONG, AGENT_SUDO_BIN: "/x/sudo", AGENT_EXEC_HELPER: "/x/helper" }, { ...STRONG, CHIEF_AGENT_UID: undefined },
      { ...STRONG, CHIEF_ENABLED: undefined }, { ...STRONG, AGENT_CLAUDE_CONFIG_DIR: "rel" }, { ...STRONG, AGENT_CLAUDE_CONFIG_DIR: "" },
    ]) {
      const a = agentAuthOf(env);
      expect([env, strongTask(env)]).toEqual([env, a ? { ...a.exec, configDir: a.configDir } : null]);
    }
  });
  it("the call: sudo argv of claude-task, and an env of the keep list only, with the agents' folder", async () => {
    const { strongTask, strongTaskCall, STRONG_ENV_KEEP } = await import("./chief-cron.mjs");
    const c = strongTaskCall(strongTask(STRONG)!, "/srv/w/repo", 30, ["-p", "x"], { CHOIBOT_AGENT_ID: "cron:j", TELEGRAM_BOT_TOKEN: "t", CLAUDE_CONFIG_DIR: "/home/choibot/.claude", PATH: "/usr/bin" });
    expect(c.bin).toBe("/usr/bin/sudo");
    // The same form as the server's helperArgv: no --preserve-env (sudo would log each value).
    expect(c.args).toEqual(["-n", "-u", "#1001", "/usr/local/bin/choibot-agent-exec", "claude-task", "/srv/w/repo", "30", "--", "-p", "x"]);
    const { helperArgv } = await import("../../server/agents/terminal.js");
    expect([c.bin, ...c.args.slice(0, 4)]).toEqual(helperArgv({ sudo: "/usr/bin/sudo", helper: "/usr/local/bin/choibot-agent-exec", uid: 1001 }, "claude-task", []).slice(0, 5));
    expect(c.env).toEqual({ CHOIBOT_AGENT_ID: "cron:j", CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude" });
  });
  it("the hop keeps the agent id, the run pass and PORT; the sudoers line and the helper keep both spellings", async () => {
    const { strongTask, strongTaskCall } = await import("./chief-cron.mjs");
    const pass = "test-run-pass-0001-abcdefghijklmnopqrstu";
    const child = chiefCronEnv({ ...STRONG, PORT: "4999", CHOIBOT_USER_TOKEN: "test-user-token-0001" }, "j", pass);
    const c = strongTaskCall(strongTask(STRONG)!, "/srv/w/repo", 30, ["-p", "x"], child);
    expect(c.env).toEqual({ CHOIBOT_AGENT_ID: "cron:j", CHOIBOT_AGENT_PASS: pass, PORT: "4999", CLAUDE_CONFIG_DIR: "/home/choibot-agent/.claude" });
    expect(c.args.join("\n")).not.toContain(pass);
    const sudoers = /env_keep \+= "([^"]+)"/.exec(readFileSync(new URL("../../deploy/choibot-agent-exec.sudoers.example", import.meta.url), "utf8"))![1].split(" ");
    const helper = /^readonly ENV_KEEP=\(([^)]+)\)$/m.exec(readFileSync(new URL("../../deploy/choibot-agent-exec", import.meta.url), "utf8"))![1].split(" ");
    for (const k of [...envKeys("AGENT_ID"), ...envKeys("AGENT_PASS"), "PORT"]) expect([k, sudoers.includes(k), helper.includes(k)]).toEqual([k, true, true]);
  });
});
