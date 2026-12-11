// server/slack/link.test.ts — "Connect Slack" (OAuth v2, PKCE S256, no client secret) against the
// made-up Slack server: the start, the return, its one use, the copy step, the own app, the lines.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SlackApi, SlackError } from "./api.js";
import { SLACK_CLIENT_ID, slackConfig, type SlackConfig } from "./app.js";
import { LINES, linkErrorLine } from "./lines.js";
import { SlackLinker, START_LIFE_MS } from "./link.js";
import { SLACK_RETURN_PAGE, splitCopied } from "./manifest.js";
import { CODE, exchangeAnswer, REFRESH, startFakeSlack, TEAM, TOKEN, USER, type FakeSlack } from "./slack.fixture.js";
import { SlackStore } from "./store.js";

const T0 = Date.UTC(2026, 11, 9, 10, 0, 0);
const OWN = "3333.4444";
const LABEL = "s0123456789abcdef0123";
const DOOR = {
  CONSOLE_PROXY_FROM: "10.0.0.2", CONSOLE_PROXY_NETWORK: "10.0.0.0/16", CONSOLE_PROXY_PORT: "3443",
  CONSOLE_PROXY_TOKEN_SHA256: createHash("sha256").update("t".repeat(43), "utf8").digest("hex"), CONSOLE_PROXY_TLS_DIR: "/srv/x/proxy-tls",
  CHIEF_CONSOLE_URL: `https://${LABEL}.choibot.com`,
};

let root: string;
let fake: FakeSlack;
let store: SlackStore;
let clock: number;
let cfg: SlackConfig;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "slack-link-"));
  fake = await startFakeSlack();
  store = new SlackStore(join(root, "chief", "slack.json"));
  clock = T0;
  cfg = slackConfig({ CHOIBOT_SLACK_API: fake.base });
});
afterEach(async () => {
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

const linker = (o: { cfg?: SlackConfig; env?: Record<string, string | undefined>; api?: SlackApi } = {}) =>
  new SlackLinker({ cfg: o.cfg ?? cfg, env: o.env ?? {}, api: o.api ?? new SlackApi(o.cfg ?? cfg, fake.fetch), store, now: () => clock });
const params = (url: string) => Object.fromEntries(new URL(url).searchParams);
const b64sha = (v: string) => createHash("sha256").update(v).digest("base64url");
// No line that leaves the linker holds a token or a code.
const clean = (line: string) => {
  for (const s of [TOKEN, REFRESH, CODE, "xox"]) expect(line).not.toContain(s);
};
async function started(l: SlackLinker, o: { host?: string; copy?: boolean; origin?: string } = {}) {
  const r = await l.start({ host: o.host ?? "localhost:3100", copy: o.copy ?? false, ...(o.origin !== undefined ? { origin: o.origin } : {}) });
  if (!r.ok) throw new Error(`start failed: ${r.error}`);
  return { ...r, q: params(r.url) };
}

describe("start", () => {
  it("gives the authorize address of ChoiBot's app and sends nothing to Slack", async () => {
    const l = linker();
    const r = await started(l);
    expect(r.kind).toBe("local");
    expect(r.url.startsWith(`${fake.base}/oauth/v2/authorize?`)).toBe(true);
    expect(r.q).toMatchObject({ client_id: SLACK_CLIENT_ID, user_scope: "todos:read,todos:write", redirect_uri: "http://localhost:3100/slack/return", code_challenge_method: "S256" });
    expect(r.q.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.q.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(r.q).not.toHaveProperty("client_secret");
    expect(r.q).not.toHaveProperty("scope");
    expect(l.waiting()).toEqual({ kind: "local", at: T0 });
    expect(fake.requests).toEqual([]);
  });
  it("a new press replaces the old start", async () => {
    const l = linker();
    const a = await started(l);
    const b = await started(l);
    expect(a.q.state).not.toBe(b.q.state);
    expect(await l.finish({ code: CODE, state: a.q.state })).toEqual({ ok: false, error: LINES.old });
  });
  it("hosted: the state starts with the console's label", async () => {
    const r = await started(linker({ env: DOOR }), { host: `${LABEL}.choibot.com` });
    expect(r.kind).toBe("hosted");
    expect(r.q.redirect_uri).toBe("https://choibot.com/slack/return");
    expect(r.q.state.startsWith(`${LABEL}.`)).toBe(true);
  });
  it("with no Client ID and no own app: the line of no app", async () => {
    const off = slackConfig({ CHOIBOT_SLACK_API: fake.base, CHOIBOT_SLACK_CLIENT_ID: "" });
    expect(await linker({ cfg: off }).start({ host: "localhost:3100", copy: false })).toEqual({ ok: false, error: LINES.noApp });
  });
});

describe("finish", () => {
  it("exchanges the code with the code_verifier and no client secret, and keeps the link", async () => {
    const l = linker();
    const r = await started(l);
    clock = T0 + 5_000;
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: true, workspace: TEAM.name });
    const [call, ...more] = fake.calls("oauth.v2.access");
    expect(more).toEqual([]);
    expect(call.method).toBe("POST");
    expect(call.url).toBe("/api/oauth.v2.access");
    expect(call.type).toBe("application/x-www-form-urlencoded");
    expect(call.auth).toBeNull();
    expect(Object.keys(call.form).sort()).toEqual(["client_id", "code", "code_verifier", "redirect_uri"]);
    expect(call.form).toMatchObject({ client_id: SLACK_CLIENT_ID, code: CODE, redirect_uri: "http://localhost:3100/slack/return" });
    expect(b64sha(call.form.code_verifier)).toBe(r.q.code_challenge);
    expect(call.raw).not.toContain("client_secret");
    expect(call.raw).not.toContain("secret");
    const d = await store.read();
    expect(d.link).toEqual({
      team: TEAM, userId: USER, access: TOKEN, refresh: REFRESH, expiresAt: T0 + 5_000 + 43200 * 1000, linkedAt: T0 + 5_000, clientId: SLACK_CLIENT_ID,
    });
    expect(d.on).toBe(true);
    expect(d.mark).toBe(Math.floor((T0 + 5_000) / 1000));
    expect(l.waiting()).toBeNull();
  });
  it("is one use: a second finish with the same state gets the line of an old link", async () => {
    const l = linker();
    const r = await started(l);
    expect((await l.finish({ code: CODE, state: r.q.state })).ok).toBe(true);
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.old });
    expect(fake.calls("oauth.v2.access")).toHaveLength(1);
  });
  it("a failed exchange ends the start too", async () => {
    fake.answer("oauth.v2.access", () => ({ body: { ok: false, error: "invalid_code" } }));
    const l = linker();
    const r = await started(l);
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.badCode });
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.old });
    expect(fake.calls("oauth.v2.access")).toHaveLength(1);
  });
  it("a wrong state or no state fails and sends nothing to Slack", async () => {
    const l = linker();
    const r = await started(l);
    for (const state of [`${r.q.state}x`, r.q.state.slice(1), "", "p.abc"]) {
      expect(await l.finish({ code: CODE, state }), state).toEqual({ ok: false, error: LINES.old });
    }
    expect(await l.finish({ code: CODE })).toEqual({ ok: false, error: LINES.old });
    expect(await l.finish({ error: "access_denied" })).toEqual({ ok: false, error: LINES.old });
    expect(fake.requests).toEqual([]);
    expect(await store.read()).not.toHaveProperty("link");
    // The start stays for the right return.
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: true, workspace: TEAM.name });
  });
  it("a start older than 10 minutes is old", async () => {
    const l = linker();
    const r = await started(l);
    clock = T0 + START_LIFE_MS + 1;
    expect(l.waiting()).toBeNull();
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.old });
    expect(fake.requests).toEqual([]);
  });
  it("cancel ends the start", async () => {
    const l = linker();
    const r = await started(l);
    l.cancel();
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.old });
  });
  it("the copy step: the state starts with p., and the copied text gives the code and the state", async () => {
    const l = linker();
    const r = await started(l, { copy: true });
    expect(r.kind).toBe("copy");
    expect(r.q.state.startsWith("p.")).toBe(true);
    expect(r.q.redirect_uri).toBe(SLACK_RETURN_PAGE);
    expect(await l.finish(splitCopied(` ${CODE}~${r.q.state} `))).toEqual({ ok: true, workspace: TEAM.name });
    expect(fake.calls("oauth.v2.access")[0].form).toMatchObject({ code: CODE, redirect_uri: SLACK_RETURN_PAGE });
  });
  it("the copy step: a code alone or a wrong state fails, sends nothing to Slack, and keeps the start", async () => {
    const l = linker();
    const r = await started(l, { copy: true });
    expect(await l.finish({ code: CODE })).toEqual({ ok: false, error: LINES.wholeCode });
    expect(await l.finish(splitCopied(CODE))).toEqual({ ok: false, error: LINES.wholeCode });
    expect(await l.finish(splitCopied(`${CODE}~`))).toEqual({ ok: false, error: LINES.wholeCode });
    expect(await l.finish({ code: CODE, state: "p.wrong" })).toEqual({ ok: false, error: LINES.old });
    expect(await l.finish(splitCopied(`${CODE}~p.${"A".repeat(43)}`))).toEqual({ ok: false, error: LINES.old });
    expect(fake.requests).toEqual([]);
    expect(l.waiting()).not.toBeNull();
    expect(await l.finish(splitCopied(`${CODE}~${r.q.state}`))).toEqual({ ok: true, workspace: TEAM.name });
  });
  it("a code that is not of Slack's form is refused before any call", async () => {
    for (const code of ["", "a b", "a/b", "x".repeat(257), "code\n1"]) {
      const l = linker();
      const r = await started(l);
      expect(await l.finish({ code, state: r.q.state }), JSON.stringify(code)).toEqual({ ok: false, error: LINES.badCode });
    }
    expect(fake.requests).toEqual([]);
  });
  it("Slack's access_denied, and an error text that is not a Slack error name, give the line of no access", async () => {
    for (const error of ["access_denied", TOKEN, "Bad <b>text</b>"]) {
      const l = linker();
      const r = await started(l);
      const f = await l.finish({ error, state: r.q.state });
      expect(f, error).toEqual({ ok: false, error: LINES.denied });
    }
    expect(fake.requests).toEqual([]);
  });
  it("a new workspace drops the to-dos of the old link", async () => {
    await store.update((d) => {
      d.link = { team: { id: "T9999", name: "Old" }, userId: "U9", access: "xoxp-test-old", linkedAt: 1 };
      d.todos = [{ ref: "sk_aaaaaa", id: "Td1", team: "T9999", title: "old", created: 1, takenAt: 1, state: "new", sends: 0 }];
      d.seen = [{ id: "Td1", at: 1 }];
    });
    const l = linker();
    const r = await started(l);
    expect((await l.finish({ code: CODE, state: r.q.state })).ok).toBe(true);
    const d = await store.read();
    expect(d.todos).toEqual([]);
    expect(d.seen).toEqual([]);
    expect(d.link?.team).toEqual(TEAM);
  });
});

describe("the lines of a failed link", () => {
  const failWith = async (answer: Parameters<FakeSlack["answer"]>[1], o: { own?: boolean } = {}) => {
    fake.answer("oauth.v2.access", answer);
    if (o.own) await store.update((d) => { d.app = { clientId: OWN, at: 1 }; });
    const l = linker();
    const r = await started(l, o.own ? { origin: "https://box.example.com" } : {});
    const f = await l.finish({ code: CODE, state: r.q.state });
    if (f.ok) throw new Error("finish did not fail");
    clean(f.error);
    expect(await store.read()).not.toHaveProperty("link");
    return f.error;
  };

  it("to-dos off in the workspace (feature_not_enabled)", async () => {
    expect(await failWith(() => ({ body: { ok: false, error: "feature_not_enabled" } }))).toBe(LINES.off);
  });
  it("a code that does not work", async () => {
    for (const e of ["invalid_code", "code_already_used", "code_expired", "invalid_code_verifier"]) {
      expect(await failWith(() => ({ body: { ok: false, error: e } })), e).toBe(LINES.badCode);
    }
  });
  it("ChoiBot's app with a wrong return address: the code line, not the own-app line", async () => {
    expect(await failWith(() => ({ body: { ok: false, error: "bad_redirect_uri" } }))).toBe(LINES.badCode);
    expect(await failWith(() => ({ body: { ok: false, error: "invalid_client_id" } }))).toBe("Slack said: invalid_client_id. Press Connect Slack again.");
  });
  it("the person's own app that Slack refuses (invalid_client_id, bad_redirect_uri, ...)", async () => {
    for (const e of ["invalid_client_id", "bad_redirect_uri", "oauth_authorization_url_mismatch", "pkce_not_allowed", "invalid_client"]) {
      expect(await failWith(() => ({ body: { ok: false, error: e } }), { own: true }), e).toBe(LINES.appRefused);
    }
  });
  it("too few scopes", async () => {
    expect(await failWith(() => exchangeAnswer({ scope: "todos:read" }))).toBe(LINES.scope);
  });
  it("slow down (HTTP 429 with Retry-After): Slack's error name in the line", async () => {
    expect(await failWith(() => ({ status: 429, headers: { "retry-after": "30" }, body: { ok: false, error: "ratelimited" } })))
      .toBe("Slack said: ratelimited. Press Connect Slack again.");
  });
  it("an error name that is not [a-z_] (a token) becomes bad_answer", async () => {
    expect(await failWith(() => ({ body: { ok: false, error: TOKEN } }))).toBe("Slack said: bad_answer. Press Connect Slack again.");
    expect(await failWith(() => ({ body: "not json" }))).toBe("Slack said: bad_answer. Press Connect Slack again.");
  });
  it("Slack does not answer", async () => {
    const api = new SlackApi(cfg, (async () => { throw new Error(`down ${TOKEN}`); }) as never);
    const l = linker({ api });
    const r = await started(l);
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: false, error: LINES.network });
  });
  it("linkErrorLine gives the general line for an error with no line of its own", () => {
    expect(linkErrorLine("team_not_allowed")).toBe("Slack said: team_not_allowed. Press Connect Slack again.");
    expect(linkErrorLine("access_denied", true)).toBe(LINES.denied);
    expect(linkErrorLine("network")).toBe(LINES.network);
  });
});

describe("api: Retry-After", () => {
  it("keeps Slack's wait in seconds, at most one hour, 60 when it is not given", async () => {
    const api = new SlackApi(cfg, fake.fetch);
    for (const [h, want] of [["30", 30], ["99999", 3600], [undefined, 60], ["soon", 60]] as const) {
      const headers: Record<string, string> = h === undefined ? {} : { "retry-after": h };
      fake.answer("todos.list", () => ({ status: 429, headers, body: {} }));
      const e = await api.listTodos(TOKEN).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(SlackError);
      expect(e).toMatchObject({ error: "ratelimited", retryAfter: want });
    }
  });
  it("puts the token in the Authorization header only, never in the address", async () => {
    const api = new SlackApi(cfg, fake.fetch);
    await api.listTodos(TOKEN);
    await api.completeTodo(TOKEN, "Td1").catch(() => {});
    await api.revoke(TOKEN);
    for (const r of fake.requests) {
      expect(r.auth).toBe(`Bearer ${TOKEN}`);
      expect(r.url).not.toContain("?");
      expect(r.raw).not.toContain(TOKEN);
    }
    expect(fake.requests.map((r) => r.path)).toEqual(["/api/todos.list", "/api/todos.update", "/api/auth.revoke"]);
  });
});

describe("the own Slack app", () => {
  beforeEach(async () => { await store.update((d) => { d.app = { clientId: OWN, at: 1 }; }); });

  it("start uses the saved Client ID and the return address of the browser's origin", async () => {
    const l = linker();
    const r = await started(l, { host: "box.example.com", origin: "https://box.example.com" });
    expect(r.kind).toBe("own");
    expect(r.q).toMatchObject({ client_id: OWN, redirect_uri: "https://box.example.com/slack/return", code_challenge_method: "S256" });
    expect(r.q.state.startsWith("p.")).toBe(false);
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: true, workspace: TEAM.name });
    expect(fake.calls("oauth.v2.access")[0].form).toMatchObject({ client_id: OWN, redirect_uri: "https://box.example.com/slack/return" });
    expect((await store.read()).link?.clientId).toBe(OWN);
    expect((await store.read()).app).toEqual({ clientId: OWN, at: 1 });
  });
  it("is used even when ChoiBot's app is off", async () => {
    const off = slackConfig({ CHOIBOT_SLACK_API: fake.base, CHOIBOT_SLACK_CLIENT_ID: "" });
    const r = await started(linker({ cfg: off }), { origin: "http://localhost:3100" });
    expect(r.q).toMatchObject({ client_id: OWN, redirect_uri: "http://localhost:3100/slack/return" });
  });
  it("an http origin that is not local: the copy step with the page of choibot.com", async () => {
    const l = linker();
    const r = await started(l, { origin: "http://10.0.0.5:3100" });
    expect(r.kind).toBe("copy");
    expect(r.q).toMatchObject({ client_id: OWN, redirect_uri: SLACK_RETURN_PAGE });
    expect(r.q.state.startsWith("p.")).toBe(true);
    expect(await l.finish({ code: CODE, state: r.q.state })).toEqual({ ok: true, workspace: TEAM.name });
  });
  it("an origin that is not an http page address: the own-app line", async () => {
    for (const origin of ["ftp://box.example.com", "https://box.example.com/console", "https://u:p@box.example.com", ""]) {
      expect(await linker().start({ host: "box.example.com", copy: false, origin }), origin).toEqual({ ok: false, error: LINES.appRefused });
    }
    expect(await linker().start({ host: "box.example.com", copy: false })).toEqual({ ok: false, error: LINES.appRefused });
  });
});
