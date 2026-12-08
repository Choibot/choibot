// server/gh/issues.ts — the GitHub issues of an agent's own repo, through the console. With strong
// protection the agents have no GitHub login: this is the one path from an agent to the issues of
// the person's GitHub account, and it is a wall. Fixed verbs (list, show, comment, new), a fixed
// repo (the console's repo of the agent, or for a lead a repo of its area; never an address that
// the caller gives), checked values, no free path and no free flag to gh, and the bodies on stdin.
// Built like the pull request route (pr.ts, clonepr.ts): the same caller gate, gh with --repo= from
// a folder of the console, and the mask of secrets on each text that goes out.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { agentClones, isClone } from "../agents/agentclone.js";
import { runGit } from "../agents/git.js";
import { isLocalRepo } from "../agents/localrepo.js";
import type { AgentRecord, SessionStore } from "../agents/store.js";
import type { AreaStore } from "../chief/leads/areas.js";
import { gateRoute, pairRequired, type ChiefGate } from "../chief/gate.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { maskSecrets } from "../secrets/mask.js";
import { githubRemote, type GhInputRunner } from "./clonepr.js";
import { gh as defaultGh, GhError, classifyError } from "./exec.js";

// ---------------------------------------------------------------- the numbers

export const SHOW_MAX_BYTES = 65_536;
export const SHOW_MAX_COMMENTS = 200;
// The bytes of the head line that the CLI writes for each comment, in the count of SHOW_MAX_BYTES.
export const COMMENT_HEAD_BYTES = 60;
export const WRITES_PER_HOUR = 10;
export const NEW_ISSUES_PER_HOUR = 3;
export const READS_PER_HOUR = 60;
// All agents of the console together.
export const CONSOLE_WRITES_PER_HOUR = 30;
export const LIMIT_DEFAULT = 30;
export const LIMIT_MAX = 100;
export const LABEL_MAX = 50;
export const SEARCH_MAX = 50;
export const TITLE_MAX = 256;
export const BODY_MAX = 65_536;
export const ERROR_LINE_MAX = 200;
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

// ---------------------------------------------------------------- the texts

export const ISSUES_CALLER_ONLY = "Only the user, or the agent itself, can use the GitHub issues of its repo.";
export const UNKNOWN_AGENT = "unknown agent";
export const LEAD_NAME_REPO = (list: string): string => `Name the repo with --repo: your area has ${list}.`;
export const LEAD_REPO_OUTSIDE = (name: string, list: string): string => `${name} is not a repo of your area. Your area's repos: ${list}.`;
export const LEAD_NO_REPO = "Your area has no repo with GitHub issues.";
export const WORKER_REPO_GIVEN = "A worker uses only the issues of its own repo: leave out the repo.";
export const AGENT_NO_REPO = "This agent has no repo, so it has no GitHub issues.";
export const REPO_NO_REMOTE = "The repo has no remote on GitHub, so it has no GitHub issues.";
export const REPO_NOT_GITHUB = "The repo of this agent has no GitHub address.";
export const SHARES_REPO_SETTINGS = "This agent shares its repo's settings, so the console does not use GitHub issues for it.";
export const LEAD_NO_HELPER = "The helper of strong protection is not ready, so the agents share the settings of your area's repos: the console does not use GitHub issues for them now.";

export const NUMBER_ERR = "The issue number is a whole number from 1 to 999999999.";
export const STATE_ERR = "state is open, closed or all.";
export const LABEL_ERR = `label is one label name of 1 to ${LABEL_MAX} characters, with no quote, backslash, comma or white space other than a plain space.`;
export const SEARCH_ERR = `search is one word of 1 to ${SEARCH_MAX} letters, digits, dots, dashes or underscores.`;
export const LIMIT_ERR = `limit is a whole number from 1 to ${LIMIT_MAX}.`;
export const COMMENT_BODY_ERR = `the body is a text of 1 to ${BODY_MAX} bytes`;
export const TITLE_ERR = `the title is one line of 1 to ${TITLE_MAX} characters`;
export const NEW_BODY_ERR = `the body is a text of at most ${BODY_MAX} bytes`;
export const REQUEST_ERR = "the request is JSON with the fields of the command";

export const ANSWER_UNREADABLE = "GitHub's answer could not be read.";
export const WRITE_NO_ADDRESS = "GitHub took the text, but its answer had no address of an issue.";
export const NEW_NO_ADDRESS = (slug: string): string =>
  `GitHub took the new issue, but its answer had no address of an issue of ${slug}: do not send it again; look at the list of issues first.`;
export const IS_PULL_REQUEST = (n: number): string => `#${n} is a pull request, not an issue: these commands read and write only issues.`;
export const NO_SUCH_ISSUE = (slug: string, n: number): string => `${slug} has no issue #${n}.`;

export const WRITES_OVER = (m: number): string =>
  `You wrote ${WRITES_PER_HOUR} times to GitHub issues in the last hour: the next write is possible in ${m} minutes.`;
export const NEW_ISSUES_OVER = (m: number): string =>
  `You opened ${NEW_ISSUES_PER_HOUR} issues in the last hour: the next new issue is possible in ${m} minutes.`;
export const CONSOLE_WRITES_OVER = (m: number): string =>
  `The agents of this console wrote ${CONSOLE_WRITES_PER_HOUR} times to GitHub issues in the last hour: the next write is possible in ${m} minutes.`;
export const READS_OVER = (m: number): string =>
  `You read GitHub issues ${READS_PER_HOUR} times in the last hour: the next read is possible in ${m} minutes.`;

export const APP_RIGHT_LINE = (slug: string): string => {
  const owner = slug.split("/")[0];
  return `GitHub refused: the ChoiBot app may not use the issues of ${slug} yet. Accept its new rights on GitHub `
    + `(https://github.com/settings/installations, or https://github.com/organizations/${owner}/settings/installations `
    + "for an organization; Configure next to ChoiBot), or remove the app there and connect it again.";
};
export const LOGIN_REFUSED = (slug: string): string => `GitHub refused the console's login for the issues of ${slug}.`;
export const ISSUES_OFF = (slug: string): string => `Issues are turned off for ${slug} on GitHub.`;
export const NOT_AUTHED_LINE = "The console has no GitHub login: connect GitHub in Settings.";
export const RATE_LIMITED_LINE = "GitHub's rate limit is reached: try again later.";
export const NO_REPO_ON_GITHUB = (slug: string): string => `GitHub has no repo ${slug} that the console's login can reach.`;
export const ISSUE_LOCKED = (n: number): string => `Issue #${n} is locked: GitHub takes no comment from this login.`;
export const GH_OTHER = (line: string): string => (line ? `GitHub did not take the request: ${line}` : "GitHub did not take the request.");
export const CONSOLE_FAILED = "The console could not do the request: see its log.";

// ---------------------------------------------------------------- the gh words

const LIST_FIELDS = "--json=number,title,state,labels,author,createdAt,updatedAt,url";
const SHOW_FIELDS = "--json=number,title,state,body,author,labels,createdAt,url,comments";
const CHECK_FIELDS = "--json=number,url";

// A refusal of this module: the HTTP status and the one line to show.
class IssuesError extends Error {
  constructor(public code: number, message: string) { super(message); }
}

export type IssuesDeps = {
  store: SessionStore;
  gh?: GhInputRunner;
  chief?: ChiefGate;
  // A folder of the console's app data dir: the cwd of gh (in no repo; made when needed).
  ghCwd: string;
  // The workspace: a lead's repos are folders here.
  workspaceDir: string;
  areas?: Pick<AreaStore, "read">;
  // The ChoiBot GitHub app is on: a refusal of GitHub then names the app's rights.
  githubApp?: { appUrl: string | null } | null;
  now?: () => number;
};

// ---------------------------------------------------------------- the gate

// false after the refusal is sent. No gate (chief off): no check, as for the PR route.
async function gateIssuesCaller(gate: ChiefGate | undefined, req: FastifyRequest, reply: FastifyReply, id: string): Promise<boolean> {
  if (!gate) return true;
  if (!gateRoute(gate, reply)) return false;
  const c = await gate.caller(req);
  if (c.level === "user") return true;
  if ((c.level === "agent" || c.level === "lead") && c.agentId === id) return true;
  if (c.agentHeaders) reply.code(403).send({ error: ISSUES_CALLER_ONLY });
  else pairRequired(gate, reply);
  return false;
}

// ---------------------------------------------------------------- the checks

// C0 controls except \n and \t (so \r too), DEL, C1, and the characters that a person does not
// see: the bidi controls and marks, the zero-width ones (U+200B-U+200D, U+2060, U+FEFF) and the
// tag block (U+E0000-U+E007F).
const UNSAFE_TEXT = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
// The same with \n and \t: for one line.
const UNSAFE_LINE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;
export function cleanText(s: string): string {
  return s.replace(UNSAFE_TEXT, "");
}

const NUMBER_RE = /^[1-9][0-9]{0,8}$/;
const LIMIT_RE = /^[1-9][0-9]{0,2}$/;
const SEARCH_RE = /^[\p{L}\p{N}._-]{1,50}$/u;
const SEARCH_WORDS = new Set(["and", "or", "not"]);
const CONTROL = /[\u0000-\u001f\u007f\u0080-\u009f]/;
// White space other than a plain ASCII space (U+00A0, U+2028, U+3000 …), and format characters.
const ODD_SPACE = /(?! )[\s\p{Z}\p{Cf}]/u;

export function checkNumber(v: unknown): number | null {
  return typeof v === "string" && NUMBER_RE.test(v) ? Number(v) : null;
}
export function checkState(v: unknown): "open" | "closed" | "all" | null {
  if (v === undefined) return "open";
  return v === "open" || v === "closed" || v === "all" ? v : null;
}
export function checkLabel(v: unknown): boolean {
  return typeof v === "string" && v.length >= 1 && v.length <= LABEL_MAX && !/["\\,]/.test(v) && !CONTROL.test(v)
    && !ODD_SPACE.test(v) && v.trim() === v && !v.startsWith("-");
}
// gh puts the word into a GitHub search query: no ":" (a "repo:" word would reach other repos), no
// quote, no space, no leading "-" (a NOT), and no AND, OR or NOT.
export function checkSearch(v: unknown): boolean {
  return typeof v === "string" && SEARCH_RE.test(v) && !v.startsWith("-") && !SEARCH_WORDS.has(v.toLowerCase());
}
export function checkLimit(v: unknown): number | null {
  if (v === undefined) return LIMIT_DEFAULT;
  if (typeof v !== "string" || !LIMIT_RE.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= LIMIT_MAX ? n : null;
}

// A folder name in the workspace, and nothing else: one plain segment, as the lead's prompt lists it.
function plainName(v: unknown): v is string {
  return typeof v === "string" && /^[\w.-]+$/.test(v) && v !== "." && v !== "..";
}
// A value of the caller in a refusal: one line, short.
function shown(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
  return s.replace(UNSAFE_LINE, "").slice(0, 100);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- the repo

// The GitHub repo of the agent: "owner/name". The repo is never taken from the agent's clone or
// from an address of the caller: a worker's is the console's repo of its record; a lead's is a
// folder of the workspace that its area lists. Without strong protection the agents have the gh
// login themselves, so there is no wall to keep: both rules below hold only with it.
async function repoOf(rec: AgentRecord, given: unknown, deps: IssuesDeps): Promise<string> {
  let path: string;
  if (rec.kind === "lead") {
    const areas = deps.areas && rec.area ? await deps.areas.read() : undefined;
    const repos = (areas?.[rec.area!]?.repos ?? []).filter(plainName);
    if (repos.length === 0) throw new IssuesError(400, LEAD_NO_REPO);
    const list = repos.join(", ");
    let name: string;
    if (given === undefined) {
      if (repos.length > 1) throw new IssuesError(400, LEAD_NAME_REPO(list));
      name = repos[0];
    } else {
      if (!plainName(given) || !repos.includes(given)) throw new IssuesError(400, LEAD_REPO_OUTSIDE(shown(given), list));
      name = given;
    }
    // The folder is the console's own repo of the workspace (Add repo makes it, and the console
    // sets its origin). With strong protection and its helper, every worker works in a clone of its
    // own and agents only read the workspace repos (agentclone.ts, design B), so the origin is the
    // console's. With no helper, workers work in worktrees of these repos and share their
    // .git/config: refused.
    if (hardenedDeployment() && !agentClones()) throw new IssuesError(409, LEAD_NO_HELPER);
    path = join(deps.workspaceDir, name);
  } else {
    if (given !== undefined) throw new IssuesError(400, WORKER_REPO_GIVEN);
    if (!rec.repo) throw new IssuesError(400, AGENT_NO_REPO);
    // With strong protection, only an agent with its own clone (the test of the PR route): its
    // record's repo is then the console's repo, which agents only read. A worktree shares the
    // .git/config of that repo with the agent, which could set another origin there.
    if (hardenedDeployment() && !isClone(rec)) throw new IssuesError(409, SHARES_REPO_SETTINGS);
    path = rec.repo;
  }
  if (await isLocalRepo(path)) throw new IssuesError(409, REPO_NO_REMOTE);
  // The console's repo, read by the console's account: its origin.
  const url = await runGit(path, ["-C", path, "config", "--get", "remote.origin.url"], undefined, path).then((r) => r.stdout, () => "");
  const remote = githubRemote(url);
  if (!remote) throw new IssuesError(400, REPO_NOT_GITHUB);
  return remote.slug;
}

// ---------------------------------------------------------------- the limits

// In memory, for each agent id: the times of its counted uses in the last hour. A restart resets them.
// The writes of all agents together have one key of their own.
const writes = new Map<string, number[]>();
const newIssues = new Map<string, number[]>();
const reads = new Map<string, number[]>();
const consoleWrites = new Map<string, number[]>();
const ALL = "all";
const writeChain = new Map<string, Promise<unknown>>();
export function resetIssueLimits(): void {
  writes.clear(); newIssues.clear(); reads.clear(); consoleWrites.clear(); writeChain.clear();
}

function recent(uses: Map<string, number[]>, id: string, now: number): number[] {
  const list = (uses.get(id) ?? []).filter((t) => now - t < HOUR_MS);
  if (list.length) uses.set(id, list);
  else uses.delete(id);
  return list;
}
// null when one more use fits; else the minutes until the use that blocks is one hour old.
function waitOf(uses: Map<string, number[]>, id: string, max: number, now: number): number | null {
  const list = recent(uses, id, now);
  if (list.length < max) return null;
  return Math.max(1, Math.ceil((list[list.length - max] + HOUR_MS - now) / MINUTE_MS));
}
function count(uses: Map<string, number[]>, id: string, now: number): void {
  uses.set(id, [...recent(uses, id, now), now]);
}

function takeRead(id: string, now: number): void {
  const m = waitOf(reads, id, READS_PER_HOUR, now);
  if (m !== null) throw new IssuesError(429, READS_OVER(m));
  count(reads, id, now);
}
function takeWrite(id: string, isNew: boolean, now: number): void {
  // Each limit that is over, with its wait; more than one: the one that holds longest.
  const over: [number, string][] = [];
  const w = waitOf(writes, id, WRITES_PER_HOUR, now);
  if (w !== null) over.push([w, WRITES_OVER(w)]);
  const n = isNew ? waitOf(newIssues, id, NEW_ISSUES_PER_HOUR, now) : null;
  if (n !== null) over.push([n, NEW_ISSUES_OVER(n)]);
  const c = waitOf(consoleWrites, ALL, CONSOLE_WRITES_PER_HOUR, now);
  if (c !== null) over.push([c, CONSOLE_WRITES_OVER(c)]);
  if (over.length) throw new IssuesError(429, over.reduce((a, b) => (b[0] > a[0] ? b : a))[1]);
  count(writes, id, now);
  if (isNew) count(newIssues, id, now);
  count(consoleWrites, ALL, now);
}

// One write at a time for each GitHub repo: a second write waits for the first.
function oneWriteAtATime<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const key = slug.toLowerCase();
  const run = (writeChain.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  writeChain.set(key, run);
  void run.catch(() => {}).finally(() => { if (writeChain.get(key) === run) writeChain.delete(key); });
  return run;
}

// ---------------------------------------------------------------- GitHub's answers

const sameSlug = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// The url of an issue or a pull request of github.com, parsed.
const ITEM_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/(issues|pull)\/([1-9][0-9]*)$/;
function itemUrl(v: unknown): { slug: string; kind: "issues" | "pull"; number: number } | null {
  if (typeof v !== "string") return null;
  const m = ITEM_URL.exec(v);
  return m ? { slug: m[1], kind: m[2] as "issues" | "pull", number: Number(m[3]) } : null;
}
// True when `url` is exactly the url of issue `n` of `slug` (owner and name in any case).
function isIssueUrl(url: unknown, slug: string, n: number): url is string {
  const u = itemUrl(url);
  return u !== null && u.kind === "issues" && u.number === n && sameSlug(u.slug, slug);
}
// The view's url must be the issue itself: a pull request, or an issue that moved to another repo,
// is refused.
function checkViewUrl(url: unknown, slug: string, n: number): string {
  if (isIssueUrl(url, slug, n)) return url;
  if (typeof url === "string" && /\/pull\//.test(url)) throw new IssuesError(409, IS_PULL_REQUEST(n));
  throw new IssuesError(404, NO_SUCH_ISSUE(slug, n));
}

function parseJson(out: string): unknown {
  try { return JSON.parse(out); } catch { throw new IssuesError(502, ANSWER_UNREADABLE); }
}
const str = (v: unknown): string => (typeof v === "string" ? cleanText(v) : "");
const labelsOf = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter(isObject).map((l) => str(l.name)).filter((s) => s !== "") : [];
// gh may give null for the author of a deleted account: GitHub shows it as "ghost".
const authorOf = (v: unknown): string => (v === null ? "ghost" : isObject(v) ? str(v.login) : "");
const stateOf = (v: unknown): "open" | "closed" => (typeof v === "string" && v.toLowerCase() === "closed" ? "closed" : "open");

// The text cut to `max` bytes, on a UTF-8 boundary.
function cutBytes(s: string, max: number): string {
  const b = Buffer.from(s, "utf8");
  if (b.length <= max) return s;
  let end = max;
  while (end > 0 && (b[end] & 0xc0) === 0x80) end--;
  return b.subarray(0, end).toString("utf8");
}

// The url that a write printed: the last line of gh's output that is not empty. The caller checks it.
function lastLine(out: string): string {
  return out.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
}
const COMMENT_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/issues\/([1-9][0-9]*)#issuecomment-[0-9]+$/;
const NEW_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/issues\/([1-9][0-9]*)$/;

// ---------------------------------------------------------------- the errors of gh

type GhCall = { slug: string; op: "list" | "show" | "comment" | "new"; n?: number };
// A GitHub token in a line (classic, OAuth, user, server, refresh; fine-grained): masked also when
// it is not a secret of the console.
const GH_TOKEN = /\b(?:gh[opusr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)/g;

// A failed gh run as one line: never the raw text of GitHub.
function ghRefusal(e: unknown, { slug, op, n }: GhCall, appOn: boolean): IssuesError {
  const err = e as { stderr?: unknown; message?: string } | null;
  // Only gh's error stream: never its stdout, and never the message of the run (it holds the argv).
  const stderr = typeof err?.stderr === "string" ? err.stderr : "";
  const text = String(stderr || err?.message || e);
  const kind = e instanceof GhError ? e.kind : classifyError(text);
  if (/Resource not accessible by integration/i.test(text)) return new IssuesError(403, appOn ? APP_RIGHT_LINE(slug) : LOGIN_REFUSED(slug));
  if (/disabled issues|issues are disabled|has disabled issues/i.test(text)) return new IssuesError(409, ISSUES_OFF(slug));
  if (kind === "not_authed") return new IssuesError(401, NOT_AUTHED_LINE);
  if (kind === "rate_limited") return new IssuesError(429, RATE_LIMITED_LINE);
  if (/Could not resolve to a Repository/i.test(text)) return new IssuesError(404, NO_REPO_ON_GITHUB(slug));
  if (n !== undefined && /Could not resolve to an issue|no issue found/i.test(text)) return new IssuesError(404, NO_SUCH_ISSUE(slug, n));
  if (op === "comment" && n !== undefined && /locked/i.test(text)) return new IssuesError(409, ISSUE_LOCKED(n));
  // Never the raw text: the first line of stderr, with no control character, masked, short.
  const first = stderr.trim().split("\n")[0] ?? "";
  return new IssuesError(502, GH_OTHER(maskSecrets(first.replace(UNSAFE_LINE, "")).replace(GH_TOKEN, "[token]").trim().slice(0, ERROR_LINE_MAX)));
}

// ---------------------------------------------------------------- the routes

export function registerGhIssuesApi(app: FastifyInstance, deps: IssuesDeps): void {
  const ghRun = deps.gh ?? defaultGh;
  const now = deps.now ?? Date.now;
  const runGh = async (call: GhCall, args: string[], input?: string): Promise<string> => {
    await mkdir(deps.ghCwd, { recursive: true, mode: 0o700 });
    try { return await ghRun(args, input === undefined ? { cwd: deps.ghCwd } : { cwd: deps.ghCwd, input }); }
    catch (e) { throw ghRefusal(e, call, !!deps.githubApp); }
  };

  // The common start of each route: the gate, the record. null after the refusal is sent.
  async function start(req: FastifyRequest, reply: FastifyReply): Promise<AgentRecord | null> {
    const { id } = req.params as { id: string };
    if (!(await gateIssuesCaller(deps.chief, req, reply, id))) return null;
    const rec = await deps.store.load(id);
    if (!rec) { reply.code(404).send({ error: UNKNOWN_AGENT }); return null; }
    return rec;
  }
  // A refusal of this module as the answer; any other error is logged and answered with one fixed line.
  const refuse = (reply: FastifyReply, e: unknown): FastifyReply => {
    if (e instanceof IssuesError) return reply.code(e.code).send({ error: e.message });
    reply.log.error({ err: e }, "gh issues: the request failed");
    return reply.code(500).send({ error: CONSOLE_FAILED });
  };

  // The issues of the repo (open by default), with a label and one search word when given.
  app.get("/api/agents/:id/issues", async (req: FastifyRequest, reply: FastifyReply) => {
    const rec = await start(req, reply);
    if (!rec) return reply;
    const q = (req.query ?? {}) as Record<string, unknown>;
    const state = checkState(q.state);
    if (state === null) return reply.code(400).send({ error: STATE_ERR });
    if (q.label !== undefined && !checkLabel(q.label)) return reply.code(400).send({ error: LABEL_ERR });
    if (q.search !== undefined && !checkSearch(q.search)) return reply.code(400).send({ error: SEARCH_ERR });
    const limit = checkLimit(q.limit);
    if (limit === null) return reply.code(400).send({ error: LIMIT_ERR });
    const label = q.label as string | undefined;
    const search = q.search as string | undefined;
    try {
      const slug = await repoOf(rec, q.repo, deps);
      takeRead(rec.id, now());
      const out = await runGh({ slug, op: "list" }, ["issue", "list", `--repo=${slug}`, `--state=${state}`,
        ...(label !== undefined ? [`--label=${label}`] : []), ...(search !== undefined ? [`--search=${search}`] : []),
        `--limit=${limit}`, LIST_FIELDS]);
      const items = parseJson(out);
      if (!Array.isArray(items)) throw new IssuesError(502, ANSWER_UNREADABLE);
      // Only the issues of this repo: an item with another url (a pull request, another repo) is dropped.
      const issues = items.filter(isObject).filter((i) => typeof i.number === "number" && isIssueUrl(i.url, slug, i.number)).map((i) => ({
        number: i.number as number, title: str(i.title), state: stateOf(i.state), labels: labelsOf(i.labels),
        author: authorOf(i.author), createdAt: str(i.createdAt), updatedAt: str(i.updatedAt), url: i.url as string,
      }));
      return { repo: slug, state, issues };
    } catch (e) {
      return refuse(reply, e);
    }
  });

  // One issue with its comments, at most SHOW_MAX_BYTES of text.
  app.get("/api/agents/:id/issues/:number", async (req: FastifyRequest, reply: FastifyReply) => {
    const rec = await start(req, reply);
    if (!rec) return reply;
    const n = checkNumber((req.params as { number?: unknown }).number);
    if (n === null) return reply.code(400).send({ error: NUMBER_ERR });
    const q = (req.query ?? {}) as Record<string, unknown>;
    try {
      const slug = await repoOf(rec, q.repo, deps);
      takeRead(rec.id, now());
      const v = parseJson(await runGh({ slug, op: "show", n }, ["issue", "view", String(n), `--repo=${slug}`, SHOW_FIELDS]));
      if (!isObject(v)) throw new IssuesError(502, ANSWER_UNREADABLE);
      const url = checkViewUrl(v.url, slug, n);
      let body = str(v.body);
      const all = (Array.isArray(v.comments) ? v.comments : []).filter(isObject)
        .map((c) => ({ author: authorOf(c.author), createdAt: str(c.createdAt), body: str(c.body) }));
      let bodyCut = false;
      const comments: typeof all = [];
      if (Buffer.byteLength(body) > SHOW_MAX_BYTES) {
        body = cutBytes(body, SHOW_MAX_BYTES);
        bodyCut = true;
      } else {
        // Whole comments in order, while they fit (each with the bytes of its head line), at most
        // SHOW_MAX_COMMENTS.
        let left = SHOW_MAX_BYTES - Buffer.byteLength(body);
        for (const c of all) {
          const size = Buffer.byteLength(c.body) + COMMENT_HEAD_BYTES;
          if (comments.length >= SHOW_MAX_COMMENTS || size > left) break;
          comments.push(c);
          left -= size;
        }
      }
      return {
        repo: slug, number: n, title: str(v.title), state: stateOf(v.state), author: authorOf(v.author),
        createdAt: str(v.createdAt), url, labels: labelsOf(v.labels), body, comments,
        shownComments: comments.length, totalComments: all.length, bodyCut,
      };
    } catch (e) {
      return refuse(reply, e);
    }
  });

  // A comment on an issue (never on a pull request): the body on stdin, masked.
  app.post("/api/agents/:id/issues/:number/comments", async (req: FastifyRequest, reply: FastifyReply) => {
    const rec = await start(req, reply);
    if (!rec) return reply;
    const n = checkNumber((req.params as { number?: unknown }).number);
    if (n === null) return reply.code(400).send({ error: NUMBER_ERR });
    const b = req.body;
    if (!isObject(b)) return reply.code(400).send({ error: REQUEST_ERR });
    if (typeof b.body !== "string" || b.body === "" || Buffer.byteLength(b.body) > BODY_MAX) return reply.code(400).send({ error: COMMENT_BODY_ERR });
    const text = maskSecrets(b.body);
    if (Buffer.byteLength(text) > BODY_MAX) return reply.code(400).send({ error: COMMENT_BODY_ERR });
    try {
      const slug = await repoOf(rec, b.repo, deps);
      return await oneWriteAtATime(slug, async () => {
        takeWrite(rec.id, false, now());
        // The check: the number is an issue of this repo, not a pull request.
        const v = parseJson(await runGh({ slug, op: "show", n }, ["issue", "view", String(n), `--repo=${slug}`, CHECK_FIELDS]));
        if (!isObject(v)) throw new IssuesError(502, ANSWER_UNREADABLE);
        checkViewUrl(v.url, slug, n);
        const out = await runGh({ slug, op: "comment", n }, ["issue", "comment", String(n), `--repo=${slug}`, "--body-file=-"], text);
        const line = lastLine(out);
        const m = COMMENT_URL.exec(line);
        if (!m || !sameSlug(m[1], slug) || Number(m[2]) !== n) throw new IssuesError(502, WRITE_NO_ADDRESS);
        return { repo: slug, number: n, url: line };
      });
    } catch (e) {
      return refuse(reply, e);
    }
  });

  // A new issue: the title masked, the body on stdin, masked.
  app.post("/api/agents/:id/issues", async (req: FastifyRequest, reply: FastifyReply) => {
    const rec = await start(req, reply);
    if (!rec) return reply;
    const b = req.body;
    if (!isObject(b)) return reply.code(400).send({ error: REQUEST_ERR });
    const title = typeof b.title === "string" ? b.title.trim() : "";
    if (typeof b.title !== "string" || CONTROL.test(b.title) || /[\u2028\u2029]/.test(b.title) || title.length < 1 || title.length > TITLE_MAX) return reply.code(400).send({ error: TITLE_ERR });
    if (b.body !== undefined && (typeof b.body !== "string" || Buffer.byteLength(b.body) > BODY_MAX)) return reply.code(400).send({ error: NEW_BODY_ERR });
    const text = maskSecrets((b.body as string | undefined) ?? "");
    const sentTitle = maskSecrets(title);
    if (Buffer.byteLength(text) > BODY_MAX) return reply.code(400).send({ error: NEW_BODY_ERR });
    if (sentTitle.length > TITLE_MAX) return reply.code(400).send({ error: TITLE_ERR });
    try {
      const slug = await repoOf(rec, b.repo, deps);
      return await oneWriteAtATime(slug, async () => {
        takeWrite(rec.id, true, now());
        const out = await runGh({ slug, op: "new" }, ["issue", "create", `--repo=${slug}`, `--title=${sentTitle}`, "--body-file=-"], text);
        const line = lastLine(out);
        const m = NEW_URL.exec(line);
        if (!m || !sameSlug(m[1], slug)) throw new IssuesError(502, NEW_NO_ADDRESS(slug));
        return { repo: slug, number: Number(m[2]), url: line };
      });
    } catch (e) {
      return refuse(reply, e);
    }
  });
}
