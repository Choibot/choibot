// server/chief/queue/merge.test.ts — the Merge button of a pr ticket (merge.ts, api.ts): a tiny
// Fastify app with the real gate, store, QueueActions, AutoAnswer and QueueMerge in a temp dir.
// Only gh is fake: the fresh read (`facts`), the PR state the "I merged it" close reads, and the
// one merge function (a spy that counts every merge). A branch ticket (a repo with no remote) has
// no fake: a real git repo in the temp dir, the real branch facts and merge (agents/localrepo.ts),
// and a stub agent store that gives the ticket's agent that repo.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { localBranchView, mergeLocalBranch } from "../../agents/localrepo.js";
import type { AgentRecord } from "../../agents/store.js";
import { mergePullRequest, mergeRestArgs, type GhRunner, type GhWriteResult, type MergeMethod } from "../../gh/actions.js";
import { GhError } from "../../gh/exec.js";
import type { PrMergeFacts } from "../../gh/status.js";
import { FLEET_MASTER_ID } from "../../master/paths.js";
import { AGENT_HEADER, AGENT_TOKEN_HEADER, DeviceStore, USER_HEADER } from "../auth.js";
import { gitIsAncestor } from "../boot.js";
import { CHIEF_ERR, makeGate } from "../gate.js";
import { harness, lines, type Harness } from "./actions.fixture.js";
import { QueueActions } from "./actions.js";
import { registerQueueApi } from "./api.js";
import { AutoAnswer } from "./auto.js";
import { isMergedNotice } from "./lines.js";
import { consoleProbes } from "../../setup/probes.js";
import { FirstAgent, otherOpen, ticketState } from "../../setup/firstagent.js";
import { BRANCH_NOT_OWN, checksAsk, mergeBlock, QueueMerge } from "./merge.js";
import { prMergeState } from "./prgate.js";
import type { NewItem } from "./store.js";
import type { QueueItem } from "./types.js";

const NOW = 9_000_000;
const UNDO_MS = 600_000;
const PR_URL = "https://github.com/o/app-shop/pull/12";
const HEAD = "a1b2c3d".padEnd(40, "0");
const rec = (id: string, o: Partial<AgentRecord> = {}): AgentRecord => ({
  id, label: id, repo: "/ws/app-shop", worktree: `/ws/wt-${id}`, branch: `agent/${id}`, baseBranch: "main",
  sessionId: null, hookToken: `tok-${id}`, status: "idle", createdAt: 1, ...o,
});
const RECORDS: Record<string, AgentRecord> = {
  [FLEET_MASTER_ID]: rec(FLEET_MASTER_ID, { kind: "fleet-master", repo: "" }),
  a1: rec("a1"),
  "lead-app": rec("lead-app", { kind: "lead" as AgentRecord["kind"] }),
};
type H = Record<string, string>;
const agentHdr = (id: string): H => ({ [AGENT_HEADER]: id, [AGENT_TOKEN_HEADER]: `tok-${id}` });
const pairRequired = { error: CHIEF_ERR.pairRequired, userAuth: "log" };

const prItem: NewItem = {
  agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "app-shop", area: "app-shop", kind: "pr",
  title: "Merge me", body: "b", blocking: false, pr: { url: PR_URL, number: 12, checks: "success", mergeable: "MERGEABLE" },
};
const question: NewItem = { ...prItem, kind: "question", title: "How?", blocking: true, pr: undefined } as NewItem;

let root: string;
let h: Harness;
let app: FastifyInstance;
let userHdr: H;
let gh: { state: string; draft: boolean; mergeable: string; failed: number; pending: number; mergeFails: string | null; mergedLate: number;
  url: string; number: number; headSha: string };
let merges: { repoPath: string; pr: number; method: MergeMethod; headSha: string }[];
let reads: number;
let prChanges: number;
let rule: string;
let mergeGate: Promise<void> | null;
// A branch ticket: the console repo (a temp git repo with no remote), each local merge, and a
// wait the spy holds a merge on.
let repo: string;
let localMerges: { repoPath: string; branch: string; base: string; head: string }[];
let localGate: Promise<void> | null;
// The text of `git --version` the local merge gets (null: the server's own git).
let gitVersion: string | null;
// Fields a test changes in an agent record the stub store gives (a branch ticket's agent).
let recOver: Record<string, Partial<AgentRecord>>;

const facts = (): PrMergeFacts => ({
  number: gh.number, url: gh.url, state: gh.state, draft: gh.draft, mergeable: gh.mergeable, base: "main",
  head: "agent/a1", headSha: gh.headSha, title: "Merge me (GitHub title)",
  checks: { total: 3, passed: 3 - gh.failed - gh.pending, failed: gh.failed, pending: gh.pending,
    rollup: gh.failed ? "failure" : gh.pending ? "pending" : "success" },
});

// `ghRunner`: the merge is the real gh/actions.ts mergePullRequest over this fake gh runner.
// `local`: the agent a1 works in a real temp repo (`repo`), and the merge gate reads it with git.
async function build(o: { misconfigured?: string | null; ghRunner?: GhRunner; local?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), "chief-queue-merge-"));
  h = harness(root, () => NOW);
  const devices = new DeviceStore(join(root, "user-devices.json"));
  userHdr = { [USER_HEADER]: await devices.add("laptop") };
  repo = join(root, "ws", "my-project");
  localMerges = []; localGate = null; gitVersion = null; recOver = {};
  if (o.local) makeRepo();
  const agents = { load: async (id: string) => {
    const r = o.local && id === "a1" ? { ...RECORDS.a1, repo } : RECORDS[id];
    return r ? { ...r, ...recOver[id] } : null;
  } };
  const gate = makeGate({ misconfigured: o.misconfigured ?? null, userAuth: "log", deps: { devices, agents } });
  gh = { state: "OPEN", draft: false, mergeable: "MERGEABLE", failed: 0, pending: 0, mergeFails: null, mergedLate: 0, url: PR_URL, number: 12, headSha: HEAD };
  merges = []; reads = 0; prChanges = 0; mergeGate = null;
  const listRepos = async () => [{ name: "app-shop", slug: "o/app-shop", path: "/ws/app-shop" }];
  // The state "I merged it" reads (prgate.ts): MERGED once the merge spy ran, `mergedLate` reads after it.
  const prStatus = async () => {
    let prState = gh.state;
    if (prState === "MERGED" && gh.mergedLate > 0) { gh.mergedLate--; prState = "OPEN"; }
    return { prState, mergeable: gh.mergeable, reviewDecision: "", url: PR_URL, checks: facts().checks };
  };
  const actions = new QueueActions({
    store: h.store, rules: h.rules, decisions: h.decisions, agents, deliverer: h.kicker, inbox: { cancel: () => "absent" },
    audit: h.audit, undoMs: UNDO_MS, now: () => NOW, log: h.log,
    mergeState: (it) => prMergeState({ agents, workspaceDir: "/ws", listRepos, prStatus, isAncestor: o.local ? gitIsAncestor : async () => false }, it),
  });
  // The master's `answer --auto` with a real active rule: it must never reach a merge.
  const autoAnswer = new AutoAnswer({
    store: h.store, rules: h.rules, agents, audit: h.audit, deliverer: h.kicker, mode: () => "weak", threshold: 0.5, undoMs: UNDO_MS,
    now: () => NOW, log: h.log,
  });
  rule = (await h.rules.add({ text: "always merge the PR", state: "active", kind: "decision", source: { origin: "panel" },
    scope: { area: "app-shop", repo: "app-shop", audience: "all" } })).rule.id;
  await h.rules.confirm(rule, { via: "telegram" });
  const merge = new QueueMerge({
    store: h.store, workspaceDir: "/ws", listRepos,
    facts: async () => { reads++; return facts(); },
    merge: async (repoPath, pr, method, headSha): Promise<GhWriteResult> => {
      merges.push({ repoPath, pr, method, headSha });
      if (o.ghRunner) return mergePullRequest(o.ghRunner, repoPath, pr, method, headSha, { log: h.log });
      if (mergeGate) await mergeGate;
      if (gh.mergeFails) return { ok: false, status: 405, error: gh.mergeFails, kind: "unknown" };
      gh.state = "MERGED";
      return { ok: true };
    },
    closeMerged: (id) => actions.answerUser(id, { value: "approve" }, "tab"),
    onPrChange: () => { prChanges++; },
    local: {
      agent: agents.load, view: localBranchView,
      merge: async (repoPath, m) => {
        localMerges.push({ repoPath, ...m });
        if (localGate) await localGate;
        const v = gitVersion;
        return mergeLocalBranch(repoPath, m, v === null ? {} : { gitVersion: async () => v });
      },
    },
    retryMs: 1, log: h.log, now: () => NOW,
  });
  app = Fastify();
  registerQueueApi(app, {
    gate, undoMs: UNDO_MS, store: h.store, actions, autoAnswer, merge,
    add: async () => { throw new Error("no add in these tests"); },
    events: { addQueue: async () => {} }, agents, weekMetrics: async () => ({ decisions: 0, corrections: 0 }),
    hardened: () => false, prWatch: { refreshSoon: () => {} }, previewEnabled: false, now: () => NOW, log: h.log,
  });
}
beforeEach(async () => { await build(); });
afterEach(async () => { await app.close(); rmSync(root, { recursive: true, force: true }); });

const post = (url: string, headers: H, payload: unknown = {}) => app.inject({ method: "POST", url, headers, payload: payload as object });
const get = (url: string, headers: H) => app.inject({ method: "GET", url, headers });
const item = async (id: string): Promise<QueueItem> => (await h.store.get(id))!;
const addPr = async (o: Partial<NewItem> = {}): Promise<string> => (await h.store.add({ ...prItem, ...o })).id;

describe("POST /api/queue/:id/merge: the user merges from the ticket", () => {
  it("merges with the chosen method, then closes the ticket as \"I merged it\" does", async () => {
    const id = await addPr();
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "rebase" });
    expect(r.statusCode).toBe(200);
    // The head the user saw goes to GitHub (--match-head-commit, gh/actions.ts mergeArgs).
    expect(merges).toEqual([{ repoPath: "/ws/app-shop", pr: 12, method: "rebase", headSha: HEAD }]);
    const closed = await item(id);
    expect(r.json()).toEqual({ merged: true, item: closed });
    // The same result as "I merged it": withdrawn as merged, the merged notice pending, a kick,
    // and the user's decision line.
    expect(closed).toMatchObject({ status: "withdrawn", lastError: "merged" });
    expect(isMergedNotice(closed)).toBe(true);
    expect(h.kicks).toEqual([id]);
    expect(await lines(h)).toEqual([expect.objectContaining({ itemId: id, by: "user", via: "queue-tab", value: "approve", prUrl: PR_URL })]);
    expect(prChanges).toBe(1);
    expect(h.logs.some((l) => l.includes(`${id}: PR #12 merged (rebase, head a1b2c3d) from the ticket by device laptop`))).toBe(true);
  });

  it("reads the PR fresh at press time, not the ticket's pills", async () => {
    const id = await addPr(); // the pills say: checks pass, mergeable
    gh.mergeable = "CONFLICTING";
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "blocked", error: "PR #12 has conflicts with main. Fix them first.", blocked: { why: "conflicts" } });
    expect(reads).toBe(1);
    expect(merges).toEqual([]);
    // The pills take the fresh read; the ticket stays open.
    expect((await item(id)).pr).toMatchObject({ mergeable: "CONFLICTING" });
    expect((await item(id)).status).toBe("open");
  });

  it.each([
    ["a draft", () => { gh.draft = true; }, "draft", "PR #12 is a draft. Mark it ready on GitHub first."],
    ["already merged", () => { gh.state = "MERGED"; }, "merged", "PR #12 is already merged."],
    ["closed", () => { gh.state = "CLOSED"; }, "closed", "PR #12 is closed."],
    ["a conflict check that is not done", () => { gh.mergeable = "UNKNOWN"; }, "unknown", "GitHub has not finished its conflict check. Try again in a moment."],
  ])("refuses %s: 409 with the reason, no merge", async (_n, arrange, why, text) => {
    const id = await addPr();
    arrange();
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash", checks: "accept" });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "blocked", error: text, blocked: { why, text } });
    expect(merges).toEqual([]);
  });

  it("asks first while checks fail or run; with checks: accept it merges", async () => {
    const id = await addPr();
    gh.failed = 1;
    const ask = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(ask.statusCode).toBe(409);
    expect(ask.json()).toMatchObject({ reason: "checks", error: "Checks: 1 failing.", checks: "Checks: 1 failing." });
    expect(merges).toEqual([]);
    expect((await item(id)).pr).toMatchObject({ checks: "failure" });
    const yes = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash", checks: "accept" });
    expect(yes.statusCode).toBe(200);
    expect(merges).toHaveLength(1);
  });

  it("a GitHub refusal: its text, the ticket stays open, no decision line, no kick", async () => {
    const id = await addPr();
    gh.mergeFails = "GraphQL: Pull request Repository rule violations found (mergePullRequest)";
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(r.statusCode).toBe(405);
    expect(r.json()).toMatchObject({ reason: "github", error: gh.mergeFails });
    expect((await item(id)).status).toBe("open");
    expect(await lines(h)).toEqual([]);
    expect(h.kicks).toEqual([]);
    expect(prChanges).toBe(0);
  });

  // The set-up card's Merge (components/setup/FirstPrStep.tsx) is this button and this route: the
  // ticket ends as a merge in the Queue ends it, and the set-up's step "Merge the first PR" passes.
  it("a merge from the set-up card: the ticket leaves the Queue closed as merged, and the set-up step reads it", async () => {
    const id = await addPr();
    // The set-up's probes read the list once per check, so each check makes its own.
    const mergedCount = () => consoleProbes({ env: {}, agents: { list: async () => [], exists: async () => true },
      chief: { problem: null, devices: { list: async () => [] }, queue: h.store }, bot: async () => ({ ok: false }) } as never).merged();
    expect(await mergedCount()).toEqual({ count: 0 });
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(r.statusCode).toBe(200);
    const closed = await item(id);
    expect(closed).toMatchObject({ status: "withdrawn", lastError: "merged" });
    expect(ticketState(closed)).toBe("merged");
    // No stale ticket: the Queue's list has it no more, and the card offers it no more.
    const live = (await get("/api/queue", userHdr)).json() as { items: QueueItem[] };
    expect(live.items.map((i) => i.id)).not.toContain(id);
    expect(otherOpen(await h.store.list(), null)).toBeNull();
    expect(await mergedCount()).toEqual({ count: 1 });
    // The view of the first agent (here: the ticket's own agent) says merged.
    const first = new FirstAgent({
      file: join(root, "setup", "first-agent.json"), agents: { load: async (a) => RECORDS[a] ?? null }, repos: async () => [{ name: "app-shop", path: "/ws/app-shop" }],
      spawn: async () => ({ ok: true, id: "a1" }), tickets: () => h.store.list(), changed: () => {}, now: () => NOW, log: () => {},
    });
    expect(await first.start()).toMatchObject({ ok: true });
    expect((await first.view()).ticket).toEqual({ id, state: "merged" });
    // A second press (a stale card in another tab) merges nothing.
    const again = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(again.statusCode).not.toBe(200);
    expect(merges).toHaveLength(1);
  });

  it("GitHub shows the merge a moment late: one retry closes the ticket", async () => {
    const id = await addPr();
    gh.mergedLate = 1;
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(r.statusCode).toBe(200);
    expect(r.json().item).toMatchObject({ status: "withdrawn", lastError: "merged" });
  });

  it("GitHub still shows it open after the retry: 200 merged, the ticket waits for PrWatch", async () => {
    const id = await addPr();
    gh.mergedLate = 5;
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ merged: true, item: { id, status: "open" } });
    expect(prChanges).toBe(1);
  });

  it("one merge per ticket at a time", async () => {
    const id = await addPr();
    let release!: () => void;
    mergeGate = new Promise((r) => { release = r; });
    const first = post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    while (merges.length === 0) await new Promise((r) => setImmediate(r));
    const second = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ reason: "running" });
    release();
    expect((await first).statusCode).toBe(200);
    expect(merges).toHaveLength(1);
  });

  it("refuses a bad body, a ticket that is not a GitHub pr, a closed ticket and an unknown id", async () => {
    const id = await addPr();
    expect((await post(`/api/queue/${id}/merge`, userHdr, {})).statusCode).toBe(400);
    expect((await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "fast-forward" })).statusCode).toBe(400);
    expect((await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash", checks: "yes" })).statusCode).toBe(400);
    const q = (await h.store.add(question)).id;
    expect((await post(`/api/queue/${q}/merge`, userHdr, { head: HEAD, method: "squash" })).statusCode).toBe(400);
    const local = await addPr({ pr: { local: { repo: "app-shop", branch: "agent/a1", aheadAtAdd: true } } });
    expect((await post(`/api/queue/${local}/merge`, userHdr, { head: HEAD, method: "squash" })).statusCode).toBe(400);
    await h.store.withItem(id, async () => { await h.store.write({ ...(await item(id)), status: "withdrawn", lastError: "closed" }); });
    const closed = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    expect(closed.statusCode).toBe(409);
    expect(closed.json()).toMatchObject({ reason: "closed" });
    expect((await post("/api/queue/q00000000/merge", userHdr, { head: HEAD, method: "squash" })).statusCode).toBe(404);
    expect(merges).toEqual([]);
    expect(reads).toBe(0);
  });
});

// GitHub's GraphQL API fails (2026-11-25), its REST API works: the real merge function over a
// fake gh. GraphQL: gh's merge. REST: a read of the PR (`gh api repos/{owner}/{repo}/pulls/N`)
// and the merge (PUT .../merge).
describe("the merge when GitHub's GraphQL API fails", () => {
  const DOWN = "GraphQL: Something went wrong while executing your query on 2026-11-25T16:11:50Z. Please include `9CC2:35A6B9:AA29EA7:FB4B23F:6B0708C6` when reporting this issue.";
  const NOTE = "GitHub's GraphQL API failed. The merge went through GitHub's REST API.";
  let calls: string[][];
  let putFails: string | null;
  const runner: GhRunner = async (args) => {
    calls.push(args);
    if (args[0] === "pr") throw new GhError("unknown", DOWN);
    if (args.includes("PUT")) {
      if (putFails) throw new GhError("unknown", putFails);
      gh.state = "MERGED";
      return JSON.stringify({ sha: "9".repeat(40), merged: true, message: "Pull Request successfully merged" });
    }
    const merged = gh.state === "MERGED";
    return JSON.stringify({ number: gh.number, state: merged ? "closed" : "open", merged, head: { sha: gh.headSha }, merge_commit_sha: "9".repeat(40) });
  };
  beforeEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    calls = []; putFails = null;
    await build({ ghRunner: runner });
  });

  it("the REST merge takes the method and the head the user saw; the answer and the closed ticket keep the note", async () => {
    const id = await addPr();
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "rebase" });
    expect(r.statusCode).toBe(200);
    expect(calls.at(-1)).toEqual(mergeRestArgs(12, "rebase", HEAD));
    const closed = await item(id);
    expect(closed).toMatchObject({ status: "withdrawn", lastError: "merged", mergeNote: { text: NOTE, at: NOW } });
    expect(r.json()).toEqual({ merged: true, item: closed, note: NOTE });
    // A later read of the ticket (GET /api/queue/:id) still has it.
    expect((await get(`/api/queue/${id}`, userHdr)).json()).toMatchObject({ mergeNote: { text: NOTE } });
    expect(h.logs.filter((l) => l.includes("merged through GitHub's REST API"))).toHaveLength(1);
    expect(prChanges).toBe(1);
  });

  it("the REST merge fails too: both errors in the answer and the log, the ticket stays open with no note", async () => {
    putFails = "gh: Pull Request is not mergeable (HTTP 405)";
    const id = await addPr();
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" });
    const both = `GitHub's GraphQL API failed: ${DOWN} Then the merge through GitHub's REST API failed too: ${putFails}`;
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ reason: "github", error: both });
    expect(h.logs.some((l) => l.includes(`${id}: merge of PR #12 failed: ${both}`))).toBe(true);
    const open = await item(id);
    expect(open.status).toBe("open");
    expect(open.mergeNote).toBeUndefined();
    expect(prChanges).toBe(0);
  });

  it("the agent roles still get 403 and gh is not called", async () => {
    const id = await addPr();
    for (const hdr of [agentHdr("a1"), agentHdr(FLEET_MASTER_ID), agentHdr("lead-app"), {}]) {
      const p = await post(`/api/queue/${id}/merge`, hdr, { head: HEAD, method: "squash", checks: "accept" });
      expect(p.statusCode).toBe(403);
    }
    expect(calls).toEqual([]);
    expect(merges).toEqual([]);
  });
});

// The merge binds to what the user saw (an agent wrote the ticket and its PR url).
describe("the merge binds to the PR and the head commit the confirm showed", () => {
  it.each([
    ["another repo", () => { gh.url = "https://github.com/o/other/pull/12"; }, "o/other#12"],
    ["another number", () => { gh.url = "https://github.com/o/app-shop/pull/13"; gh.number = 13; }, "o/app-shop#13"],
    ["a url that is not a PR", () => { gh.url = ""; }, "another PR"],
  ])("GitHub gives %s: GET and POST refuse with reason mismatch, nothing merges", async (_n, arrange, got) => {
    const id = await addPr();
    arrange();
    const g = await get(`/api/queue/${id}/merge`, userHdr);
    expect(g.statusCode).toBe(409);
    expect(g.json()).toEqual({ reason: "mismatch", error: `GitHub gives ${got} for this ticket's o/app-shop#12. Merge is off.` });
    const p = await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash", checks: "accept" });
    expect(p.statusCode).toBe(409);
    expect(p.json()).toMatchObject({ reason: "mismatch" });
    expect(merges).toEqual([]);
    // The pills are not touched by a read of another PR.
    expect((await item(id)).pr).toMatchObject({ checks: "success", mergeable: "MERGEABLE" });
  });

  it("the same PR with other letter case is the same PR", async () => {
    const id = await addPr();
    gh.url = "https://github.com/O/App-shop/pull/12";
    expect((await get(`/api/queue/${id}/merge`, userHdr)).statusCode).toBe(200);
    expect((await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" })).statusCode).toBe(200);
  });

  it("new commits since the confirm: 409 moved with the fresh facts, nothing merges", async () => {
    const id = await addPr();
    const seen = (await get(`/api/queue/${id}/merge`, userHdr)).json().facts.headSha;
    expect(seen).toBe(HEAD);
    gh.headSha = "f".repeat(40); // a push lands
    const r = await post(`/api/queue/${id}/merge`, userHdr, { head: seen, method: "squash", checks: "accept" });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "moved", error: "New commits since you opened this. Look again.", facts: { headSha: "f".repeat(40) } });
    expect(merges).toEqual([]);
    // Looked again: the new head merges.
    expect((await post(`/api/queue/${id}/merge`, userHdr, { head: "F".repeat(40), method: "squash" })).statusCode).toBe(200);
    expect(merges).toEqual([expect.objectContaining({ headSha: "f".repeat(40) })]);
  });

  it("a POST without the head commit, or with one that is not 40 hex, is refused before any read", async () => {
    const id = await addPr();
    for (const head of [undefined, "", "a1b2c3d", "z".repeat(40), 7]) {
      const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "squash", ...(head === undefined ? {} : { head }) });
      expect(r.statusCode).toBe(400);
    }
    expect(reads).toBe(0);
    expect(merges).toEqual([]);
  });
});

describe("GET /api/queue/:id/merge: the facts of the confirm step", () => {
  it("gives the fresh facts, the reason it cannot merge and the checks ask", async () => {
    const id = await addPr();
    const ok = await get(`/api/queue/${id}/merge`, userHdr);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ facts: facts(), blocked: null, checks: null });
    gh.pending = 2;
    expect((await get(`/api/queue/${id}/merge`, userHdr)).json()).toMatchObject({ blocked: null, checks: "Checks: 2 still running." });
    expect((await item(id)).pr).toMatchObject({ checks: "pending" });
    gh.draft = true;
    expect((await get(`/api/queue/${id}/merge`, userHdr)).json()).toMatchObject({ blocked: { why: "draft" } });
    expect(merges).toEqual([]);
  });
});

// The hard rule (as the Deploy button's): only a USER caller, a paired device's token. Every
// other caller gets 403 pair-required, and neither gh read nor merge runs.
describe("who may merge", () => {
  const callers: [string, () => H][] = [
    ["no headers (a loopback request, the cookie session)", () => ({})],
    ["a user token that does not verify", () => ({ [USER_HEADER]: "not-a-token" })],
    ["the ticket's own agent", () => agentHdr("a1")],
    ["the fleet master", () => agentHdr(FLEET_MASTER_ID)],
    ["a lead", () => agentHdr("lead-app")],
    ["an agent that also sends a valid user token", () => ({ ...agentHdr("a1"), ...userHdr })],
    ["the master that also sends a valid user token", () => ({ ...agentHdr(FLEET_MASTER_ID), ...userHdr })],
    ["an agent header with a wrong token", () => ({ [AGENT_HEADER]: "a1", [AGENT_TOKEN_HEADER]: "nope" })],
  ];
  it.each(callers)("%s: POST and GET get 403 pair-required, nothing is read or merged", async (_n, hdr) => {
    const id = await addPr();
    const p = await post(`/api/queue/${id}/merge`, hdr(), { head: HEAD, method: "squash", checks: "accept" });
    expect(p.statusCode).toBe(403);
    expect(p.json()).toEqual(pairRequired);
    const g = await get(`/api/queue/${id}/merge`, hdr());
    expect(g.statusCode).toBe(403);
    expect(g.json()).toEqual(pairRequired);
    expect(reads).toBe(0);
    expect(merges).toEqual([]);
    expect((await item(id)).status).toBe("open");
  });

  it("a misconfigured core answers 503 before any caller lookup", async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    await build({ misconfigured: "bad mode" });
    const id = await addPr();
    expect((await post(`/api/queue/${id}/merge`, userHdr, { head: HEAD, method: "squash" })).statusCode).toBe(503);
    expect(merges).toEqual([]);
  });

  // No other queue route reaches a merge, whatever the caller and the body: an `answer` with any
  // value (also the user's own approve), an auto answer by an active rule, a recommendation, an
  // undo, a snooze, a withdraw, a delivery action.
  it("no other queue route merges, for any caller and any body", async () => {
    const bodies = (id: string): unknown[] => [
      { value: "merge" }, { value: "approve" }, { value: "approve", method: "squash", checks: "accept" },
      { value: "merge", text: "squash it" }, { value: "approve", auto: true, ruleIds: [rule], confidence: 0.99 },
      { value: "merge", auto: true, ruleIds: [rule], confidence: 0.99 },
      { value: "approve", why: "rule says merge", ruleIds: [rule] }, { minutes: 5 }, { action: "resend", slot: "answer", id },
    ];
    const who: H[] = [{}, userHdr, agentHdr("a1"), agentHdr(FLEET_MASTER_ID), agentHdr("lead-app")];
    const routes = ["answer", "recommend", "undo", "snooze", "withdraw", "delivery"];
    const id = await addPr();
    for (const route of routes) {
      for (const hdr of who) {
        for (const body of bodies(id)) {
          const r = await post(`/api/queue/${id}/${route}`, hdr, body);
          expect(r.statusCode).toBeLessThan(500);
        }
      }
    }
    expect(merges).toEqual([]);
    expect(reads).toBe(0);
  });
});

// A branch ticket: the agent committed on its branch in a repo with no remote, and `agents pr`
// gave the ticket (add.ts: pr.local). The Merge button merges the branch into its base in the
// console repo (the user's repo folder), with the same two routes and the same USER-only gate.
const BRANCH = "agent/a1";
const CONFLICT = "This branch does not merge cleanly into main. Ask your helper to merge the newer main into its branch first.";
const branchItem: NewItem = { ...prItem, title: "Branch agent/a1", pr: { local: { repo: "my-project", branch: BRANCH, aheadAtAdd: true } } };
// The test's own git in the console repo (never the code under test).
const g = (...a: string[]): string => execFileSync("git", a, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
// One commit of `path` on `branch`; the folder is back on main after it.
function commitOn(branch: string, path: string, text: string): string {
  g("checkout", "-q", branch);
  writeFileSync(join(repo, path), text);
  g("add", "--", path);
  g("commit", "-q", "-m", `${branch}: ${path}`);
  const c = g("rev-parse", "HEAD");
  g("checkout", "-q", "main");
  return c;
}
// main with one commit, and the branch agent/a1 one commit ahead of it (it adds b.txt).
function makeRepo(): void {
  mkdirSync(repo, { recursive: true });
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "1\n2\n3\n");
  g("add", "a.txt");
  g("commit", "-q", "-m", "c0");
  g("branch", BRANCH);
  commitOn(BRANCH, "b.txt", "work\n");
}
const at = (ref: string): string => g("rev-parse", ref);
const addBranch = async (o: Partial<NewItem> = {}): Promise<string> => (await h.store.add({ ...branchItem, ...o })).id;

describe("a branch ticket: the merge into its base in the console repo", () => {
  beforeEach(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
    await build({ local: true });
  });

  it("view of a branch ticket gives the branch facts", async () => {
    const id = await addBranch();
    const head = at(BRANCH);
    const r = await get(`/api/queue/${id}/merge`, userHdr);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ local: { branch: BRANCH, base: "main", head, ahead: 1, behind: 0, merged: false }, blocked: null, checks: null });
    // main moves on: the branch is behind it too, and it still merges.
    commitOn("main", "c.txt", "main\n");
    expect((await get(`/api/queue/${id}/merge`, userHdr)).json()).toMatchObject({ local: { head, ahead: 1, behind: 1, merged: false }, blocked: null });
    // The user merged it by hand: already in main.
    g("merge", "-q", "--no-edit", BRANCH);
    expect((await get(`/api/queue/${id}/merge`, userHdr)).json()).toMatchObject({
      local: { head, ahead: 0, merged: true }, blocked: { why: "merged", text: "Branch agent/a1 is already in main." },
    });
    // The branch is gone from the repo folder.
    g("branch", "-q", "-D", BRANCH);
    expect((await get(`/api/queue/${id}/merge`, userHdr)).json()).toEqual({
      local: { branch: BRANCH, base: "main", head: null, ahead: 0, behind: 0, merged: false },
      blocked: { why: "state", text: "The branch agent/a1 is not in your repo folder." }, checks: null,
    });
    // No gh read, no merge, and the ticket stays open.
    expect(reads).toBe(0);
    expect(localMerges).toEqual([]);
    expect((await item(id)).status).toBe("open");
  });

  it("an agent record with no repo: GET gives the state block, POST 409 state, nothing merged", async () => {
    const text = "The branch agent/a1 is not in your repo folder.";
    for (const agentId of ["gone", FLEET_MASTER_ID]) {
      const id = await addBranch({ agentId });
      const v = await get(`/api/queue/${id}/merge`, userHdr);
      expect(v.statusCode).toBe(200);
      expect(v.json()).toMatchObject({ local: { branch: BRANCH, head: null }, blocked: { why: "state", text }, checks: null });
      const p = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: at(BRANCH) });
      expect(p.statusCode).toBe(409);
      expect(p.json()).toMatchObject({ reason: "state", error: text, item: { id, status: "open" } });
    }
    expect(localMerges).toEqual([]);
  });

  it("a ticket that names a branch that is not its agent's: GET 409, POST 409, nothing merged", async () => {
    // A second branch in the same repo folder, ahead of main: it would merge if the name were free.
    g("branch", "agent/other", "main");
    const other = commitOn("agent/other", "o.txt", "other\n");
    const main = at("main");
    const refused = { error: BRANCH_NOT_OWN, reason: "mismatch" };
    const named = await addBranch({ pr: { local: { repo: "my-project", branch: "agent/other", aheadAtAdd: true } } });
    // The agent's record now gives another branch (it changed after the add).
    const moved = await addBranch();
    for (const [id, over] of [[named, {}], [moved, { branch: "agent/other" }]] as [string, Partial<AgentRecord>][]) {
      recOver.a1 = over;
      const v = await get(`/api/queue/${id}/merge`, userHdr);
      expect(v.statusCode).toBe(409);
      expect(v.json()).toMatchObject({ ...refused, item: { id, status: "open" } });
      for (const head of [other, at(BRANCH)]) {
        const p = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
        expect(p.statusCode).toBe(409);
        expect(p.json()).toMatchObject({ ...refused, item: { id, status: "open" } });
      }
    }
    // The agent record with no branch: the same refusal.
    recOver.a1 = { branch: "" };
    expect((await post(`/api/queue/${moved}/merge`, userHdr, { method: "merge", head: at(BRANCH) })).json()).toMatchObject(refused);
    expect(localMerges).toEqual([]);
    expect(at("main")).toBe(main);
    expect(g("status", "--porcelain")).toBe("");
    expect(prChanges).toBe(0);
  });

  it("a lead's ticket for its worker's branch (the lead record has no repo): a hand merge, no press", async () => {
    recOver["lead-app"] = { repo: "", worktree: join(root, "lead-home"), branch: "", baseBranch: "" };
    const id = await addBranch({ agentId: "lead-app", createdBy: { agentId: "lead-app", kind: "lead" } });
    const text = "The branch agent/a1 is not in your repo folder.";
    const v = await get(`/api/queue/${id}/merge`, userHdr);
    expect(v.statusCode).toBe(200);
    expect(v.json()).toEqual({ local: { branch: BRANCH, base: "", head: null, ahead: 0, behind: 0, merged: false }, blocked: { why: "state", text }, checks: null });
    const p = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: at(BRANCH) });
    expect(p.statusCode).toBe(409);
    expect(p.json()).toMatchObject({ reason: "state", error: text, item: { id, status: "open" } });
    expect(localMerges).toEqual([]);
  });

  it("merge binds the head: another head → moved, nothing merged", async () => {
    const id = await addBranch();
    const seen = (await get(`/api/queue/${id}/merge`, userHdr)).json().local.head as string;
    // The helper commits again on its branch after the confirm.
    const newer = commitOn(BRANCH, "b2.txt", "more\n");
    const main = at("main");
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: seen });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "moved", error: "New commits since you opened this. Look again.", item: { id, status: "open" } });
    expect(localMerges).toEqual([{ repoPath: repo, branch: BRANCH, base: "main", head: seen }]);
    expect(at("main")).toBe(main);
    expect(g("status", "--porcelain")).toBe("");
    expect(prChanges).toBe(0);
    // Looked again: the new head merges (the commit id, not the branch name).
    const ok = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: newer.toUpperCase() });
    expect(ok.statusCode).toBe(200);
    expect(at("main")).toBe(newer);
  });

  it("two presses at once: one merge, the other 409 running", async () => {
    const id = await addBranch();
    const head = at(BRANCH);
    let release!: () => void;
    localGate = new Promise((r) => { release = r; });
    const first = post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    while (localMerges.length === 0) await new Promise((r) => setImmediate(r));
    const second = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ reason: "running" });
    release();
    expect((await first).statusCode).toBe(200);
    expect(localMerges).toHaveLength(1);
    expect(at("main")).toBe(head);
  });

  it("merge ok closes the ticket through closeMerged", async () => {
    const id = await addBranch();
    const head = at(BRANCH);
    // main moved on: a true merge commit, with the branch's commit as its second parent.
    const main = commitOn("main", "c.txt", "main\n");
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(r.statusCode).toBe(200);
    expect(at("main^1")).toBe(main);
    expect(at("main^2")).toBe(head);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("work\n");
    expect(g("status", "--porcelain")).toBe("");
    // The close of "I merged it" (closeMerged): withdrawn as merged, the merged notice pending, a
    // kick, and the user's decision line (PrWatch's close writes no decision line).
    const closed = await item(id);
    expect(r.json()).toEqual({ merged: true, item: closed });
    expect(closed).toMatchObject({ status: "withdrawn", lastError: "merged" });
    expect(isMergedNotice(closed)).toBe(true);
    expect(h.kicks).toEqual([id]);
    expect(await lines(h)).toEqual([expect.objectContaining({ itemId: id, by: "user", via: "queue-tab", value: "approve" })]);
    expect(prChanges).toBe(1);
    expect(h.logs.some((l) => l.includes(`${id}: branch agent/a1 merged into main (head ${head.slice(0, 7)}) from the ticket by device laptop`))).toBe(true);
    // A second press (a stale confirm in another tab) merges nothing.
    const again = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ reason: "closed" });
    expect(localMerges).toHaveLength(1);
  });

  it("conflict: 409 conflict, the ticket stays open", async () => {
    const id = await addBranch();
    const head = commitOn(BRANCH, "a.txt", "branch\n2\n3\n");
    const main = commitOn("main", "a.txt", "main\n2\n3\n");
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "conflict", error: CONFLICT, item: { id, status: "open" } });
    // The folder is as before: main where it was, no merge in progress, no change.
    expect(at("main")).toBe(main);
    expect(g("status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("main\n2\n3\n");
    expect((await item(id)).status).toBe("open");
    expect(h.kicks).toEqual([]);
    expect(await lines(h)).toEqual([]);
    expect(prChanges).toBe(0);
  });

  it("a folder with changes that are not committed: 409 dirty, the change stays", async () => {
    const id = await addBranch();
    writeFileSync(join(repo, "a.txt"), "edit\n");
    const main = at("main");
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: at(BRANCH) });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ reason: "dirty", error: "Your repo folder has changes that are not committed. Commit them or remove them, then merge." });
    expect(at("main")).toBe(main);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("edit\n");
    expect((await item(id)).status).toBe("open");
  });

  it("method squash on a branch ticket: 400", async () => {
    const id = await addBranch();
    const head = at(BRANCH);
    for (const body of [{ method: "squash", head }, { method: "rebase", head }, { method: "Merge", head }, { head }]) {
      const r = await post(`/api/queue/${id}/merge`, userHdr, body);
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: "method must be merge for a branch" });
    }
    for (const bad of [undefined, "", head.slice(0, 7), "z".repeat(40)]) {
      const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", ...(bad === undefined ? {} : { head: bad }) });
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ error: "head must be the 40-hex head commit the confirm showed" });
    }
    expect(localMerges).toEqual([]);
    expect(at("main")).not.toBe(head);
  });

  it("a throw: GET 500 read, POST 500 failed, fixed lines with no git text, the ticket stays open", async () => {
    // A branch name git refuses (the agent store and add.ts never give one): localrepo.ts throws.
    recOver.a1 = { branch: "bad..name" };
    const id = await addBranch({ pr: { local: { repo: "my-project", branch: "bad..name", aheadAtAdd: true } } });
    const v = await get(`/api/queue/${id}/merge`, userHdr);
    expect(v.statusCode).toBe(500);
    expect(v.json()).toEqual({ error: "Your server could not read the branch bad..name. Try again.", reason: "read" });
    const p = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head: at(BRANCH) });
    expect(p.statusCode).toBe(500);
    expect(p.json()).toMatchObject({ error: "The merge did not work. Your repo folder is as before.", reason: "failed", item: { id, status: "open" } });
    expect(h.logs.some((l) => l.includes(`${id}: read of branch bad..name failed: `))).toBe(true);
    expect(h.logs.some((l) => l.includes(`${id}: merge of branch bad..name failed: invalid branch name`))).toBe(true);
  });

  it("git merge fails (a required filter of the user fails): 409 failed, a fixed line with no git text, git's text in the log", async () => {
    const id = await addBranch();
    const head = commitOn(BRANCH, "z.txt", "z\n");
    commitOn("main", ".gitattributes", "z.txt filter=req\n");
    g("config", "filter.req.smudge", "sh -c 'echo the-filter-said-no >&2; exit 1'");
    g("config", "filter.req.required", "true");
    const main = at("main");
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ error: "The merge did not work. Your repo folder is as before.", reason: "failed", item: { id, status: "open" } });
    expect(JSON.stringify(r.json())).not.toMatch(/filter|the-filter-said-no|error:|fatal:/);
    expect(h.logs.some((l) => l.includes(`${id}: merge of branch ${BRANCH} failed: `) && l.includes("the-filter-said-no"))).toBe(true);
    expect(at("main")).toBe(main);
    expect(g("status", "--porcelain")).toBe("");
    expect((await item(id)).status).toBe("open");
  });

  it("a git older than 2.38: 409 with the fixed line, nothing merged, the ticket stays open", async () => {
    const id = await addBranch();
    const head = commitOn(BRANCH, "z.txt", "z\n");
    const main = at("main");
    gitVersion = "git version 2.34.1";
    const r = await post(`/api/queue/${id}/merge`, userHdr, { method: "merge", head });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({
      error: "Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.", reason: "failed", item: { id, status: "open" },
    });
    expect(at("main")).toBe(main);
    expect(g("status", "--porcelain")).toBe("");
    expect(h.logs.some((l) => l.includes(`${id}: merge of branch ${BRANCH} failed: git is older than 2.38`))).toBe(true);
  });

  it("only a paired device: the agent roles and no headers get 403, nothing is read or merged", async () => {
    const id = await addBranch();
    for (const hdr of [agentHdr("a1"), agentHdr(FLEET_MASTER_ID), agentHdr("lead-app"), { ...agentHdr("a1"), ...userHdr }, {}]) {
      expect((await post(`/api/queue/${id}/merge`, hdr, { method: "merge", head: at(BRANCH) })).statusCode).toBe(403);
      expect((await get(`/api/queue/${id}/merge`, hdr)).statusCode).toBe(403);
    }
    expect(localMerges).toEqual([]);
    expect((await item(id)).status).toBe("open");
  });
});

describe("mergeBlock and checksAsk", () => {
  const f = { number: 465, state: "OPEN", draft: false, mergeable: "MERGEABLE", base: "main" };
  it("no block for an open, ready, mergeable PR", () => { expect(mergeBlock(f)).toBeNull(); });
  it("names the state GitHub gives when it is none of the known ones", () => {
    expect(mergeBlock({ ...f, state: "LOCKED" })).toEqual({ why: "state", text: 'GitHub gives PR #465 the state "LOCKED".' });
  });
  it("the checks ask", () => {
    expect(checksAsk({ failed: 0, pending: 0 })).toBeNull();
    expect(checksAsk({ failed: 1, pending: 0 })).toBe("Checks: 1 failing.");
    expect(checksAsk({ failed: 2, pending: 1 })).toBe("Checks: 2 failing, 1 running.");
    expect(checksAsk({ failed: 0, pending: 3 })).toBe("Checks: 3 still running.");
  });
});
