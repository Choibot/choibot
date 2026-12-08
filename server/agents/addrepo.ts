// server/agents/addrepo.ts — the clone of "Add repo" (POST /api/repos) for a GitHub address.
//
// Today's clone goes first, unchanged: an https://github.com/<owner>/<repo> address becomes the
// SSH address (normalizeCloneUrl), so an install whose SSH key works copies exactly as before and
// never gets past the first clone. Only when an SSH clone of a GitHub address fails (not on its
// time limit), and git left no folder, the console copies one more time over HTTPS. git then uses the GitHub login that the
// set-up gave it (gh's credential helper for github.com, `gh auth setup-git`), as on a console
// with no SSH key for GitHub (strong protection: a hosted server, the local app).
//
// The second address is built here from a strict owner/repo (the check of the set-up's picker,
// setup/repopick.ts), never from the text the person typed, and goes through the same cloneArgv
// as the first one: a network address only, after "--" in a hardened deployment.
import { existsSync } from "node:fs";
import { computerWord } from "../edition.js";
import { cloneFailure, SLUG_RE, type CloneReason } from "../setup/repopick.js";
import { runGit } from "./git.js";
import { cloneArgv } from "./repos.js";

export const ADD_CLONE_MS = 180_000;
// A GitHub address as a person writes it: https, ssh:// or scp style, the host in any case.
const GITHUB_RE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i;
const SSH_RE = /^(?:git@|ssh:\/\/)/i;

// The owner/repo of a GitHub address, or null (not GitHub, or not a plain owner/repo).
export function githubSlug(url: string): string | null {
  const m = GITHUB_RE.exec((url ?? "").trim());
  return m && SLUG_RE.test(m[1]) ? m[1] : null;
}

// Why a clone failed, from what git printed. GitHub's refusals over HTTPS ("The requested URL
// returned error: 403") are a refusal, not a network fault.
export function addFailure(e: unknown): CloneReason {
  const x = e as { killed?: boolean; signal?: string | null; stderr?: unknown; message?: unknown } | null;
  if (x?.killed || x?.signal === "SIGTERM") return "timeout";
  const text = `${typeof x?.stderr === "string" ? x.stderr : ""}\n${typeof x?.message === "string" ? x.message : String(e)}`;
  if (/returned error: 40[134]/i.test(text)) return "auth";
  return cloneFailure(text);
}

// The clone of a GitHub address (`slug`, from githubSlug) whose first argv is today's (`first`:
// the address git got, `argv`: cloneArgv of it). null: the repo is at dest. Else the reason of the
// last clone that ran.
export async function cloneGithub(slug: string, first: string, argv: string[], dest: string, timeoutMs = ADD_CLONE_MS): Promise<CloneReason | null> {
  let last: unknown;
  try {
    await runGit(dest, argv, { timeout: timeoutMs });
    return null;
  } catch (e) {
    last = e;
  }
  let reason = addFailure(last);
  // git removes the folder of a clone that failed: a folder here now is not this copy's. A first
  // clone stopped on its time limit gets no second one (the person would wait twice as long).
  const again = reason !== "timeout" && SSH_RE.test(first) && !existsSync(dest) ? cloneArgv(`https://github.com/${slug}.git`, dest) : null;
  if (again) {
    try {
      // No terminal question for a user name (a console started from a terminal, with no login).
      await runGit(dest, again, { timeout: timeoutMs, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
      return null;
    } catch (e) {
      last = e;
      reason = addFailure(e);
    }
  }
  // An unknown fault: git's last line goes to the log (the person reads one line of ours).
  if (reason === "failed") console.warn(`[repos] add of ${slug}: ${gitTail(last)}`);
  return reason;
}

function gitTail(e: unknown): string {
  const x = e as { stderr?: unknown } | null;
  const lines = (typeof x?.stderr === "string" ? x.stderr : "").trim().split("\n");
  return (lines[lines.length - 1] ?? "").slice(0, 200);
}

// The one line of a failed "Add repo" of a GitHub address: the words of the set-up's copy
// (src/lib/setupActions.ts cloneProblem). `app`: the ChoiBot GitHub app gave the login (its token
// went to git), and the person changes its repos on GitHub (the page adds the links).
export function addRepoProblem(reason: CloneReason, app: boolean): string {
  switch (reason) {
    case "auth": return app
      ? "GitHub refused the copy. Change the repos on GitHub, then add the repo again."
      : "GitHub refused the copy. Check on github.com that your account can read this repo. For a repo of an organisation, an owner must allow “GitHub CLI” first.";
    case "disk": return `${computerWord({ start: true })} has no free disk space for this repo. Make space, or pick a smaller repo.`;
    case "network": return "GitHub did not answer during the copy. Press Add repo again.";
    case "timeout": return `The copy took more than ${Math.round(ADD_CLONE_MS / 60_000)} minutes and was stopped. Try again, or pick a smaller repo.`;
    default: return "The copy of the repo did not work. Press Add repo again.";
  }
}
