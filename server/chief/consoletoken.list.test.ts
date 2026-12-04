// The list of what the token of the console's own account opens (consoletoken.ts). Each start of the
// console writes it, with or without strong protection; with none it opens TWO routes, the notice of
// a script and the run pass of a recurring task. Two proofs: who names the token or takes its level
// in the source, and each route asked.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAddDevice } from "./adddevice.js";
import { registerChiefApi } from "./api.js";
import { CONSOLE_HEADER } from "./auth.js";
import { makeChiefCore, weekCounts } from "./boot.js";
import { registerBrainApi, type BrainApiDeps } from "./brain/api.js";
import { chiefPaths } from "./paths.js";
import type { QueueActions } from "./queue/actions.js";
import { registerQueueApi, type QueueApiDeps } from "./queue/api.js";
import { registerRelaunchRoute, type ChiefRelaunchCtx } from "./relaunch.js";
import { registerSecretsApi, SECRETS_API_ERR } from "../secrets/api.js";
import { RunPassStore } from "../secrets/pass.js";
import { SecretStore, secretsDirOf } from "../secrets/store.js";

const SERVER = fileURLToPath(new URL("..", import.meta.url));
const NOTICE = "POST /api/queue/notice";
const PASS = "POST /api/secrets/pass";
const WHAT_TO_CHECK = [
  'A place that names the console token or takes the level "console" is new or gone.',
  "The token is there on each install, also with no strong protection, where a program of the person's own account can read it.",
  "Check a new one: with no strong protection the gate gets no console token (boot.ts), and the place opens nothing but the notice and the run pass.",
  "Then write it in this list.",
].join(" ");

describe("who names the console token or takes its level (server/, no tests)", () => {
  // A name of the token or of its list, and the word "console" where a level is compared, listed or
  // the key of an object.
  const PLACE = /\b(?:CONSOLE_RULES|CONSOLE_HEADER|noticeToken|consoleToken|writeConsoleToken|makeConsoleToken|readConsoleToken)\b|\bnotice\??\.token\b|(?<=[{,]\s*)(?:console|"console"|'console')\s*:|x-choibot|console-token|(?:[!=]==?|\bcase|[[,(])\s*["'`]console["'`]|["'`]console["'`]\s*[!=]==?/g;
  // Whole-line comments and the end of a line after " //": a word in a comment is no place.
  const code = (text: string): string => text.replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/(?:^|\s)\/\/.*$/gm, "");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.(?:ts|mjs)$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : []);
  const placesIn = (text: string): string[] => [...code(text).matchAll(PLACE)].map((m) => m[0].replace(/\s+/g, " ")).sort();

  const count = (places: string[]): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const p of places) out[p] = (out[p] ?? 0) + 1;
    return out;
  };

  it("the scan sees each form of a place and no comment", () => {
    for (const line of [
      'if (caller.level === "console") return true;', "if ('console' !== c.level) return;", 'case "console": return ok();',
      'const OK = new Set(["user", "console"]);', 'if (["console"].includes(level)) go();', "callerOf(h, { devices, agents, consoleToken })",
      'const LEVELS = [\n  "user",\n  "console",\n];', 'req.headers["x-choibot"]',
      "const ALLOW = { user: true, console: true };", "d.notice.token()?.verify(given)", "d.notice?.token()",
    ]) expect(placesIn(line), line).toHaveLength(1);
    expect(placesIn('// caller.level === "console"\nconst a = 1; // consoleToken\n/* CONSOLE_RULES\n consoleToken */\nconsole.log("a");')).toEqual([]);
  });

  it("is this list", () => {
    const found = Object.fromEntries(files(SERVER).map((f) => [relative(SERVER, f), count(placesIn(readFileSync(f, "utf8")))] as const).filter(([, p]) => Object.keys(p).length > 0));
    expect(found, WHAT_TO_CHECK).toEqual({
      // The token: its file, its header, the one check of it.
      "chief/paths.ts": { consoleToken: 2, "console-token": 1 },
      "chief/consoletoken.ts": { makeConsoleToken: 1, readConsoleToken: 1 },
      "chief/auth.ts": { CONSOLE_HEADER: 2, "x-choibot": 1, consoleToken: 2 },
      // Made at each start; given to the gate with strong protection only.
      "chief/boot.ts": { makeConsoleToken: 2, noticeToken: 3, writeConsoleToken: 2, consoleToken: 2 },
      // The two routes that take the token with no strong protection: the notice and the run pass.
      "index.ts": { noticeToken: 2, writeConsoleToken: 1 },
      "chief/queue/api.ts": { CONSOLE_HEADER: 2, consoleToken: 1, "notice?.token": 1, '!== "console"': 1 },
      "secrets/api.ts": { CONSOLE_HEADER: 2, consoleToken: 1, '!== "console"': 1 },
      // With strong protection: its short list of routes.
      "chief/access.ts": { CONSOLE_RULES: 2, '=== "console"': 1, "console:": 2 },
      // A refusal: this level has no agent, so it has no messages.
      "chief/messages/api.ts": { '=== "console"': 1 },
      // The same word for another thing: the owner of a folder, who closed a work item, a group of
      // programs, reserved names, the words for a folder or an account.
      "chief/homeslayout.ts": { '=== "console"': 2 },
      "chief/work/view.ts": { '=== "console"': 1 },
      "health/monitor.ts": { '=== "console"': 1 },
      "cron/form.ts": { '["console"': 1 },
      "files/wide.ts": { "console:": 1 },
      "chief/relaunch.ts": { "console:": 1 },
      "svc/rules.mjs": { '["console"': 1 },
    });
  });
});

// The routes of the chief (pairing, devices, brain, Queue, secrets), on a real core, each asked two
// times: with no credential and with the console token alone. A start per walk, so that neither sees
// the other's.
describe("with no strong protection the console token opens the notice route and the run pass route, and nothing else", () => {
  const dirs: string[] = [];
  // A pairing link is printed for the person who starts the console.
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => {}); });
  afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  const ENVS = {
    "a local console": { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" },
    "a console with the Telegram sign-in": { CHIEF_ENABLED: "1", CHIEF_CONSOLE_URL: "https://c", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ISSUES_USER_ID: "42", TELEGRAM_MASTER_CHAT_ID: "-100", TELEGRAM_MASTER_THREAD_ID: "2" },
  };

  async function walk(env: Record<string, string>, withToken: boolean) {
    const root = mkdtempSync(join(tmpdir(), "chief-list-"));
    dirs.push(root);
    const agents = { load: async () => null };
    const core = makeChiefCore({ ...env, CHIEF_DATA_DIR: root }, { agents, log: vi.fn() });
    expect([core.misconfigured, core.hardened()]).toEqual([null, false]);
    core.writeConsoleToken();
    await core.devices.add("desk"); // a console with no paired device takes no notice
    const own = readFileSync(chiefPaths(root).consoleToken, "utf8").trim();
    // A part behind the route: a request that comes so far shows with the level that the part gets.
    const reached = async (...args: unknown[]) => ({ code: 299, body: { error: args.flatMap((a) => (a as { level?: string } | undefined)?.level ?? []).join() } });
    const part = new Proxy({}, { get: () => reached }) as never;
    const app = Fastify();
    const routes: [string, string][] = [];
    app.addHook("onRoute", (r) => { for (const m of [r.method].flat()) if (m !== "HEAD") routes.push([m, r.url]); });
    registerChiefApi(app, { gate: core.gate, pairing: core.pairing, devices: core.devices, consoleUrl: core.consoleUrl });
    registerAddDevice(app, { gate: core.gate, devices: core.devices, file: core.paths.addCode, changed: () => {}, address: async () => null, account: () => null });
    registerBrainApi(app, { gate: core.gate, devices: core.devices, decisions: core.decisions, surface: () => "tab", rules: core.rules, classified: core.classified, paths: core.paths, hub: part, distill: part, telegram: part } as BrainApiDeps);
    registerRelaunchRoute(app, { gate: core.gate, ctx: {} as ChiefRelaunchCtx, retry: { arm: () => {} } });
    registerQueueApi(app, {
      gate: core.gate, undoMs: 1, store: core.queue, actions: part as QueueActions, agents, add: reached as never, events: { addQueue: async () => {} },
      weekMetrics: () => weekCounts(core), hardened: () => core.hardened(), prWatch: { refreshSoon: () => {} }, previewEnabled: true,
      autoAnswer: part, merge: part, share: part, work: part, notice: { devices: core.devices, token: () => core.noticeToken }, log: vi.fn(),
    } as QueueApiDeps);
    registerSecretsApi(app, {
      gate: core.gate, store: new SecretStore(secretsDirOf(root)), passes: new RunPassStore(), agents,
      runner: { devices: core.devices, token: () => core.noticeToken }, log: vi.fn(),
    });
    await app.ready();
    const { id } = await core.queue.add({ kind: "question", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app", area: "app", title: "t", body: "b", blocking: false });
    const answers: Record<string, string> = {};
    for (const [method, route] of routes) {
      const url = route.replace(":id", route.startsWith("/api/queue/") ? id : "a1").replace(/:\w+/g, "x");
      const res = await app.inject({
        method: method as "GET", url, headers: withToken ? { [CONSOLE_HEADER]: own } : {},
        ...(method === "GET" ? {} : { payload: route === "/api/queue/notice" ? { title: "t", body: "b" } : route === "/api/secrets/pass" ? { job: "x", minutes: 60 } : { label: "x", value: "approve", minutes: 60 } }),
      });
      const error = (res.headers["content-type"] ?? "").toString().includes("json") ? (res.json() as { error?: unknown }).error : undefined;
      answers[`${method} ${route}`] = `${res.statusCode} ${typeof error === "string" ? error : ""}`.trim();
    }
    await app.close();
    return answers;
  }

  it.each(Object.entries(ENVS))("%s", async (_name, env) => {
    const none = await walk(env, false);
    const own = await walk(env, true);
    expect(none[NOTICE]).toBe("403 only a script of the console's own account");
    expect(own[NOTICE]).toBe("200");
    expect(none[PASS]).toBe(`403 ${SECRETS_API_ERR.passOnly}`);
    expect(own[PASS]).toBe("200");
    expect(own).toEqual({ ...none, [NOTICE]: "200", [PASS]: "200" });
    // The walk is not empty: these routes are there, and most refuse a caller with no credential.
    expect(Object.values(none).length).toBeGreaterThanOrEqual(40);
    expect(Object.values(none).filter((a) => a.startsWith("403 ")).length).toBeGreaterThanOrEqual(29);
    expect(none["POST /api/queue/:id/recommend"]).toBe("299 none");
  });
});
