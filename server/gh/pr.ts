// server/gh/pr.ts
//
// Push an agent's branch and open a PR from it (PR-first integration). The gh
// token lives only in this server process. With the chief gate: the paired user for
// any agent, or an agent (or lead) for itself only; never the master, the Coordinator,
// a cron task or a request with no identity. An agent with its own clone (strong
// protection) goes through clonepr.ts; every other agent as before. A repo with no remote (spec F,
// "No GitHub"): no push and no gh; the branch is in the console's repo, and the answer is the line
// of the queue ticket.
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { runGit } from "../agents/git.js";
import type { SessionStore } from "../agents/store.js";
import { commitPending, pushBranch } from "../agents/reconcile.js";
import { CLONE_NO_HELPER, agentClones, agentRef, cloneFolders, isClone } from "../agents/agentclone.js";
import { isLocalRepo, localBranchView } from "../agents/localrepo.js";
import { plainRefName, validBranchName } from "../agents/worktree.js";
import { gateRoute, pairRequired, type ChiefGate } from "../chief/gate.js";
import { ClonePrError, branchTicket, cloneBranchBack, clonePrInput, clonePushAndPr, fetchBaseFromGitHub, suggestFromLog } from "./clonepr.js";
import { gh as defaultGh, GhError, extractPrUrl } from "./exec.js";
import { maskSecrets } from "../secrets/mask.js";

export { suggestFromLog };

export type GhRunner = (args: string[], opts?: { cwd?: string; input?: string }) => Promise<string>;

export const PR_CALLER_ONLY = "Only the user, or the agent itself, can push its branch and open its pull request.";
// false after the refusal is sent. No gate (chief off): as before, no check.
async function gatePrCaller(gate: ChiefGate | undefined, req: FastifyRequest, reply: FastifyReply, id: string): Promise<boolean> {
  if (!gate) return true;
  if (!gateRoute(gate, reply)) return false;
  const c = await gate.caller(req);
  if (c.level === "user") return true;
  if ((c.level === "agent" || c.level === "lead") && c.agentId === id) return true;
  if (c.agentHeaders) reply.code(403).send({ error: PR_CALLER_ONLY });
  else pairRequired(gate, reply);
  return false;
}

// One push of an agent at a time: a second call waits for the first.
const agentChain = new Map<string, Promise<unknown>>();
function oneAtATime<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (agentChain.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
  agentChain.set(id, run);
  void run.catch(() => {}).finally(() => { if (agentChain.get(id) === run) agentChain.delete(id); });
  return run;
}

export async function createPr(
  a: { repoPath: string; base: string; head: string; title: string; body: string; draft?: boolean },
  ghRun: GhRunner,
): Promise<{ url: string; number: number }> {
  // The title and the body go out with the mask of secrets (server/secrets/mask.ts); the branches as they are.
  const args = ["pr", "create", "--base", a.base, "--head", a.head, "--title", maskSecrets(a.title), "--body", maskSecrets(a.body)];
  if (a.draft) args.push("--draft");
  const out = await ghRun(args, { cwd: a.repoPath });
  const url = extractPrUrl(out);
  if (!url) throw new GhError("unknown", `gh pr create returned no PR url: ${out.trim().slice(0, 200)}`);
  return { url, number: Number(url.match(/\/pull\/(\d+)/)![1]) };
}

// The record of a PR on its agent. A new address also gets `prAt`, the time the console recorded
// it: a lead's quiet policy reads it as "opened in this turn" (chief/leads/quiet.ts).
export function prRecord(cur: { prUrl?: string }, pr: { url: string; number: number }, now: number = Date.now()):
  { prUrl: string; prNumber: number; prAt?: number } {
  return { prUrl: pr.url, prNumber: pr.number, ...(cur.prUrl !== pr.url ? { prAt: now } : {}) };
}

const KIND_STATUS: Record<string, number> = {
  not_authed: 401, no_github_remote: 400, not_fast_forward: 409,
  already_exists: 409, not_found: 404, rate_limited: 429, unknown: 502,
};

// `ghCwd`: a folder of the console's app data dir, the cwd of gh for an agent with its own clone
// (in no repo; made when needed).
export function registerGhPrApi(app: FastifyInstance, deps: { store: SessionStore; gh?: GhRunner; chief?: ChiefGate; ghCwd?: string }): void {
  const ghRun = deps.gh ?? defaultGh;

  // Suggested title/body for the create dialog (or the existing PR if opened).
  app.get("/api/agents/:id/pr/suggest", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const rec = await deps.store.load(id);
    if (!rec) { reply.code(404); return { error: "unknown agent" }; }
    if (rec.prUrl) return { title: "", body: "", existing: { url: rec.prUrl, number: rec.prNumber } };
    let log = "";
    // An agent with its own clone: its branch as the console fetched it last (refs/agents/<id>/).
    const head = isClone(rec) ? agentRef(rec.id, rec.branch) : rec.branch;
    try { log = (await runGit(rec.repo, ["-C", rec.repo, "log", `${rec.baseBranch}..${head}`, "--reverse", "--format=%B"], undefined, rec.repo)).stdout; }
    catch { /* branch/base may not exist yet — fall back to branch name */ }
    return suggestFromLog(log, rec.branch);
  });

  // Commit -> push branch -> gh pr create -> record on the agent. Idempotent:
  // if a PR is already recorded, return it.
  app.post("/api/agents/:id/pr", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    if (!(await gatePrCaller(deps.chief, req, reply, id))) return reply;
    const body = (req.body ?? {}) as { title?: string; body?: string; draft?: boolean };
    const rec = await deps.store.load(id);
    if (!rec) { reply.code(404); return { error: "unknown agent" }; }
    if (!rec.repo || !rec.branch) { reply.code(400); return { error: "agent has no branch to push" }; }
    // Strong protection: an agent with its own clone. Its commits are its own (no commit here); a
    // later call pushes new commits to the same pull request.
    if (isClone(rec)) {
      const x = agentClones();
      const folders = cloneFolders();
      if (!x || !folders) { reply.code(409); return { error: CLONE_NO_HELPER }; }
      const input = clonePrInput(body, "");
      if (typeof input === "string") { reply.code(400); return { error: input }; }
      // No remote: the branch into the console's repo, and the ticket line.
      if (await isLocalRepo(rec.repo)) {
        try {
          return await oneAtATime(id, async () => cloneBranchBack((await deps.store.load(id)) ?? rec, input, { exec: x, folders }));
        } catch (e) {
          reply.code(e instanceof ClonePrError ? e.code : 502);
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      try {
        return await oneAtATime(id, async () => {
          const cur = (await deps.store.load(id)) ?? rec;
          const pr = await clonePushAndPr(cur, { ...input, title: input.title || rec.branch }, { exec: x, folders, gh: ghRun, ghCwd: deps.ghCwd ?? process.cwd() });
          if (!cur.prUrl) await deps.store.patch(id, prRecord(cur, pr));
          return pr;
        });
      } catch (e) {
        if (e instanceof ClonePrError) { reply.code(e.code); return { error: e.message }; }
        if (e instanceof GhError && e.kind === "already_exists" && e.url) {
          const number = Number(e.url.match(/\/pull\/(\d+)/)?.[1]);
          await deps.store.patch(id, prRecord((await deps.store.load(id)) ?? rec, { url: e.url, number }));
          return { url: e.url, number };
        }
        const kind = e instanceof GhError ? e.kind : "unknown";
        reply.code(KIND_STATUS[kind] ?? 502);
        return { error: e instanceof Error ? e.message : String(e), kind };
      }
    }
    // No remote, an agent with a worktree of the repo: its branch is in the repo already. Pending
    // work is committed, as for a push.
    if (await isLocalRepo(rec.repo)) {
      const input = clonePrInput(body, "");
      if (typeof input === "string") { reply.code(400); return { error: input }; }
      try {
        return await oneAtATime(id, async () => {
          const committed = await commitPending(rec);
          if (!committed.ok) { reply.code(409); return { error: `could not commit: ${committed.message}`, kind: "commit_failed" }; }
          const v = await localBranchView(rec.repo, rec.branch, rec.baseBranch);
          if (v.head === null || !(v.ahead > 0)) throw new ClonePrError(409, `Your branch has no commit that ${rec.baseBranch} does not have. Commit your work first.`);
          return { branch: rec.branch, head: v.head, ahead: v.ahead, ticket: await branchTicket(rec.repo, rec.branch, rec.baseBranch, v.head, input) };
        });
      } catch (e) {
        reply.code(e instanceof ClonePrError ? e.code : 502);
        return { error: e instanceof Error ? e.message : String(e) };
      }
    }
    if (rec.prUrl) return { url: rec.prUrl, number: rec.prNumber };

    const title = (body.title ?? "").trim() || rec.branch;
    const prBody = body.body ?? "";
    try {
      const committed = await commitPending(rec);
      if (!committed.ok) { reply.code(409); return { error: `could not commit: ${committed.message}`, kind: "commit_failed" }; }
      await pushBranch(rec, rec.branch);
      const pr = await createPr(
        { repoPath: rec.repo, base: rec.baseBranch, head: rec.branch, title, body: prBody, draft: body.draft },
        ghRun,
      );
      await deps.store.patch(id, prRecord(rec, pr));
      return pr;
    } catch (e) {
      // If the PR already existed, gh gives us its url — record and return it.
      if (e instanceof GhError && e.kind === "already_exists" && e.url) {
        const number = Number(e.url.match(/\/pull\/(\d+)/)?.[1]);
        await deps.store.patch(id, prRecord(rec, { url: e.url, number }));
        return { url: e.url, number };
      }
      const kind = e instanceof GhError ? e.kind : "unknown";
      reply.code(KIND_STATUS[kind] ?? 502);
      return { error: e instanceof Error ? e.message : String(e), kind };
    }
  });

  // The agent (or the user) asks for the new state of the base: the console fetches it from GitHub
  // into its own repo. Then, in the agent's copy: `git fetch console` and `git merge console/<base>`.
  // A repo with no remote: no fetch; `git fetch console <base>` and `git merge FETCH_HEAD`.
  app.post("/api/agents/:id/fetch-base", async (req: FastifyRequest, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    if (!(await gatePrCaller(deps.chief, req, reply, id))) return reply;
    const rec = await deps.store.load(id);
    if (!rec) { reply.code(404); return { error: "unknown agent" }; }
    if (!rec.repo || !isClone(rec)) { reply.code(409); return { error: "Only an agent with its own copy of the repo needs this: other agents fetch the base themselves." }; }
    // No remote: the base is in the console's repo already; the agent fetches it by its name.
    if (await isLocalRepo(rec.repo)) {
      const base = rec.baseBranch;
      if (validBranchName(base) === null || !plainRefName(base)) { reply.code(400); return { error: "The base of this agent has a name that the console does not fetch." }; }
      return { base, next: `git fetch console ${base} && git merge FETCH_HEAD` };
    }
    try {
      const r = await fetchBaseFromGitHub(rec.repo, rec.baseBranch);
      return { ...r, base: rec.baseBranch, next: `git fetch console && git merge console/${rec.baseBranch}` };
    } catch (e) {
      if (e instanceof ClonePrError) { reply.code(e.code); return { error: e.message }; }
      reply.code(502);
      return { error: e instanceof Error ? e.message : String(e) };
    }
  });
}
