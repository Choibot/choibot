// The GitHub issues of an agent's repo, through the console (gh/issues.ts): the exact gh words, the
// checks of each value, the repo rule, the issue-or-PR check, the cap of the show, the limits, the
// one-write chain, the mask of secrets and the error lines. Real git repos in a temp folder for the
// origin rule; gh is a made-up function that records each call and gives a canned answer.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_NO_REPO, COMMENT_HEAD_BYTES, CONSOLE_FAILED, CONSOLE_WRITES_OVER, CONSOLE_WRITES_PER_HOUR, LEAD_NO_HELPER, SHARES_REPO_SETTINGS, SHOW_MAX_COMMENTS, NEW_NO_ADDRESS, ANSWER_UNREADABLE, APP_RIGHT_LINE, COMMENT_BODY_ERR, GH_OTHER, ISSUES_OFF, ISSUE_LOCKED, IS_PULL_REQUEST,
  LABEL_ERR, LEAD_NAME_REPO, LEAD_NO_REPO, LEAD_REPO_OUTSIDE, LIMIT_ERR, LOGIN_REFUSED, NEW_BODY_ERR, NEW_ISSUES_OVER,
  NOT_AUTHED_LINE, NO_REPO_ON_GITHUB, NO_SUCH_ISSUE, NUMBER_ERR, RATE_LIMITED_LINE, READS_OVER, READS_PER_HOUR, REPO_NOT_GITHUB,
  REPO_NO_REMOTE, REQUEST_ERR, SEARCH_ERR, SHOW_MAX_BYTES, STATE_ERR, TITLE_ERR, UNKNOWN_AGENT, WORKER_REPO_GIVEN, WRITES_OVER,
  WRITES_PER_HOUR, WRITE_NO_ADDRESS, NEW_ISSUES_PER_HOUR, cleanText, registerGhIssuesApi, resetIssueLimits,
} from "./issues.js";
import { GhError } from "./exec.js";
import type { GhInputRunner } from "./clonepr.js";
import { setCloneExec } from "../agents/agentclone.js";
import type { AgentExec } from "../agents/terminal.js";
import { SessionStore, type AgentRecord } from "../agents/store.js";
import type { Areas } from "../chief/leads/areas.js";
import { configureMask } from "../secrets/mask.js";
import { SecretStore } from "../secrets/store.js";

const LIST_JSON_FIELDS = "--json=number,title,state,labels,author,createdAt,updatedAt,url";
const SHOW_JSON_FIELDS = "--json=number,title,state,body,author,labels,createdAt,url,comments";
const W = "acme/widgets";
const issueUrl = (n: number, slug = W) => `https://github.com/${slug}/issues/${n}`;

let root = "";
let ws = "";
let store: SessionStore;
const AREAS: Areas = {
  one: { repos: ["widgets"] }, two: { repos: ["widgets", "tools"] }, none: { repos: [] }, loc: { repos: ["local"] },
  odd: { repos: ["../widgets"] },
};
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null,
  hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "gh-issues-")));
  ws = join(root, "ws");
  const g = (...a: string[]) => execFileSync("git", a, { encoding: "utf8" });
  for (const [name, url] of [["widgets", "https://github.com/acme/widgets.git"], ["tools", "git@github.com:acme/tools.git"], ["gitlab", "https://gitlab.com/acme/x.git"], ["local", ""]]) {
    const p = join(ws, name);
    g("init", "-q", p);
    if (url) g("-C", p, "config", "remote.origin.url", url);
  }
  store = new SessionStore(join(root, "store"));
  for (const r of [
    rec("w1", { repo: join(ws, "widgets") }), rec("w2", { repo: join(ws, "widgets") }), rec("wl", { repo: join(ws, "local") }),
    rec("wg", { repo: join(ws, "gitlab") }), rec("wn"), rec("wt", { repo: join(ws, "tools") }), rec("wc", { repo: join(ws, "widgets"), clone: true }),
    rec("lead1", { kind: "lead", area: "one" }), rec("lead2", { kind: "lead", area: "two" }), rec("lead3", { kind: "lead", area: "none" }),
    rec("lead4", { kind: "lead" }), rec("lead5", { kind: "lead", area: "loc" }), rec("lead6", { kind: "lead", area: "odd" }),
  ]) await store.save(r);
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

type Call = { args: string[]; cwd?: string; input?: string; keys: string[] };
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  resetIssueLimits();
  configureMask(null);
});

const LIST = [
  { number: 1, title: "First", state: "OPEN", labels: [{ name: "bug", color: "red" }], author: { login: "user-a" }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", url: issueUrl(1) },
  { number: 2, title: "A pull request", state: "OPEN", labels: [], author: { login: "user-b" }, createdAt: "c", updatedAt: "u", url: `https://github.com/${W}/pull/2` },
  { number: 3, title: "Of another repo", state: "OPEN", labels: [], author: { login: "user-b" }, createdAt: "c", updatedAt: "u", url: issueUrl(3, "other/x") },
  { number: 4, title: "Old", state: "CLOSED", labels: [], author: null, createdAt: "c", updatedAt: "u", url: "https://github.com/ACME/Widgets/issues/4" },
  { number: 5, title: "Wrong number", state: "OPEN", labels: [], author: { login: "x" }, createdAt: "c", updatedAt: "u", url: issueUrl(6) },
];
const view = (n: number, o: Record<string, unknown> = {}) => ({
  number: n, title: "The title", state: "OPEN", body: "The body", author: { login: "user-a" }, labels: [{ name: "bug" }],
  createdAt: "2026-01-01T00:00:00Z", url: issueUrl(n), comments: [{ author: { login: "user-b" }, createdAt: "2026-01-03T00:00:00Z", body: "A comment" }], ...o,
});
// gh's answer for each verb, unless a test gives its own.
function defaultAnswer(args: string[]): string {
  const slug = args.find((a) => a.startsWith("--repo="))!.slice(7);
  if (args[1] === "list") return JSON.stringify(LIST);
  if (args[1] === "view") return JSON.stringify(args.includes("--json=number,url") ? { number: Number(args[2]), url: issueUrl(Number(args[2]), slug) } : view(Number(args[2]), { url: issueUrl(Number(args[2]), slug) }));
  if (args[1] === "comment") return `${issueUrl(Number(args[2]), slug)}#issuecomment-99\n`;
  if (args[1] === "create") return `Creating issue in ${slug}\n\n${issueUrl(12, slug)}\n`;
  throw new Error(`no answer for ${args.join(" ")}`);
}

function make(o: { answer?: (args: string[], input?: string) => string | Promise<string>; githubApp?: { appUrl: string | null } | null; areas?: boolean } = {}) {
  const calls: Call[] = [];
  const clock = { t: 1_000_000_000_000 };
  const answer = { fn: o.answer ?? defaultAnswer };
  const gh: GhInputRunner = async (args, op) => {
    calls.push({ args, cwd: op?.cwd, input: op?.input, keys: Object.keys(op ?? {}).sort() });
    return answer.fn(args, op?.input);
  };
  const ghCwd = join(root, "gh-work");
  app = Fastify();
  registerGhIssuesApi(app, {
    store, gh, ghCwd, workspaceDir: ws, githubApp: o.githubApp,
    ...(o.areas === false ? {} : { areas: { read: async () => AREAS } }),
    now: () => clock.t,
  });
  const get = async (path: string, q: Record<string, string | string[]> = {}) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
    const qs = sp.toString();
    const r = await app!.inject({ method: "GET", url: `${path}${qs ? `?${qs}` : ""}` });
    return [r.statusCode, r.json()] as const;
  };
  const post = async (path: string, payload?: unknown) => {
    const r = await app!.inject({
      method: "POST", url: path,
      ...(payload === undefined ? {} : { payload: JSON.stringify(payload), headers: { "content-type": "application/json" } }),
    });
    return [r.statusCode, r.json()] as const;
  };
  return { calls, clock, answer, get, post, ghCwd };
}

describe("list: the exact gh words, and only the issues of the repo", () => {
  it("defaults: open, 30; gh in the console's folder (made 0700), no stdin; a pull request, another repo and a wrong number are dropped", async () => {
    const { calls, get, ghCwd } = make();
    const [code, out] = await get("/api/agents/w1/issues");
    expect(code).toBe(200);
    expect(calls).toEqual([{ args: ["issue", "list", `--repo=${W}`, "--state=open", "--limit=30", LIST_JSON_FIELDS], cwd: ghCwd, input: undefined, keys: ["cwd"] }]);
    expect(statSync(ghCwd).mode & 0o777).toBe(0o700);
    expect(out).toEqual({
      repo: W, state: "open", issues: [
        { number: 1, title: "First", state: "open", labels: ["bug"], author: "user-a", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-02T00:00:00Z", url: issueUrl(1) },
        // Owner and name in another case: the same repo. A null author: "ghost".
        { number: 4, title: "Old", state: "closed", labels: [], author: "ghost", createdAt: "c", updatedAt: "u", url: "https://github.com/ACME/Widgets/issues/4" },
      ],
    });
  });

  it("state, label, search and limit: each one --flag=value word; a label with a space or a colon stays one word, and gives no --search", async () => {
    const { calls, get } = make();
    expect((await get("/api/agents/w1/issues", { state: "all", label: "good first issue", search: "crash", limit: "100" }))[0]).toBe(200);
    expect((await get("/api/agents/w1/issues", { state: "closed", label: "type: bug" }))[0]).toBe(200);
    expect((await get("/api/agents/w1/issues", { search: "ünïcode_1.2-x", limit: "1" }))[0]).toBe(200);
    expect(calls.map((c) => c.args)).toEqual([
      ["issue", "list", `--repo=${W}`, "--state=all", "--label=good first issue", "--search=crash", "--limit=100", LIST_JSON_FIELDS],
      ["issue", "list", `--repo=${W}`, "--state=closed", "--label=type: bug", "--limit=30", LIST_JSON_FIELDS],
      ["issue", "list", `--repo=${W}`, "--state=open", "--search=ünïcode_1.2-x", "--limit=1", LIST_JSON_FIELDS],
    ]);
  });

  it("each value that is not right is refused before any gh call (a search word can never reach another repo)", async () => {
    const { calls, get } = make();
    const bad: Array<[Record<string, string | string[]>, string]> = [
      [{ state: "x" }, STATE_ERR], [{ state: "" }, STATE_ERR], [{ state: "OPEN" }, STATE_ERR], [{ state: ["open", "closed"] }, STATE_ERR],
      [{ label: "" }, LABEL_ERR], [{ label: "x".repeat(51) }, LABEL_ERR], [{ label: 'a"b' }, LABEL_ERR], [{ label: "a\\b" }, LABEL_ERR],
      [{ label: " a" }, LABEL_ERR], [{ label: "a " }, LABEL_ERR], [{ label: "-x" }, LABEL_ERR], [{ label: "--repo=other/x" }, LABEL_ERR],
      [{ label: "a\u0001b" }, LABEL_ERR], [{ label: "a\nb" }, LABEL_ERR], [{ label: ["a", "b"] }, LABEL_ERR], [{ label: "a,b" }, LABEL_ERR],
      // White space that is not a plain space (\s and \p{Z}), and a format character.
      [{ label: "a\u00a0b" }, LABEL_ERR], [{ label: "a\u3000b" }, LABEL_ERR], [{ label: "a\u2028b" }, LABEL_ERR], [{ label: "a\u2003b" }, LABEL_ERR],
      [{ label: "a\u202fb" }, LABEL_ERR], [{ label: "a\u1680b" }, LABEL_ERR], [{ label: "a\ufeffb" }, LABEL_ERR], [{ label: "a\u200bb" }, LABEL_ERR],
      [{ label: "a\u202eb" }, LABEL_ERR], [{ label: "a\u{e0041}b" }, LABEL_ERR],
      [{ search: "repo:other/x" }, SEARCH_ERR], [{ search: "a b" }, SEARCH_ERR], [{ search: '"x"' }, SEARCH_ERR], [{ search: "OR" }, SEARCH_ERR],
      [{ search: "and" }, SEARCH_ERR], [{ search: "Not" }, SEARCH_ERR], [{ search: "-x" }, SEARCH_ERR], [{ search: "" }, SEARCH_ERR],
      [{ search: "x".repeat(51) }, SEARCH_ERR], [{ search: "is:pr" }, SEARCH_ERR], [{ search: ["a", "b"] }, SEARCH_ERR],
      [{ limit: "0" }, LIMIT_ERR], [{ limit: "101" }, LIMIT_ERR], [{ limit: "abc" }, LIMIT_ERR], [{ limit: "1.5" }, LIMIT_ERR],
      [{ limit: "007" }, LIMIT_ERR], [{ limit: "" }, LIMIT_ERR], [{ limit: ["1", "2"] }, LIMIT_ERR],
    ];
    for (const [q, error] of bad) expect([q, ...(await get("/api/agents/w1/issues", q))]).toEqual([q, 400, { error }]);
    expect(calls).toEqual([]);
    // The longest label and search word pass.
    expect((await get("/api/agents/w1/issues", { label: "x".repeat(50), search: "y".repeat(50) }))[0]).toBe(200);
  });

  it("an answer that is not JSON, or not a list: 502", async () => {
    const { answer, get } = make();
    answer.fn = () => "not json";
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: ANSWER_UNREADABLE }]);
    answer.fn = () => "{}";
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: ANSWER_UNREADABLE }]);
  });
});

describe("show: one issue, never a pull request", () => {
  it("the exact gh words; the answer; the number is checked", async () => {
    const { calls, get, ghCwd } = make();
    const [code, out] = await get("/api/agents/w1/issues/7");
    expect(code).toBe(200);
    expect(calls).toEqual([{ args: ["issue", "view", "7", `--repo=${W}`, SHOW_JSON_FIELDS], cwd: ghCwd, input: undefined, keys: ["cwd"] }]);
    expect(out).toEqual({
      repo: W, number: 7, title: "The title", state: "open", author: "user-a", createdAt: "2026-01-01T00:00:00Z", url: issueUrl(7),
      labels: ["bug"], body: "The body", comments: [{ author: "user-b", createdAt: "2026-01-03T00:00:00Z", body: "A comment" }],
      shownComments: 1, totalComments: 1, bodyCut: false,
    });
    for (const n of ["0", "abc", "1234567890", "-1", "1e3", "01", "%20"]) {
      expect([n, ...(await get(`/api/agents/w1/issues/${n}`))]).toEqual([n, 400, { error: NUMBER_ERR }]);
    }
    expect(calls).toHaveLength(1);
    expect((await get("/api/agents/w1/issues/999999999"))[0]).toBe(200);
  });

  it("a pull request: 409; an issue that moved to another repo: 404; a bad answer: 502", async () => {
    const { answer, get } = make();
    answer.fn = (a) => JSON.stringify(view(Number(a[2]), { url: `https://github.com/${W}/pull/${a[2]}` }));
    expect(await get("/api/agents/w1/issues/8")).toEqual([409, { error: IS_PULL_REQUEST(8) }]);
    answer.fn = (a) => JSON.stringify(view(Number(a[2]), { url: issueUrl(3, "other/x") }));
    expect(await get("/api/agents/w1/issues/8")).toEqual([404, { error: NO_SUCH_ISSUE(W, 8) }]);
    answer.fn = () => JSON.stringify(view(9));
    expect(await get("/api/agents/w1/issues/8")).toEqual([404, { error: NO_SUCH_ISSUE(W, 8) }]);
    answer.fn = () => "[1,2";
    expect(await get("/api/agents/w1/issues/8")).toEqual([502, { error: ANSWER_UNREADABLE }]);
    answer.fn = () => "[]";
    expect(await get("/api/agents/w1/issues/8")).toEqual([502, { error: ANSWER_UNREADABLE }]);
  });

  it(`the cap of ${SHOW_MAX_BYTES} bytes: a long body alone is cut on a UTF-8 boundary with no comment; else whole comments while they fit`, async () => {
    const { answer, get } = make();
    // 65535 bytes of "a", then "é" (2 bytes): the cut is before the "é".
    answer.fn = () => JSON.stringify(view(7, { body: `${"a".repeat(65_535)}é`, comments: [{ author: { login: "b" }, createdAt: "c", body: "x" }, { author: { login: "b" }, createdAt: "c", body: "y" }] }));
    let [, out] = await get("/api/agents/w1/issues/7");
    expect([out.body, out.bodyCut, out.comments, out.shownComments, out.totalComments]).toEqual(["a".repeat(65_535), true, [], 0, 2]);
    // A body of 60000 bytes: one comment of 3000 fits, the next of 3000 does not, so the short third is not shown either.
    const c = (body: string) => ({ author: { login: "b" }, createdAt: "c", body });
    answer.fn = () => JSON.stringify(view(7, { body: "b".repeat(60_000), comments: [c("1".repeat(3000)), c("2".repeat(3000)), c("3")] }));
    [, out] = await get("/api/agents/w1/issues/7");
    expect([out.body.length, out.bodyCut, out.comments.map((x: { body: string }) => x.body[0]), out.shownComments, out.totalComments]).toEqual([60_000, false, ["1"], 1, 3]);
    // A body of exactly the cap: not cut, and no room for a comment.
    answer.fn = () => JSON.stringify(view(7, { body: "€".repeat(21_845) + "a", comments: [c("x")] }));
    [, out] = await get("/api/agents/w1/issues/7");
    expect([Buffer.byteLength(out.body), out.bodyCut, out.shownComments, out.totalComments]).toEqual([SHOW_MAX_BYTES, false, 0, 1]);
    // Each comment counts with the bytes of its head line: 100 bytes left take a comment of 40, not of 41.
    for (const [size, shown] of [[100 - COMMENT_HEAD_BYTES, 1], [101 - COMMENT_HEAD_BYTES, 0]] as const) {
      answer.fn = () => JSON.stringify(view(7, { body: "b".repeat(SHOW_MAX_BYTES - 100), comments: [c("x".repeat(size))] }));
      [, out] = await get("/api/agents/w1/issues/7");
      expect([size, out.shownComments, out.totalComments]).toEqual([size, shown, 1]);
    }
  });

  it(`at most ${SHOW_MAX_COMMENTS} comments in one answer`, async () => {
    const { answer, get } = make();
    const c = (body: string) => ({ author: { login: "b" }, createdAt: "c", body });
    answer.fn = () => JSON.stringify(view(7, { body: "b", comments: Array.from({ length: 250 }, (_, i) => c(String(i))) }));
    const [, out] = await get("/api/agents/w1/issues/7");
    expect([out.comments.length, out.shownComments, out.totalComments, out.comments.at(-1).body]).toEqual([SHOW_MAX_COMMENTS, SHOW_MAX_COMMENTS, 250, "199"]);
  });

  it("the text from GitHub: C0 controls but \\n and \\t, DEL, C1, the bidi controls, the zero-width characters and the tag block are removed", async () => {
    const dirty = "a\r\nb\tc\u0000d\u001b[31me\u007ff\u0085g\u009bh‮i⁦j⁩k‪l\u200em\u200fn\u061co";
    expect(cleanText(dirty)).toBe("a\nb\tcd[31mefghijklmno");
    expect(cleanText("p\u200bq\u200cr\u200ds\u2060t\ufeffu\u{e0000}v\u{e0041}\u{e0062}w\u{e007f}x")).toBe("pqrstuvwx");
    const { answer, get } = make();
    answer.fn = () => JSON.stringify(view(7, {
      title: dirty, body: dirty, labels: [{ name: `x${dirty}` }], author: { login: `l‮ogin` },
      comments: [{ author: { login: "b\u0007" }, createdAt: "2026\r", body: dirty }],
    }));
    const [, out] = await get("/api/agents/w1/issues/7");
    expect([out.title, out.body, out.labels, out.author, out.comments]).toEqual([
      cleanText(dirty), cleanText(dirty), [`x${cleanText(dirty)}`], "login", [{ author: "b", createdAt: "2026", body: cleanText(dirty) }],
    ]);
  });
});

describe("comment: the check first, then the body on stdin; only a checked url comes back", () => {
  it("the exact gh words: the view check, then the comment with --body-file=- and the body as input", async () => {
    const { calls, post, ghCwd } = make();
    expect(await post("/api/agents/w1/issues/7/comments", { body: "Hello\nthere", extra: "ignored" })).toEqual([200, { repo: W, number: 7, url: `${issueUrl(7)}#issuecomment-99` }]);
    expect(calls).toEqual([
      { args: ["issue", "view", "7", `--repo=${W}`, "--json=number,url"], cwd: ghCwd, input: undefined, keys: ["cwd"] },
      { args: ["issue", "comment", "7", `--repo=${W}`, "--body-file=-"], cwd: ghCwd, input: "Hello\nthere", keys: ["cwd", "input"] },
    ]);
  });

  it("a pull request or an issue of another repo: refused, and NO comment call", async () => {
    const { answer, calls, post } = make();
    answer.fn = (a) => JSON.stringify({ number: 8, url: `https://github.com/${W}/pull/${a[2]}` });
    expect(await post("/api/agents/w1/issues/8/comments", { body: "x" })).toEqual([409, { error: IS_PULL_REQUEST(8) }]);
    answer.fn = () => JSON.stringify({ number: 8, url: issueUrl(8, "other/x") });
    expect(await post("/api/agents/w1/issues/8/comments", { body: "x" })).toEqual([404, { error: NO_SUCH_ISSUE(W, 8) }]);
    answer.fn = () => "nope";
    expect(await post("/api/agents/w1/issues/8/comments", { body: "x" })).toEqual([502, { error: ANSWER_UNREADABLE }]);
    expect(calls.map((c) => c.args[1])).toEqual(["view", "view", "view"]);
  });

  it("the answer: only a url of a comment on this issue of this repo, from the last line; else 502", async () => {
    const { answer, post } = make();
    const withComment = (out: string) => (a: string[]) => (a[1] === "view" ? defaultAnswer(a) : out);
    const cases: Array<[string, number, unknown]> = [
      [`some text\n${issueUrl(7)}#issuecomment-123\n\n`, 200, { repo: W, number: 7, url: `${issueUrl(7)}#issuecomment-123` }],
      [`https://github.com/ACME/widgets/issues/7#issuecomment-5`, 200, { repo: W, number: 7, url: "https://github.com/ACME/widgets/issues/7#issuecomment-5" }],
      [`${issueUrl(7, "other/x")}#issuecomment-1`, 502, { error: WRITE_NO_ADDRESS }],
      [`${issueUrl(6)}#issuecomment-1`, 502, { error: WRITE_NO_ADDRESS }],
      [`https://github.com/${W}/pull/7#issuecomment-1`, 502, { error: WRITE_NO_ADDRESS }],
      [`${issueUrl(7)}#issuecomment-`, 502, { error: WRITE_NO_ADDRESS }],
      [`${issueUrl(7)}#issuecomment-1\nsomething else`, 502, { error: WRITE_NO_ADDRESS }],
      ["junk text <script>", 502, { error: WRITE_NO_ADDRESS }],
      ["", 502, { error: WRITE_NO_ADDRESS }],
    ];
    for (const [out, code, json] of cases) {
      answer.fn = withComment(out);
      expect([out, ...(await post("/api/agents/w1/issues/7/comments", { body: "x" }))]).toEqual([out, code, json]);
    }
  });

  it("the request: JSON with a body of 1 to 65536 bytes; the number is checked; all before any gh call", async () => {
    const { calls, post } = make();
    for (const payload of [undefined, [1], "text", 5, null]) expect(await post("/api/agents/w1/issues/7/comments", payload)).toEqual([400, { error: REQUEST_ERR }]);
    for (const body of [undefined, "", 5, ["x"], "é".repeat(32_768) + "a"]) expect(await post("/api/agents/w1/issues/7/comments", { body })).toEqual([400, { error: COMMENT_BODY_ERR }]);
    for (const n of ["0", "x", "1234567890"]) expect(await post(`/api/agents/w1/issues/${n}/comments`, { body: "x" })).toEqual([400, { error: NUMBER_ERR }]);
    expect(calls).toEqual([]);
    expect((await post("/api/agents/w1/issues/7/comments", { body: "é".repeat(32_768) }))[0]).toBe(200);
  });
});

describe("new: the title masked, the body on stdin; only a checked url comes back", () => {
  it("the exact gh words; the title trimmed; no body: an empty stdin", async () => {
    const { calls, post, ghCwd } = make();
    expect(await post("/api/agents/w1/issues", { title: "  A new one  ", body: "Steps:\n1. x" })).toEqual([200, { repo: W, number: 12, url: issueUrl(12) }]);
    expect(await post("/api/agents/w1/issues", { title: "--repo=other/x" })).toEqual([200, { repo: W, number: 12, url: issueUrl(12) }]);
    expect(calls).toEqual([
      { args: ["issue", "create", `--repo=${W}`, "--title=A new one", "--body-file=-"], cwd: ghCwd, input: "Steps:\n1. x", keys: ["cwd", "input"] },
      { args: ["issue", "create", `--repo=${W}`, "--title=--repo=other/x", "--body-file=-"], cwd: ghCwd, input: "", keys: ["cwd", "input"] },
    ]);
  });

  it("the answer: a url of an issue of this repo (any case of owner and name); another repo, a pull request or junk: 502", async () => {
    const { answer, post } = make();
    const cases: Array<[string, number, unknown]> = [
      [`${issueUrl(40)}\n`, 200, { repo: W, number: 40, url: issueUrl(40) }],
      ["https://github.com/Acme/WIDGETS/issues/41", 200, { repo: W, number: 41, url: "https://github.com/Acme/WIDGETS/issues/41" }],
      [issueUrl(40, "other/x"), 502, { error: NEW_NO_ADDRESS(W) }],
      [`https://github.com/${W}/pull/40`, 502, { error: NEW_NO_ADDRESS(W) }],
      [`${issueUrl(40)}#x`, 502, { error: NEW_NO_ADDRESS(W) }],
      [`${issueUrl(40)}/x`, 502, { error: NEW_NO_ADDRESS(W) }],
      [`see ${issueUrl(40)}`, 502, { error: NEW_NO_ADDRESS(W) }],
      ["junk", 502, { error: NEW_NO_ADDRESS(W) }],
      ["", 502, { error: NEW_NO_ADDRESS(W) }],
    ];
    for (const [out, code, json] of cases) {
      resetIssueLimits();
      answer.fn = () => out;
      expect([out, ...(await post("/api/agents/w1/issues", { title: "T" }))]).toEqual([out, code, json]);
    }
  });

  it("the request: a title of one line of 1 to 256 characters, a body of at most 65536 bytes; all before any gh call", async () => {
    const { calls, post } = make();
    for (const payload of [undefined, ["x"], "x"]) expect(await post("/api/agents/w1/issues", payload)).toEqual([400, { error: REQUEST_ERR }]);
    for (const title of [undefined, "", "   ", 5, "a\nb", "a\rb", "a\u0000", "a\u2028b", "a\u2029b", "x".repeat(257)]) expect(await post("/api/agents/w1/issues", { title })).toEqual([400, { error: TITLE_ERR }]);
    for (const body of [5, null, ["x"], "x".repeat(65_537)]) expect(await post("/api/agents/w1/issues", { title: "T", body })).toEqual([400, { error: NEW_BODY_ERR }]);
    expect(calls).toEqual([]);
    expect((await post("/api/agents/w1/issues", { title: ` ${"x".repeat(256)} `, body: "x".repeat(65_536) }))[0]).toBe(200);
    expect((await post("/api/agents/w1/issues", { title: "T", body: "" }))[0]).toBe(200);
  });
});

describe("the mask of secrets: the title and the bodies that go to GitHub, and the error line", () => {
  const V = "fake-rpc-value-0001";
  const TOKEN = "[secret HELIUS_RPC_URL]";
  async function maskOn() {
    const secrets = join(mkdtempSync(join(root, "secrets-")), "secrets");
    await new SecretStore(secrets).add({ name: "HELIUS_RPC_URL", value: V, by: "device:Test phone" });
    configureMask(secrets);
  }

  it("gh gets the token, not the value", async () => {
    await maskOn();
    const { calls, post } = make();
    expect((await post("/api/agents/w1/issues/7/comments", { body: `The key ${V}\nline 2` }))[0]).toBe(200);
    expect((await post("/api/agents/w1/issues", { title: `Use ${V}`, body: `Body ${V}` }))[0]).toBe(200);
    expect(calls.map((c) => [c.args.at(-2), c.input])).toEqual([
      [`--repo=${W}`, undefined],
      [`--repo=${W}`, `The key ${TOKEN}\nline 2`],
      [`--title=Use ${TOKEN}`, `Body ${TOKEN}`],
    ]);
    expect(JSON.stringify(calls)).not.toContain(V);
  });

  it("an unknown gh error: one short line, its first line masked, with no control character, cut at 200", async () => {
    await maskOn();
    const { answer, get } = make();
    const err = (text: string) => new GhError("unknown", text, undefined, text);
    answer.fn = () => { throw err(`HTTP 500: token ${V} \u001b[31mfailed\r\nsecond line ${V}`); };
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: GH_OTHER(`HTTP 500: token ${TOKEN} [31mfailed`) }]);
    answer.fn = () => { throw Object.assign(new Error("Command failed: gh issue list"), { stderr: `${"z".repeat(300)}\nmore` }); };
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: GH_OTHER("z".repeat(200)) }]);
    // A value cut by a control character: the control goes first, then the mask finds the value.
    answer.fn = () => { throw err(`bad ${V.slice(0, 3)}\u001b${V.slice(3)} end`); };
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: GH_OTHER(`bad ${TOKEN} end`) }]);
    // A GitHub token is masked also when it is not a secret of the console.
    answer.fn = () => { throw err("Bad credentials for gho_AbC123 and ghp_9z, ghs_x, ghu_y, ghr_z, github_pat_11AB_cd9; gha_keep"); };
    expect(await get("/api/agents/w1/issues")).toEqual([502, { error: GH_OTHER("Bad credentials for [token] and [token], [token], [token], [token], [token]; gha_keep") }]);
  });

  it("the line comes from gh's stderr only: never from its stdout or from the message of the run (the argv)", async () => {
    const { answer, post } = make();
    answer.fn = () => { throw new GhError("unknown", "stdout: the private text of the answer", undefined, ""); };
    expect(await post("/api/agents/w1/issues", { title: "T" })).toEqual([502, { error: GH_OTHER("") }]);
    answer.fn = () => { throw Object.assign(new Error("Command failed: gh issue create --title=Private title"), { stdout: "private out", stderr: "" }); };
    expect(await post("/api/agents/w1/issues", { title: "Private title" })).toEqual([502, { error: "GitHub did not take the request." }]);
    answer.fn = () => { throw Object.assign(new Error("Command failed: gh issue create --title=Private title"), { stdout: "private out", stderr: "HTTP 422: Validation Failed" }); };
    expect(await post("/api/agents/w1/issues", { title: "Private title" })).toEqual([502, { error: GH_OTHER("HTTP 422: Validation Failed") }]);
  });
});

describe("the error lines of gh", () => {
  const fail = (text: string, kind: ConstructorParameters<typeof GhError>[0] = "unknown") => () => { throw new GhError(kind, text, undefined, text); };

  it("each known error has its own line", async () => {
    const { answer, get, post } = make();
    const cases: Array<[() => never, () => Promise<readonly [number, unknown]>, number, string]> = [
      [fail("GraphQL: Resource not accessible by integration (repository.issues)"), () => get("/api/agents/w1/issues"), 403, LOGIN_REFUSED(W)],
      [fail("the 'acme/widgets' repository has disabled issues"), () => get("/api/agents/w1/issues"), 409, ISSUES_OFF(W)],
      [fail("To get started with GitHub CLI, please run:  gh auth login", "not_authed"), () => get("/api/agents/w1/issues"), 401, NOT_AUTHED_LINE],
      [fail("API rate limit exceeded for installation", "rate_limited"), () => get("/api/agents/w1/issues/7"), 429, RATE_LIMITED_LINE],
      [fail("GraphQL: Could not resolve to a Repository with the name 'acme/widgets'. (repository)", "not_found"), () => get("/api/agents/w1/issues"), 404, NO_REPO_ON_GITHUB(W)],
      [fail("GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)", "not_found"), () => get("/api/agents/w1/issues/7"), 404, NO_SUCH_ISSUE(W, 7)],
      [fail("no issue found", "not_found"), () => post("/api/agents/w1/issues/7/comments", { body: "x" }), 404, NO_SUCH_ISSUE(W, 7)],
      [fail("something odd\nsecond"), () => post("/api/agents/w1/issues", { title: "T" }), 502, GH_OTHER("something odd")],
    ];
    for (const [fn, call, code, error] of cases) {
      answer.fn = fn;
      expect(await call()).toEqual([code, { error }]);
    }
  });

  it("a locked issue: its line for the comment (the check passed)", async () => {
    const { answer, post } = make();
    answer.fn = (a) => (a[1] === "view" ? defaultAnswer(a) : fail("GraphQL: Unable to create comment because issue is locked. (addComment)")());
    expect(await post("/api/agents/w1/issues/7/comments", { body: "x" })).toEqual([409, { error: ISSUE_LOCKED(7) }]);
  });

  it("with the GitHub app on: the line of the app's rights", async () => {
    const { answer, post } = make({ githubApp: { appUrl: null } });
    answer.fn = fail("GraphQL: Resource not accessible by integration (createIssue)");
    expect(await post("/api/agents/w1/issues", { title: "T" })).toEqual([403, { error: APP_RIGHT_LINE(W) }]);
    expect(APP_RIGHT_LINE(W)).toBe("GitHub refused: the ChoiBot app may not use the issues of acme/widgets yet. Accept its new rights on GitHub "
      + "(https://github.com/settings/installations, or https://github.com/organizations/acme/settings/installations for an organization; "
      + "Configure next to ChoiBot), or remove the app there and connect it again.");
  });
});

describe("the repo: from the record, never from the caller", () => {
  it("a worker: its own repo; a repo value is refused; no repo, no remote or an origin not on GitHub: refused with no gh call", async () => {
    const { calls, get, post } = make();
    expect(await get("/api/agents/w1/issues", { repo: "tools" })).toEqual([400, { error: WORKER_REPO_GIVEN }]);
    expect(await get("/api/agents/w1/issues/7", { repo: "widgets" })).toEqual([400, { error: WORKER_REPO_GIVEN }]);
    expect(await post("/api/agents/w1/issues/7/comments", { body: "x", repo: "widgets" })).toEqual([400, { error: WORKER_REPO_GIVEN }]);
    expect(await post("/api/agents/w1/issues", { title: "T", repo: "" })).toEqual([400, { error: WORKER_REPO_GIVEN }]);
    expect(await get("/api/agents/wn/issues")).toEqual([400, { error: AGENT_NO_REPO }]);
    expect(await get("/api/agents/wl/issues")).toEqual([409, { error: REPO_NO_REMOTE }]);
    expect(await post("/api/agents/wl/issues", { title: "T" })).toEqual([409, { error: REPO_NO_REMOTE }]);
    expect(await get("/api/agents/wg/issues/7")).toEqual([400, { error: REPO_NOT_GITHUB }]);
    expect(await get("/api/agents/nobody/issues")).toEqual([404, { error: UNKNOWN_AGENT }]);
    expect(calls).toEqual([]);
    // The ssh form of the address gives the same owner/name.
    expect((await get("/api/agents/wt/issues"))[1].repo).toBe("acme/tools");
  });

  it("a lead: a repo of its area by folder name; one repo is the default; several need --repo; any other name is refused", async () => {
    const { calls, get, post } = make();
    expect((await get("/api/agents/lead1/issues"))[0]).toBe(200);
    expect(await get("/api/agents/lead2/issues")).toEqual([400, { error: LEAD_NAME_REPO("widgets, tools") }]);
    expect((await get("/api/agents/lead2/issues/7", { repo: "tools" }))[0]).toBe(200);
    expect((await post("/api/agents/lead2/issues/7/comments", { body: "x", repo: "tools" }))[0]).toBe(200);
    expect((await post("/api/agents/lead1/issues", { title: "T", repo: "widgets" }))[0]).toBe(200);
    for (const repo of ["other", "../widgets", "widgets/", "/abs/widgets", ".", "..", "-x", "", "gitlab"]) {
      expect([repo, ...(await get("/api/agents/lead2/issues", { repo }))]).toEqual([repo, 400, { error: LEAD_REPO_OUTSIDE(repo, "widgets, tools") }]);
    }
    expect(await get("/api/agents/lead2/issues", { repo: ["widgets", "tools"] })).toEqual([400, { error: LEAD_REPO_OUTSIDE('["widgets","tools"]', "widgets, tools") }]);
    expect(await post("/api/agents/lead2/issues", { title: "T", repo: 5 })).toEqual([400, { error: LEAD_REPO_OUTSIDE("5", "widgets, tools") }]);
    // No repo in the area, no area, a name that is not a plain folder name (dropped): none.
    expect(await get("/api/agents/lead3/issues")).toEqual([400, { error: LEAD_NO_REPO }]);
    expect(await get("/api/agents/lead4/issues")).toEqual([400, { error: LEAD_NO_REPO }]);
    expect(await get("/api/agents/lead6/issues")).toEqual([400, { error: LEAD_NO_REPO }]);
    expect(await get("/api/agents/lead5/issues")).toEqual([409, { error: REPO_NO_REMOTE }]);
    expect(calls.map((c) => c.args.find((a) => a.startsWith("--repo=")))).toEqual(["--repo=acme/widgets", "--repo=acme/tools", "--repo=acme/tools", "--repo=acme/tools", "--repo=acme/widgets"]);
  });

  it("no areas: a lead has no repo", async () => {
    const { get } = make({ areas: false });
    expect(await get("/api/agents/lead1/issues")).toEqual([400, { error: LEAD_NO_REPO }]);
  });

  describe("with strong protection", () => {
    const HARD = { CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "https://c.example", CHIEF_AGENT_UID: "4242" };
    afterEach(() => { vi.unstubAllEnvs(); setCloneExec(null); });
    const four = (get: ReturnType<typeof make>["get"], post: ReturnType<typeof make>["post"], id: string) => Promise.all([
      get(`/api/agents/${id}/issues`), get(`/api/agents/${id}/issues/7`),
      post(`/api/agents/${id}/issues/7/comments`, { body: "x" }), post(`/api/agents/${id}/issues`, { title: "T" }),
    ]);
    it("a worker with a worktree (it shares the settings of the repo) is refused on all four routes, with no gh call; a clone passes", async () => {
      for (const [k, v] of Object.entries(HARD)) vi.stubEnv(k, v);
      const { calls, get, post } = make();
      for (const r of await four(get, post, "w1")) expect(r).toEqual([409, { error: SHARES_REPO_SETTINGS }]);
      expect(calls).toEqual([]);
      for (const r of await four(get, post, "wc")) expect(r[0]).toBe(200);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.every((c) => c.args.includes(`--repo=${W}`))).toBe(true);
    });
    it("a lead: refused while the helper is not ready (workers then share the repos' settings); with the helper it passes", async () => {
      for (const [k, v] of Object.entries(HARD)) vi.stubEnv(k, v);
      const { calls, get, post } = make();
      for (const r of await four(get, post, "lead1")) expect(r).toEqual([409, { error: LEAD_NO_HELPER }]);
      expect(calls).toEqual([]);
      setCloneExec({} as AgentExec);
      for (const r of await four(get, post, "lead1")) expect(r[0]).toBe(200);
    });
    it("without strong protection a worktree passes, as before", async () => {
      const { get, post } = make();
      for (const r of await four(get, post, "w1")) expect(r[0]).toBe(200);
    });
  });

  it("a local error (not of gh): 500 with one fixed line, never its own text", async () => {
    app = Fastify();
    registerGhIssuesApi(app, {
      store, gh: async () => "[]", ghCwd: join(root, "gh-work"), workspaceDir: ws,
      areas: { read: async () => { throw new Error(`EACCES: ${root}/areas.json`); } },
    });
    const r = await app.inject({ method: "GET", url: "/api/agents/lead1/issues" });
    expect([r.statusCode, r.json()]).toEqual([500, { error: CONSOLE_FAILED }]);
  });
});

describe("the limits: in each rolling hour, for each agent", () => {
  it(`reads: ${READS_PER_HOUR} (list and show, a failed one too); local refusals and the check of a comment are not counted`, async () => {
    const { answer, clock, get, post } = make();
    const t0 = clock.t;
    for (let i = 0; i < 70; i++) expect((await get("/api/agents/w1/issues", { state: "bad" }))[0]).toBe(400);
    expect((await get("/api/agents/w1/issues"))[0]).toBe(200);
    clock.t = t0 + 10 * 60_000;
    answer.fn = () => { throw new GhError("unknown", "boom"); };
    expect((await get("/api/agents/w1/issues/7"))[0]).toBe(502);
    answer.fn = defaultAnswer;
    for (let i = 2; i < READS_PER_HOUR; i++) expect((await get(i % 2 ? "/api/agents/w1/issues" : "/api/agents/w1/issues/7"))[0]).toBe(200);
    expect(await get("/api/agents/w1/issues")).toEqual([429, { error: READS_OVER(50) }]);
    expect(await get("/api/agents/w1/issues/7")).toEqual([429, { error: READS_OVER(50) }]);
    // A write is not a read; another agent has its own count.
    expect((await post("/api/agents/w1/issues/7/comments", { body: "x" }))[0]).toBe(200);
    expect((await get("/api/agents/w2/issues"))[0]).toBe(200);
    // Half a second before the first read is one hour old: 1 minute. Then it is free.
    clock.t = t0 + 60 * 60_000 - 500;
    expect(await get("/api/agents/w1/issues")).toEqual([429, { error: READS_OVER(1) }]);
    clock.t = t0 + 60 * 60_000;
    expect((await get("/api/agents/w1/issues"))[0]).toBe(200);
    expect(await get("/api/agents/w1/issues")).toEqual([429, { error: READS_OVER(10) }]);
  });

  it(`writes: ${WRITES_PER_HOUR} comments and new issues together, of them ${NEW_ISSUES_PER_HOUR} new issues; a failed write counts`, async () => {
    const { answer, calls, clock, post } = make();
    const t0 = clock.t;
    for (let i = 0; i < NEW_ISSUES_PER_HOUR; i++) expect((await post("/api/agents/w1/issues", { title: `T${i}` }))[0]).toBe(200);
    clock.t = t0 + 5 * 60_000;
    expect(await post("/api/agents/w1/issues", { title: "T" })).toEqual([429, { error: NEW_ISSUES_OVER(55) }]);
    // A comment is still free; a failed one (a pull request) counts too.
    answer.fn = (a) => JSON.stringify({ number: 7, url: `https://github.com/${W}/pull/${a[2]}` });
    expect((await post("/api/agents/w1/issues/7/comments", { body: "x" }))[0]).toBe(409);
    answer.fn = defaultAnswer;
    for (let i = NEW_ISSUES_PER_HOUR + 1; i < WRITES_PER_HOUR; i++) expect((await post("/api/agents/w1/issues/7/comments", { body: "x" }))[0]).toBe(200);
    clock.t = t0 + 20 * 60_000;
    const before = calls.length;
    expect(await post("/api/agents/w1/issues/7/comments", { body: "x" })).toEqual([429, { error: WRITES_OVER(40) }]);
    // Both over for a new issue: the line of the one that holds longer (the same here: the new
    // issues were the first writes).
    expect(await post("/api/agents/w1/issues", { title: "T" })).toEqual([429, { error: WRITES_OVER(40) }]);
    expect(calls.length).toBe(before);
    // Another agent: its own count.
    expect((await post("/api/agents/w2/issues", { title: "T" }))[0]).toBe(200);
    // A bad request is not counted.
    clock.t = t0 + 60 * 60_000;
    for (let i = 0; i < 20; i++) expect((await post("/api/agents/w1/issues", { title: "" }))[0]).toBe(400);
    expect((await post("/api/agents/w1/issues", { title: "T" }))[0]).toBe(200);
  });

  it(`all agents together: ${CONSOLE_WRITES_PER_HOUR} writes in a rolling hour, with their own line`, async () => {
    const { calls, clock, post } = make();
    const t0 = clock.t;
    for (const id of ["w1", "w2", "wt"]) {
      for (let i = 0; i < WRITES_PER_HOUR; i++) expect((await post(`/api/agents/${id}/issues/7/comments`, { body: "x" }))[0]).toBe(200);
      clock.t += 60_000;
    }
    const before = calls.length;
    expect(await post("/api/agents/lead1/issues/7/comments", { body: "x" })).toEqual([429, { error: CONSOLE_WRITES_OVER(57) }]);
    expect(await post("/api/agents/lead1/issues", { title: "T" })).toEqual([429, { error: CONSOLE_WRITES_OVER(57) }]);
    expect(calls.length).toBe(before);
    expect(CONSOLE_WRITES_OVER(57)).toBe("The agents of this console wrote 30 times to GitHub issues in the last hour: the next write is possible in 57 minutes.");
    // Reads are not in it. One hour after the first writes, one more agent may write again.
    expect((await post("/api/agents/lead1/issues/7/comments", { body: "x" }))[0]).toBe(429);
    clock.t = t0 + 60 * 60_000;
    expect((await post("/api/agents/lead1/issues/7/comments", { body: "x" }))[0]).toBe(200);
  });

  it("one write at a time for each repo: a second write waits for the first; a write to another repo does not", async () => {
    let release: (v: string) => void = () => {};
    const late = new Promise<string>((r) => { release = r; });
    const { answer, calls, post } = make();
    answer.fn = (a) => (a[1] === "comment" && a[2] === "1" ? late : defaultAnswer(a));
    const first = post("/api/agents/w1/issues/1/comments", { body: "one" });
    await vi.waitFor(() => expect(calls.map((c) => c.args[1])).toEqual(["view", "comment"]));
    const second = post("/api/agents/w2/issues/2/comments", { body: "two" });
    const other = await post("/api/agents/wt/issues/3/comments", { body: "three" });
    expect(other[0]).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    // The second write to acme/widgets has not started yet.
    expect(calls.map((c) => `${c.args[1]} ${c.args[2]}`)).toEqual(["view 1", "comment 1", "view 3", "comment 3"]);
    release(`${issueUrl(1)}#issuecomment-1\n`);
    expect((await first)[0]).toBe(200);
    expect((await second)[0]).toBe(200);
    expect(calls.map((c) => `${c.args[1]} ${c.args[2]}`)).toEqual(["view 1", "comment 1", "view 3", "comment 3", "view 2", "comment 2"]);
  });
});
