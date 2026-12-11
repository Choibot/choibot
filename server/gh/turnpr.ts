// server/gh/turnpr.ts — a pull request that a worker opened itself with `gh pr create` and its own
// GitHub login (basic protection), not through the console's route (gh/pr.ts). The console
// records it at the end of that turn (prRecord: the address, and prAt for a new address), so a
// lead's quiet policy reads it as "opened in this turn" (chief/leads/quiet.ts, pr-silent).
// A lead's event queue asks for it at the end of a turn of one of its workers (master/events.ts).
//
// The GitHub rate limit is shared by every agent of the console: at most one call for each turn,
// and only when the turn gives the sign. The sign: a Bash call of the turn (a line of its session
// file with a time at or after turnAt) whose command holds `gh pr create`. The call: `gh pr view
// <branch>` in the worker's repo. Text of the turn is data: the address comes from GitHub's
// answer only, and only for an open PR from the worker's branch of the same repo (not a fork),
// with an address of the PR_URL_RE form whose number is the PR's number.
// Never with strong protection (the console cannot read the agent's files, and the agent opens its
// PR through the console's route), nor for an agent with its own clone, a Codex agent, an agent
// with no repo or a repo with no remote.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isClone } from "../agents/agentclone.js";
import { isLocalRepo } from "../agents/localrepo.js";
import type { AgentRecord, SessionStore } from "../agents/store.js";
import { sessionFileFor } from "../agents/threadfile.js";
import { validBranchName, worktreeHeadBranch } from "../agents/worktree.js";
import { helperSpawn } from "../chief/hardened.js";
import { PR_URL_RE } from "../master/events.js";
import { prRecord } from "./pr.js";
import type { GhJsonRunner } from "./status.js";

// The end of the session file that is read: the call that opens a PR is near the end of a turn.
export const TURN_TAIL_BYTES = 1024 * 1024;
// The turns asked about, kept in memory (a restart in the same turn can ask one more time).
const ASKED_MAX = 1000;

const GH_PR_CREATE_RE = /\bgh\s+pr\s+create\b/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The sign: a Bash call of the turn whose command holds `gh pr create`. `tail`: session file
// lines (JSONL); `since`: the start of the turn (turnAt, ms). A line that is not JSON, a line
// from before the turn and the text of a message do not count.
export function turnOpensPr(tail: string, since: number): boolean {
  for (const line of tail.split("\n")) {
    if (!line.includes("tool_use") || !line.includes("create")) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { continue; }
    if (!isObj(o) || o.type !== "assistant" || typeof o.timestamp !== "string") continue;
    if (!(Date.parse(o.timestamp) >= since)) continue;
    const content = isObj(o.message) && Array.isArray(o.message.content) ? o.message.content : [];
    for (const b of content) {
      if (isObj(b) && b.type === "tool_use" && b.name === "Bash" && isObj(b.input)
        && typeof b.input.command === "string" && GH_PR_CREATE_RE.test(b.input.command)) return true;
    }
  }
  return false;
}

// GitHub's answer to `gh pr view <branch> --json …`: the PR when it is open, from `branch` of the
// same repo, with a clean address. Else null.
export function ownOpenPr(view: unknown, branch: string): { url: string; number: number } | null {
  if (!isObj(view)) return null;
  const { number, url } = view;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  if (typeof url !== "string" || !PR_URL_RE.test(url) || !url.endsWith(`/pull/${number}`)) return null;
  if (view.state !== "OPEN" || view.headRefName !== branch || view.isCrossRepository !== false) return null;
  return { url, number };
}

// The last `max` bytes of a regular file (from the first whole line), or null.
async function readTail(path: string, max: number): Promise<string | null> {
  let fh;
  try {
    // O_NONBLOCK: a path that is not a regular file (a FIFO) must not hold the read.
    fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const start = Math.max(0, st.size - max);
    const buf = Buffer.alloc(st.size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

export type TurnPrDeps = {
  store: Pick<SessionStore, "update">;
  ghJson: GhJsonRunner;
  workspaceDir: string;
  // Tests: where the Claude session files are (production: the default login's folder).
  projectsRoot?: string;
  // Default helperSpawn: true with strong protection.
  strong?: () => boolean;
  // Default worktreeHeadBranch.
  headBranch?: (worktree: string, repo: string) => Promise<string | null>;
};

// The record with the PR the worker opened itself in its last turn, or null (no sign, no PR, a
// case that this does not cover, a failed read or call). One per console: the turns it asked
// about are its own.
export function makeTurnPr(d: TurnPrDeps): (rec: AgentRecord) => Promise<AgentRecord | null> {
  const strong = d.strong ?? (() => helperSpawn());
  const headBranch = d.headBranch ?? worktreeHeadBranch;
  const asked = new Map<string, number>();
  return async (rec) => {
    const since = rec.turnAt;
    if (since === undefined || !rec.repo || !rec.worktree || isClone(rec) || strong()) return null;
    if (asked.get(rec.id) === since) return null;
    const file = await sessionFileFor(rec, { workspaceDir: d.workspaceDir, ...(d.projectsRoot ? { projectsRoot: d.projectsRoot } : {}) });
    if (!file.ok) return null;
    const tail = await readTail(file.path, TURN_TAIL_BYTES);
    if (tail === null || !turnOpensPr(tail, since)) return null;
    if (await isLocalRepo(rec.repo)) return null;
    // The branch goes into gh's argv: a name that git would not take (or that reads as a flag) is not asked.
    const head = (await headBranch(rec.worktree, rec.repo)) ?? rec.branch;
    const branch = validBranchName(head);
    if (!branch || branch !== head || asked.get(rec.id) === since) return null;
    asked.delete(rec.id);
    asked.set(rec.id, since);
    if (asked.size > ASKED_MAX) asked.delete(asked.keys().next().value as string);
    let view: unknown;
    try {
      view = await d.ghJson<unknown>(["pr", "view", branch, "--json", "number,url,state,headRefName,isCrossRepository"], { cwd: rec.repo });
    } catch {
      return null;
    }
    const pr = ownOpenPr(view, branch);
    if (!pr) return null;
    return d.store.update(rec.id, (fresh) => prRecord(fresh, pr));
  };
}
