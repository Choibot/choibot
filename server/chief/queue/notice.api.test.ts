// POST /api/queue/notice: who passes, the limits and the one chain. A real chief core (its gate, its
// devices, its token file) with the Queue routes on it, with and without strong protection.
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../agents/store.js";
import { COORDINATOR_ID } from "../../coordinator/paths.js";
import { listenerKind } from "../../frontproxy.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { ACCESS_ERR, FORWARDED_HEADERS, registerStrongAccess } from "../access.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, CONSOLE_HEADER, USER_HEADER } from "../auth.js";
import { makeChiefCore, type ChiefCore } from "../boot.js";
import { ClaimLinks } from "../claimlink.js";
import { BoxCodes, registerFirstRun } from "../firstrun.js";
import { AREA_RE } from "../leads/areas.js";
import { chiefPaths } from "../paths.js";
import { CHIEF_ERR } from "../gate.js";
import type { QueueActions } from "./actions.js";
import { registerQueueApi } from "./api.js";
import { isNotice, NOTICE_LIMITS, NOTICE_PLACE } from "./notice.js";
import { QueueStore, type NewItem } from "./store.js";
import type { QueueItem } from "./types.js";
import { configureMask } from "../../secrets/mask.js";
import { SecretStore, secretsDirOf } from "../../secrets/store.js";

// The real answer, until a test says that a request came over the front proxy.
vi.mock("../../frontproxy.js", async (load) => {
  const real = await load<typeof import("../../frontproxy.js")>();
  return { ...real, listenerKind: vi.fn(real.listenerKind) };
});

type H = Record<string, string>;
const PLAIN = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999" };
const STRONG = { ...PLAIN, CHIEF_AGENT_UID: "1234" };
const ROUTE = "/api/queue/notice";
const ONLY = { error: "only a script of the console's own account" };
const UNPAIRED = { error: "no device is paired with this console, so nobody can read a notice: pair a device first" };
const IN = { title: "Backup failed", body: "The disk is full.\nFree 2 GB." };
const HOUR = NOTICE_LIMITS.hourMs;

const rec = (id: string, kind?: string): AgentRecord => ({
  id, label: id, repo: "/ws/app", worktree: "/w", branch: "b", baseBranch: "main", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...(kind ? { kind: kind as AgentRecord["kind"] } : {}),
});
const RECORDS: Record<string, AgentRecord> = {
  a1: rec("a1"), "lead-app": rec("lead-app", "lead"),
  [FLEET_MASTER_ID]: rec(FLEET_MASTER_ID, "fleet-master"), [COORDINATOR_ID]: rec(COORDINATOR_ID, "coordinator"),
};
const agents = { load: async (id: string) => RECORDS[id] ?? null };
const agentHdr = (id: string): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });

let root: string;
let app: FastifyInstance;
let core: ChiefCore;
let store: QueueStore;
let t: number;
let logs: string[];
let own: string;
let kinds: string[];
const addQueue = vi.fn(async () => {});

// The console at a start: a new core and a new store on the same folder, as after a restart. With a
// paired device, and with no lock of a first start, until a test says otherwise.
async function start(env: H = PLAIN, o: { token?: boolean; paired?: boolean; lock?: boolean } = {}) {
  await app?.close();
  core = makeChiefCore({ ...env, CHIEF_DATA_DIR: root }, { agents, log: (s) => { logs.push(s); } });
  core.writeConsoleToken();
  if (o.paired !== false && (await core.devices.list()).length === 0) await core.devices.add("desk");
  const file = chiefPaths(root).consoleToken;
  own = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  store = new QueueStore(core.queue.dir, { now: () => t, log: (s) => { logs.push(s); }, onChange: (i) => { kinds.push(`${i.kind} ${i.status}`); } });
  app = Fastify();
  if (o.lock) {
    registerFirstRun(app, {
      devices: core.devices, codes: new BoxCodes(core.paths.pairCode),
      links: new ClaimLinks({ firstStart: core.paths.firstStart, state: core.paths.claimLink }), caller: (req) => core.gate.caller(req), pageRoute: "/*",
    });
  }
  registerStrongAccess(app, { gate: core.gate, agents, queue: store, pageRoute: "/*", env });
  registerQueueApi(app, {
    gate: core.gate, undoMs: 1, store, actions: {} as QueueActions, agents,
    add: async () => { throw new Error("no add here"); }, events: { addQueue },
    weekMetrics: async () => ({ decisions: 0, corrections: 0 }), hardened: () => false,
    prWatch: { refreshSoon: () => {} }, previewEnabled: false,
    notice: { devices: core.devices, token: () => (o.token === false ? undefined : core.noticeToken) },
    now: () => t, log: (s) => { logs.push(s); },
  });
  await app.ready();
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "chief-notice-"));
  t = 9_000_000_000;
  logs = [];
  kinds = [];
  addQueue.mockClear();
  await start();
});
afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });

const post = (payload: unknown = IN, headers: H = { [CONSOLE_HEADER]: own }, o: { remoteAddress?: string } = {}) =>
  app.inject({ method: "POST", url: ROUTE, headers, payload: payload as object, ...o });
const made = async (payload: unknown = IN): Promise<string> => {
  const r = await post(payload);
  expect([r.statusCode, r.json()]).toEqual([200, { id: expect.stringMatching(/^q[0-9a-z]{8}$/) }]);
  return (r.json() as { id: string }).id;
};
const refused = async (payload: unknown = IN): Promise<[number, string]> => {
  const r = await post(payload);
  return [r.statusCode, (r.json() as { error: string }).error];
};
const set = (id: string, o: Partial<QueueItem>) => store.withItem(id, async () => { await store.write({ ...(await store.get(id))!, ...o }); });
const n = (i: number) => ({ title: `n${i}`, body: "b" });

describe("a notice", () => {
  it("is a question of the console from a script: it blocks nobody, has no options, and no digest line goes to the master", async () => {
    const id = await made({ title: " Backup failed ", body: "The disk is full.\r\nFree 2 GB.\n\n", kind: "question", blocking: false });
    const item = (await store.get(id))!;
    expect(item).toEqual({
      id, kind: "question", status: "open", agentId: "console", createdBy: { agentId: "console", kind: "script" },
      repo: NOTICE_PLACE, area: NOTICE_PLACE, ...IN, blocking: false, createdAt: t, updatedAt: t, history: [], answerSeq: 0,
    });
    expect(isNotice(item)).toBe(true);
    // The store's one event: the Telegram card and the page come from it, as for each other ticket.
    expect(kinds).toEqual(["question open"]);
    expect(addQueue).not.toHaveBeenCalled();
  });

  it("a bad input is 400 with one line, and nothing is stored", async () => {
    expect(await refused({ ...IN, html: { file: "a.html" } })).toEqual([400, "html is not a key of a notice: use title and body"]);
    expect(await refused({ ...IN, blocking: true })).toEqual([400, "blocking must be false"]);
    expect(await refused({ title: "t", body: "1\n2\n3\n4\n5\n6\n7" })).toEqual([400, "body must be at most 6 lines"]);
    expect(await refused([])).toEqual([400, "a notice is an object with title and body"]);
    expect(await store.list()).toEqual([]);
  });

  it("a request of more than 16 KB is refused before its text is read", async () => {
    const r = await post({ title: "t", body: Array.from({ length: 6 }, () => "x".repeat(10_000)).join("\n") });
    expect(r.statusCode).toBe(413);
    // One that is too long and still small gets the line that says why.
    expect(await refused({ title: "t", body: "x".repeat(10_000) })).toEqual([400, "body must be 1 to 500 characters"]);
    expect(await store.list()).toEqual([]);
  });

  it("is in the list of no lead: no area has its place as a name, also an area with the name notice", async () => {
    const id = await made();
    const ids = async (area: string): Promise<string[]> => {
      const r = await app.inject({ method: "GET", url: `/api/queue?area=${encodeURIComponent(area)}`, headers: { [USER_HEADER]: await core.devices.add(`d${area.length}`) } });
      return (r.json() as { items: QueueItem[] }).items.map((i) => i.id);
    };
    for (const area of ["notice", "script", "script-notice"]) {
      expect([area, AREA_RE.test(area), await ids(area)]).toEqual([area, true, []]);
    }
    expect([AREA_RE.test(NOTICE_PLACE), await ids(NOTICE_PLACE)]).toEqual([false, [id]]);
  });
});

describe("who passes", () => {
  // Each caller that is not the console's own account. With strong protection the hook of
  // access.ts stops all of them but the paired device, which the route itself refuses.
  const callers = async (): Promise<[string, H, number, unknown][]> => {
    const user = await core.devices.add("laptop");
    const token = { [CONSOLE_HEADER]: own };
    const agent = { error: ACCESS_ERR.agent }, pair = { error: CHIEF_ERR.pairRequired };
    return [
      ["the user", { [USER_HEADER]: user }, 403, ONLY],
      ["the user with the token", { [USER_HEADER]: user, ...token }, 403, ONLY],
      ["an agent", agentHdr("a1"), 403, agent],
      ["an agent with the token", { ...agentHdr("a1"), ...token }, 403, agent],
      ["a lead with the token", { ...agentHdr("lead-app"), ...token }, 403, agent],
      ["the master with the token", { ...agentHdr(FLEET_MASTER_ID), ...token }, 403, agent],
      ["the Coordinator with the token", { ...agentHdr(COORDINATOR_ID), ...token }, 403, expect.anything()],
      ["a job", { [AGENT_HEADER]: "cron:nightly" }, 401, pair],
      ["a job with the token", { [AGENT_HEADER]: "cron:nightly", ...token }, 401, pair],
      ["nobody", {}, 401, pair],
      ["a wrong token", { [CONSOLE_HEADER]: `${own.slice(0, 42)}${own.endsWith("A") ? "B" : "A"}` }, 401, pair],
      ["an empty token", { [CONSOLE_HEADER]: "" }, 401, pair],
      ["a user token that does not verify, with the token", { [USER_HEADER]: "x".repeat(43), ...token }, 401, pair],
    ];
  };

  it("with no strong protection: only the token of the console's own account", async () => {
    for (const [who, headers] of await callers()) {
      const r = await post(IN, headers);
      expect([who, r.statusCode, r.json()]).toEqual([who, 403, ONLY]);
    }
    expect(await store.list()).toEqual([]);
    await made();
  });

  it("with strong protection: the same one caller", async () => {
    await start(STRONG);
    for (const [who, headers, code, body] of await callers()) {
      const r = await post(IN, headers);
      expect([who, r.statusCode, r.json()]).toEqual([who, code, body]);
    }
    expect(await store.list()).toEqual([]);
    await made();
  });

  it("only from this server: another peer, a forwarding header and the front proxy are refused", async () => {
    for (const env of [PLAIN, STRONG]) {
      await start(env);
      const token = { [CONSOLE_HEADER]: own };
      expect((await post(IN, token, { remoteAddress: "203.0.113.7" })).json()).toEqual(ONLY);
      for (const h of FORWARDED_HEADERS) {
        const r = await post(IN, { ...token, [h]: "127.0.0.1" });
        expect([h, r.statusCode, r.json()]).toEqual([h, 403, ONLY]);
      }
    }
    await start();
    vi.mocked(listenerKind).mockReturnValueOnce("proxy");
    const r = await post();
    expect([r.statusCode, r.json()]).toEqual([403, ONLY]);
    expect(await store.list()).toEqual([]);
  });

  it("the token of the last start does not pass after a restart", async () => {
    const old = own;
    await start();
    expect((await post(IN, { [CONSOLE_HEADER]: old })).json()).toEqual(ONLY);
  });

  // An install with the old names, one with the new names (it has the lock of a first start), and one
  // with the Telegram sign-in. Each with no strong protection and with it.
  it.each<[string, H, boolean]>([
    ["old names", PLAIN, false],
    ["new names", PLAIN, true],
    ["the Telegram sign-in", { CHIEF_ENABLED: "1", CHIEF_CONSOLE_URL: "https://c", TELEGRAM_BOT_TOKEN: "t", TELEGRAM_ISSUES_USER_ID: "42", TELEGRAM_MASTER_CHAT_ID: "-100", TELEGRAM_MASTER_THREAD_ID: "2" }, false],
  ])("a console with no paired device refuses, with the same line on each install: %s", async (_name, env, lock) => {
    await core.devices.revoke("desk");
    for (const e of [env, { ...env, CHIEF_AGENT_UID: "1234" }]) {
      await start(e, { paired: false, lock });
      const r = await post();
      expect([r.statusCode, r.json()]).toEqual([403, UNPAIRED]);
      // Who has no token does not read here whether a device is paired.
      const none = (await post(IN, {})).json();
      expect(none).toEqual(e.CHIEF_AGENT_UID ? { error: CHIEF_ERR.pairRequired } : ONLY);
      expect(await store.list()).toEqual([]);
      await core.devices.add("phone");
      expect((await post(IN, {})).json()).toEqual(none);
      await made();
      await core.devices.revoke("phone");
      for (const i of await store.list()) rmSync(join(store.dir, `${i.id}.json`));
    }
  });

  it("a start that wrote no token: one plain line for a script that sends one, the 403 for each other caller; misconfigured is 503 as each Queue route", async () => {
    await start(PLAIN, { token: false });
    expect(await refused()).toEqual([503, "this console has no token for scripts: see its log, then start it again"]);
    for (const headers of [{}, agentHdr("a1"), { [USER_HEADER]: await core.devices.add("laptop") }]) {
      const r = await post(IN, headers);
      expect([r.statusCode, r.json()]).toEqual([403, ONLY]);
    }
    // No console address: the Queue is misconfigured.
    await start({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log" }, { token: false });
    expect(await refused()).toEqual([503, CHIEF_ERR.misconfigured]);
  });
});

describe("the same notice again", () => {
  it("while it is open or snoozed: the same id, and nothing is written", async () => {
    const id = await made();
    const file = join(store.dir, `${id}.json`);
    const before = readFileSync(file, "utf8");
    t += 1000;
    // Cleaned first: the same text with other line ends is the same notice.
    expect(await made({ title: "Backup failed ", body: IN.body.replace("\n", "\r\n") })).toBe(id);
    expect(readFileSync(file, "utf8")).toBe(before);
    await set(id, { status: "snoozed", snoozedUntil: t + HOUR });
    // Also after the hour, and after a restart.
    t += 2 * HOUR;
    await start();
    expect(await made()).toBe(id);
    expect(await store.list()).toHaveLength(1);
  });

  it("another title or another body is another notice", async () => {
    const id = await made();
    expect(await made({ ...IN, title: "Backup failed again" })).not.toBe(id);
    expect(await made({ ...IN, body: "The disk is full." })).not.toBe(id);
    expect(await store.list()).toHaveLength(3);
  });

  it("after Done or Withdraw it is a new ticket, also in the same minute: a problem that comes back is not silent", async () => {
    const first = await made();
    await set(first, { status: "answered", answer: { value: "approve", by: "user", via: "tab", at: t }, closedAt: t });
    const second = await made();
    expect(second).not.toBe(first);
    await set(second, { status: "withdrawn", closedAt: t });
    const third = await made();
    expect([first, second]).not.toContain(third);
    expect((await store.list()).map((i) => i.status).sort()).toEqual(["answered", "open", "withdrawn"]);
  });

  it("a match counts for no limit", async () => {
    const id = await made();
    for (let i = 0; i < NOTICE_LIMITS.hour + 5; i++) expect(await made()).toBe(id);
    expect(await made(n(1))).not.toBe(id);
  });

  it("a text that holds a stored secret: the stored copy has the mask, and the same text again is the same ticket", async () => {
    const V = "fake-rpc-value-0001";
    const secrets = secretsDirOf(mkdtempSync(join(tmpdir(), "notice-secrets-")));
    await new SecretStore(secrets).add({ name: "HELIUS_RPC_URL", value: V, by: "device:Test phone" });
    configureMask(secrets);
    try {
      const ask = { title: "Feed down", body: `The address ${V} gives 500.` };
      const id = await made(ask);
      expect(await made(ask)).toBe(id);
      expect(await store.list()).toHaveLength(1);
      expect((await store.get(id))!.body).toBe("The address [secret HELIUS_RPC_URL] gives 500.");
    } finally {
      configureMask(null);
    }
  });

  it("a ticket of an agent with the same text is no match", async () => {
    const q: NewItem = { kind: "question", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app", area: "app", ...IN, blocking: true };
    const { id } = await store.add(q);
    expect(await made()).not.toBe(id);
  });
});

describe("the limits", () => {
  const HOUR_ERR = [429, "10 notices in one hour at most. Try again later."];
  const OPEN_ERR = [429, "20 notices are open. Close some first."];

  it("10 in one hour, counted from the stored tickets: a restart, an answer and a withdrawal change nothing", async () => {
    const ids: string[] = [];
    for (let i = 0; i < NOTICE_LIMITS.hour; i++) ids.push(await made(n(i)));
    expect(await refused(n(99))).toEqual(HOUR_ERR);
    await set(ids[0]!, { status: "answered", answer: { value: "approve", by: "user", via: "tab", at: t }, closedAt: t });
    await set(ids[1]!, { status: "withdrawn", closedAt: t });
    expect(await refused(n(99))).toEqual(HOUR_ERR);
    await start();
    expect(await refused(n(99))).toEqual(HOUR_ERR);
    // The one that is open still answers its id at the limit; the answered text is a new one, so refused.
    expect(await made(n(5))).toBe(ids[5]);
    expect(await refused(n(0))).toEqual(HOUR_ERR);
    t += HOUR - 1;
    expect(await refused(n(99))).toEqual(HOUR_ERR);
    t += 1;
    await made(n(99));
  });

  it("20 open or snoozed, whatever their age; a closed one makes room", async () => {
    const ids: string[] = [];
    for (let i = 0; i < NOTICE_LIMITS.open; i++) {
      if (i === NOTICE_LIMITS.hour) t += HOUR;
      ids.push(await made(n(i)));
    }
    t += 5 * HOUR;
    await set(ids[3]!, { status: "snoozed", snoozedUntil: t + HOUR });
    expect(await refused(n(99))).toEqual(OPEN_ERR);
    await start();
    expect(await refused(n(99))).toEqual(OPEN_ERR);
    await set(ids[3]!, { status: "withdrawn", closedAt: t });
    await made(n(99));
  });

  it("a ticket of an agent or of the console counts for no limit", async () => {
    for (let i = 0; i < NOTICE_LIMITS.open + 2; i++) {
      await store.add({ kind: "question", agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app", area: "app", title: `q${i}`, body: "b", blocking: true });
    }
    await store.add({ kind: "choice", agentId: "console", createdBy: { agentId: "console", kind: "console" }, repo: "rules", area: "rules", title: "r", body: "b", blocking: false,
      choice: { options: [{ key: "Y", label: "Yes" }, { key: "N", label: "No" }] }, rule: { id: "r_aaaaa" } });
    await made();
  });

  it("two at the same time: one ticket for one text, and never an 11th in the hour", async () => {
    const same = await Promise.all([post(), post(), post()]);
    expect(new Set(same.map((r) => (r.json() as { id: string }).id)).size).toBe(1);
    expect(await store.list()).toHaveLength(1);
    const all = await Promise.all(Array.from({ length: 14 }, (_, i) => post(n(i))));
    expect(all.filter((r) => r.statusCode === 200)).toHaveLength(NOTICE_LIMITS.hour - 1);
    expect(all.filter((r) => r.statusCode === 429)).toHaveLength(5);
    expect(await store.list()).toHaveLength(NOTICE_LIMITS.hour);
  });
});

it("the token is in no answer, no log line and no file but its own, also when the store fails", async () => {
  const seen: string[] = [];
  seen.push((await post()).body, (await post([])).body, (await post(IN, { [USER_HEADER]: own, [CONSOLE_HEADER]: own })).body);
  chmodSync(store.dir, 0o500);
  try {
    const r = await post(n(1));
    expect([r.statusCode, r.json()]).toEqual([500, { error: "internal error" }]);
    seen.push(r.body);
  } finally {
    chmodSync(store.dir, 0o700);
  }
  expect(logs.some((l) => l.includes(ROUTE))).toBe(true);
  expect([...seen, ...logs].join("\n")).not.toContain(own);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  expect(files.filter((f) => readFileSync(f, "utf8").includes(own))).toEqual([chiefPaths(root).consoleToken]);
});
