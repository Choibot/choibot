// server/slack/slack.fixture.ts — a made-up Slack Web API for the Slack add-on's tests: a small
// HTTP server on 127.0.0.1 at a free port. It answers the four methods of api.ts and records every
// request. No test reaches slack.com: guardedFetch refuses every other address.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Fetch } from "./api.js";

// Made-up values only (no real token anywhere).
export const TOKEN = "xoxp-test-1";
export const REFRESH = "xoxe-test-1";
export const TOKEN_2 = "xoxp-test-2";
export const REFRESH_2 = "xoxe-test-2";
export const CODE = "code-test-1";
export const TEAM = { id: "T0001", name: "Acme Works" };
export const USER = "U0001";

export type SlackRequest = {
  method: string;
  path: string;
  // The full address of the request (a token must never be in it).
  url: string;
  auth: string | null;
  type: string | null;
  raw: string;
  form: Record<string, string>;
};
export type SlackAnswer = { status?: number; headers?: Record<string, string>; body: unknown };
export type Answerer = (r: SlackRequest) => SlackAnswer;
export type FakeTodo = { id: string; title: string; status: string; date_created: number; date_due?: number; permalink?: string };

export type FakeSlack = {
  base: string;
  requests: SlackRequest[];
  todos: FakeTodo[];
  calls(apiMethod: string): SlackRequest[];
  // Replace the answer of one API method (e.g. "oauth.v2.access").
  answer(apiMethod: string, fn: Answerer): void;
  // Every request as one text (for "this value is in no request" checks).
  text(): string;
  fetch: Fetch;
  close(): Promise<void>;
};

export const exchangeAnswer = (o: { scope?: string; refresh?: boolean } = {}): SlackAnswer => ({
  body: {
    ok: true, app_id: "A0001", team: TEAM,
    authed_user: {
      id: USER, scope: o.scope ?? "todos:read,todos:write", token_type: "user", access_token: TOKEN,
      ...(o.refresh === false ? {} : { refresh_token: REFRESH, expires_in: 43200 }),
    },
  },
});

const defaults = (fake: { todos: FakeTodo[] }): Record<string, Answerer> => ({
  "oauth.v2.access": (r) => (r.form.grant_type === "refresh_token"
    ? { body: { ok: true, team: TEAM, user_id: USER, scope: "todos:read,todos:write", access_token: TOKEN_2, refresh_token: REFRESH_2, expires_in: 43200 } }
    : exchangeAnswer()),
  "auth.revoke": () => ({ body: { ok: true, revoked: true } }),
  "todos.list": () => ({
    body: { ok: true, todos: [...fake.todos].sort((a, b) => b.date_created - a.date_created), response_metadata: { next_cursor: "" } },
  }),
  "todos.update": (r) => {
    const t = fake.todos.find((x) => x.id === r.form.todo_id);
    if (!t) return { body: { ok: false, error: "invalid_todo_id" } };
    t.status = r.form.status ?? t.status;
    return { body: { ok: true } };
  },
});

export async function startFakeSlack(): Promise<FakeSlack> {
  const requests: SlackRequest[] = [];
  const state = { todos: [] as FakeTodo[] };
  const answers: Record<string, Answerer> = defaults(state);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const r: SlackRequest = {
        method: req.method ?? "", path: u.pathname, url: req.url ?? "",
        auth: typeof req.headers.authorization === "string" ? req.headers.authorization : null,
        type: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : null,
        raw, form: Object.fromEntries(new URLSearchParams(raw)),
      };
      requests.push(r);
      const m = /^\/api\/([a-zA-Z0-9.]+)$/.exec(u.pathname);
      const fn = m && req.method === "POST" ? answers[m[1]] : undefined;
      const a: SlackAnswer = fn ? fn(r) : { status: 404, body: { ok: false, error: "unknown_method" } };
      res.writeHead(a.status ?? 200, { "content-type": "application/json", ...(a.headers ?? {}) });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  return {
    base,
    requests,
    get todos() { return state.todos; },
    set todos(v: FakeTodo[]) { state.todos = v; },
    calls: (apiMethod) => requests.filter((r) => r.path === `/api/${apiMethod}`),
    answer: (apiMethod, fn) => { answers[apiMethod] = fn; },
    text: () => requests.map((r) => `${r.url}\n${r.auth ?? ""}\n${r.raw}`).join("\n"),
    // Only the made-up server: any other address (slack.com) is refused before a byte goes out.
    fetch: ((url: string, init: Parameters<Fetch>[1]) => (url.startsWith(`${base}/`)
      ? realFetch(url, init)
      : Promise.reject(new Error("test tried to reach a server that is not the made-up Slack")))) as unknown as Fetch,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
