// server/tokens/finder.ts — which record files the Usage page counts, and whose they are.
//
// The files: the current session file of each agent record and its sub-agent files, the Codex
// thread files, and (basic mode only) every session file in the projects folders of the Claude
// accounts. With strong protection the console cannot list the agents' Claude folders: it knows
// only the files of the records and the files the roll-up saw before (rollup.ts).
//
// The owner of a file: the best match of these, a lower rank is better:
//   1 the session id of an agent record (current or remembered),
//   2 the folder of one agent (its cwd),
//   3 a worktree folder whose name ends with the agent's first 8 id characters,
//   4 the work folder of an area (lead-work/<area>) → a worker of that area,
//   5 (the homes of the fleet master, the Coordinator and the leads are their records' folders: 2)
//   6 the workspace folder, or a folder under it → "Other agents".
// Any other folder (a person's own Claude session elsewhere) is not counted.
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { accountPaths } from "../agents/accounts.js";
import { isSessionId } from "../agents/hooks.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";

type Env = Record<string, string | undefined>;

export type Kind = "lead" | "worker" | "master" | "coordinator" | "other";
// A worker with no area is in "Other agents".
export type Owner = { agent?: string; kind: Kind; area?: string };
export type Match = { owner: Owner; rank: number };

// What the roll-up knows of an agent (also after its record is gone): its kind, its area, its
// folder (the cwd, as Claude names its project folder) and its work item.
export type AgentInfo = { k: Kind; ar?: string; f?: string; it?: string; ti?: string };

export type FolderCtx = {
  folders: Map<string, Owner>; // project folder name → the one agent that works there
  id8: Map<string, Owner>;     // first 8 characters of an agent id → that agent
  workspace: string;           // the workspace folder, as a project folder name
  worktrees: string;           // the worktree root, as a part of a project folder name
  areas: string[];             // area names, the longest first
};

// The project folder name that Claude gives a cwd.
export const projectDirName = (cwd: string): string => cwd.replace(/[/.]/g, "-");

const ownerOf = (id: string, a: AgentInfo): Owner => ({ agent: id, kind: a.k, ...(a.ar ? { area: a.ar } : {}) });

export function folderCtx(agents: Record<string, AgentInfo>, o: { workspaceDir: string; worktreeRoot: string; areas: string[] }): FolderCtx {
  const folders = new Map<string, Owner>();
  const shared = new Set<string>();
  const id8 = new Map<string, Owner>();
  for (const [id, a] of Object.entries(agents)) {
    if (a.f) {
      if (folders.has(a.f)) shared.add(a.f);
      else folders.set(a.f, ownerOf(id, a));
    }
    const short = id.slice(0, 8).toLowerCase();
    if (/^[0-9a-f]{8}$/.test(short)) id8.set(short, ownerOf(id, a));
  }
  // A folder of more than one agent (the workspace itself, most often) names no one agent.
  for (const f of shared) folders.delete(f);
  return {
    folders, id8,
    workspace: projectDirName(o.workspaceDir),
    worktrees: projectDirName(basename(o.worktreeRoot)),
    areas: [...o.areas].sort((a, b) => b.length - a.length),
  };
}

export function folderOwner(dir: string, ctx: FolderCtx): Match | null {
  const one = ctx.folders.get(dir);
  if (one) return { owner: one, rank: 2 };
  const m = /-([0-9a-f]{8})$/.exec(dir);
  if (m && dir.includes(`-${ctx.worktrees}-`)) {
    const o = ctx.id8.get(m[1]);
    if (o) return { owner: o, rank: 3 };
  }
  if (dir !== ctx.workspace && !dir.startsWith(`${ctx.workspace}-`)) return null;
  const work = `${ctx.workspace}-${WORK_FOLDER}-`;
  if (dir.startsWith(work)) {
    const rest = dir.slice(work.length);
    const area = ctx.areas.find((a) => rest === projectDirName(a) || rest.startsWith(`${projectDirName(a)}-`));
    if (area) return { owner: { kind: "worker", area }, rank: 4 };
  }
  return { owner: { kind: "other" }, rank: 6 };
}

// The projects folders of the Claude accounts: the default one and each account's. Each is
// resolved one time (a symlinked root is the folder it names); the same folder counts once.
export async function projectRoots(env: Env = process.env): Promise<string[]> {
  const p = accountPaths(env);
  const cands = [join(p.defaultDir, "projects")];
  try {
    for (const name of (await readdir(p.root)).sort()) cands.push(join(p.root, name, "projects"));
  } catch { /* no accounts folder */ }
  const out: string[] = [];
  for (const c of cands) {
    try {
      const real = await realpath(c);
      if (!out.includes(real) && (await lstat(real)).isDirectory()) out.push(real);
    } catch { /* not there */ }
  }
  return out;
}

export type Listed = { path: string; dir: string; session: string; sub: boolean; mtime: number };

// The session files and sub-agent files of the roots with a change since `since` (ms), newest
// first. A symlink inside a root is never followed (a link is no folder and no file here).
export async function listProjects(roots: string[], since: number): Promise<Listed[]> {
  const out: Listed[] = [];
  const entries = async (dir: string) => { try { return await readdir(dir, { withFileTypes: true }); } catch { return []; } };
  const changed = async (path: string): Promise<number | null> => {
    try {
      const st = await lstat(path);
      return st.isFile() && st.mtimeMs >= since ? st.mtimeMs : null;
    } catch { return null; }
  };
  for (const root of roots) {
    for (const p of await entries(root)) {
      if (!p.isDirectory()) continue;
      const pdir = join(root, p.name);
      for (const e of await entries(pdir)) {
        if (e.isFile() && e.name.endsWith(".jsonl")) {
          const session = e.name.slice(0, -6);
          if (!isSessionId(session)) continue;
          const path = join(pdir, e.name);
          const mtime = await changed(path);
          if (mtime !== null) out.push({ path, dir: p.name, session, sub: false, mtime });
        } else if (e.isDirectory() && isSessionId(e.name)) {
          for (const s of await subFiles(join(pdir, e.name))) {
            const mtime = await changed(s);
            if (mtime !== null) out.push({ path: s, dir: p.name, session: e.name, sub: true, mtime });
          }
        }
      }
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

const SUB_FILE = /^agent-[A-Za-z0-9_-]{1,64}\.jsonl$/;

// The sub-agent files of one session folder (`<session file without .jsonl>`), basic mode.
export async function subFiles(sessionDir: string): Promise<string[]> {
  const dir = join(sessionDir, "subagents");
  try {
    if (!(await lstat(sessionDir)).isDirectory() || !(await lstat(dir)).isDirectory()) return [];
    return (await readdir(dir, { withFileTypes: true }))
      .filter((e) => e.isFile() && SUB_FILE.test(e.name))
      .map((e) => join(dir, e.name));
  } catch { return []; }
}

// The sub-agent file of one id (strong mode: the ids come from the console's sub-agent list).
export const subFile = (sessionPath: string, id: string): string | null =>
  sessionPath.endsWith(".jsonl") && SUB_FILE.test(`agent-${id}.jsonl`) ? join(sessionPath.slice(0, -6), "subagents", `agent-${id}.jsonl`) : null;
