// server/slack/api.ts — the few Slack Web API calls of the add-on. Each call is a form POST; the
// token goes in the Authorization header only, never in an address. No call sends a client secret:
// the app is a public client with PKCE (oauth.v2.access takes client_id + code_verifier).
//
// A failed call throws SlackError with Slack's error name only ([a-z_]), so no error text that
// leaves this module can hold a token or a code.
import type { SlackConfig } from "./app.js";

export class SlackError extends Error {
  // `error`: Slack's error name, or "network" / "bad_answer". `retryAfter`: seconds (HTTP 429).
  constructor(readonly error: string, readonly retryAfter?: number) {
    super(`slack: ${error}`);
    this.name = "SlackError";
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  status: number; headers: { get(name: string): string | null }; json(): Promise<unknown>;
}>;

export type SlackTodoItem = { id: string; title: string; status: string; date_created: number; date_due?: number; permalink?: string };
export type OAuthAnswer = {
  team: { id: string; name: string };
  userId: string; scope: string;
  access: string; refresh?: string; expiresIn?: number;
};

const CALL_MS = 20_000;
const NAME_RE = /^[a-z_]{1,64}$/;

export class SlackApi {
  constructor(private readonly cfg: SlackConfig, private readonly fetchFn: Fetch = fetch as unknown as Fetch) {}

  private async call(method: string, params: Record<string, string>, token?: string): Promise<Record<string, unknown>> {
    let res: Awaited<ReturnType<Fetch>>;
    try {
      res = await this.fetchFn(`${this.cfg.base}/api/${method}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(CALL_MS),
      });
    } catch {
      throw new SlackError("network");
    }
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new SlackError("ratelimited", Number.isFinite(after) && after > 0 ? Math.min(after, 3600) : 60);
    }
    const body = await res.json().catch(() => null);
    if (!body || typeof body !== "object") throw new SlackError("bad_answer");
    const b = body as Record<string, unknown>;
    if (b.ok !== true) {
      const name = typeof b.error === "string" && NAME_RE.test(b.error) ? b.error : "bad_answer";
      throw new SlackError(name);
    }
    return b;
  }

  // The code of the return, for the person's own tokens (user_scope: authed_user).
  async exchange(o: { clientId: string; code: string; verifier: string; redirectUri: string }): Promise<OAuthAnswer> {
    const b = await this.call("oauth.v2.access", { client_id: o.clientId, code: o.code, code_verifier: o.verifier, redirect_uri: o.redirectUri });
    return oauthAnswer(b);
  }

  // A new access token with the refresh token (only with token rotation on). Each answer has a
  // new refresh token: the caller keeps it, the old one does not work again.
  async refresh(refreshToken: string, clientId: string = this.cfg.clientId): Promise<OAuthAnswer> {
    const b = await this.call("oauth.v2.access", { client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken });
    return oauthAnswer(b);
  }

  // One page of the person's pending to-dos, the newest first. A time (seconds) out of range is not
  // one that Slack gives: a to-do with such a date_created is dropped, such a date_due is left out
  // (the words of a due date, lines.ts and the Queue, take only a real date).
  async listTodos(token: string, cursor?: string): Promise<{ todos: SlackTodoItem[]; next?: string }> {
    const b = await this.call("todos.list", {
      status: "pending", sort_by: "date_created", sort_direction: "desc", limit: "50", ...(cursor ? { cursor } : {}),
    }, token);
    const list = Array.isArray(b.todos) ? b.todos : [];
    const todos = list.flatMap((t): SlackTodoItem[] => {
      if (!t || typeof t !== "object") return [];
      const o = t as Record<string, unknown>;
      if (typeof o.id !== "string" || o.id === "" || !isTime(o.date_created)) return [];
      return [{
        id: o.id, title: typeof o.title === "string" ? o.title : "", status: typeof o.status === "string" ? o.status : "",
        date_created: o.date_created,
        ...(isTime(o.date_due) ? { date_due: o.date_due } : {}),
        ...(typeof o.permalink === "string" ? { permalink: o.permalink } : {}),
      }];
    });
    const meta = b.response_metadata as { next_cursor?: unknown } | undefined;
    const next = typeof meta?.next_cursor === "string" && meta.next_cursor !== "" ? meta.next_cursor : undefined;
    return { todos, ...(next ? { next } : {}) };
  }

  async completeTodo(token: string, id: string): Promise<void> {
    await this.call("todos.update", { todo_id: id, status: "completed" }, token);
  }

  // The end of the link (Disconnect): best try, the console forgets the tokens anyway.
  async revoke(token: string): Promise<void> {
    await this.call("auth.revoke", {}, token);
  }
}

// A time of Slack in seconds: a whole number after 1970 and before the year 10000.
const TIME_MAX = 253_402_300_799;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0 && v <= TIME_MAX;

// The person's tokens are in authed_user. A refresh answer may give them at the top level (not
// verified with a real Slack app: rotation is off for now), so both forms are read.
function oauthAnswer(b: Record<string, unknown>): OAuthAnswer {
  const nested = b.authed_user as Record<string, unknown> | undefined;
  const u = nested && typeof nested.access_token === "string" ? nested : { ...b, id: nested?.id ?? b.user_id };
  const team = b.team as Record<string, unknown> | undefined;
  if (!u || typeof u.access_token !== "string" || typeof u.id !== "string") throw new SlackError("bad_answer");
  return {
    team: { id: typeof team?.id === "string" ? team.id : "", name: typeof team?.name === "string" ? team.name : "" },
    userId: u.id,
    scope: typeof u.scope === "string" ? u.scope : "",
    access: u.access_token,
    ...(typeof u.refresh_token === "string" ? { refresh: u.refresh_token } : {}),
    ...(typeof u.expires_in === "number" ? { expiresIn: u.expires_in } : {}),
  };
}
