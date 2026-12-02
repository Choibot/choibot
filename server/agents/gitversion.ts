// server/agents/gitversion.ts — the version of git on the server, read once. A repo with no
// GitHub needs git 2.38 or newer: its merge runs `merge-tree --write-tree` (localrepo.ts), which
// git 2.38 added. The GitHub way needs no new git, so only that way checks it.
import { runGit } from "./git.js";

export const GIT_TOO_OLD = "Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.";

const NEEDS = [2, 38] as const;
const READ_MS = 5_000;

// The text of `git --version`. A test gives its own.
export type GitVersionRead = () => Promise<string>;

// The major and minor of the text of `git --version` ("git version 2.39.2.windows.1": [2, 39]).
// null: the text has no version.
export function parseGitVersion(text: string): [number, number] | null {
  const m = /^git version (\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// True when the text names a git older than 2.38. A text with no version: false (the git run
// after the check then gives its own failure).
export function gitTooOld(text: string): boolean {
  const v = parseGitVersion(text);
  if (v === null) return false;
  return v[0] < NEEDS[0] || (v[0] === NEEDS[0] && v[1] < NEEDS[1]);
}

// console account, no repo: the git that every other git run of the console uses (runGit).
const readServerGit: GitVersionRead = async () => (await runGit(process.cwd(), ["--version"], { timeout: READ_MS })).stdout;

// The read is kept for the life of the process. A read that fails is not kept: the next call
// reads again.
let kept: Promise<string> | null = null;
export function serverGitVersion(): Promise<string> {
  if (kept === null) {
    const p = readServerGit();
    kept = p;
    p.catch(() => { if (kept === p) kept = null; });
  }
  return kept;
}

// The fixed line when the git of `read` (default: the server's git, read once) is older than
// 2.38; else null. A read that fails: null (the git run after the check gives its own failure).
export async function gitTooOldLine(read: GitVersionRead = serverGitVersion): Promise<string | null> {
  let text: string;
  try { text = await read(); } catch { return null; }
  return gitTooOld(text) ? GIT_TOO_OLD : null;
}
