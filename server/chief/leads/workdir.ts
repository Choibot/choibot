// server/chief/leads/workdir.ts — the work folder of an area with a role (leads with a role),
// basic protection: <workspace>/lead-work/<area>/. The role lead's workers start there and
// write their files there; the folder is the area's library, so no delete path removes it.
// The parent is one plain folder of the workspace: the repos lists and the Changes scan skip it
// by name, and it has no .git (refused below). Strong protection has no work folder on this
// version (R3b).
import { lstat, mkdir, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isPersistentKind, type AgentRecord } from "../../agents/store.js";
import { hardenedDeployment } from "../hardened.js";
import type { Env } from "../paths.js";
import { AREA_RE, workerAreaFor, workerRoleFor } from "./areas.js";
import { ROLE_STRONG_ERR, type Role } from "./roles.js";
import { WORK_FOLDER } from "./workfolder.js";

export { WORK_FOLDER };

// The answers of the spawn route to a lead with a role (agents/api.ts).
export const ROLE_WORKER_REPO_ERR = "this lead's workers have no repo";
export const ROLE_WORKER_STRONG_ERR = "not available with strong protection on this version";
export const ROLE_WORKER_RUNTIME_ERR = "this lead's workers run on Claude only";
// A launch of a worker in a work folder whose lead has no role for that folder (areas.json is
// missing or torn, the area is gone or has no role, another lead): it does not start.
export const ROLE_WORKER_NO_ROLE_ERR = "this worker's work folder has no lead with a role: it does not start";

export function areaWorkDir(workspaceDir: string, area: string): string {
  if (!AREA_RE.test(area)) throw new Error(`bad area name: ${area}`);
  return join(workspaceDir, WORK_FOLDER, area);
}

// The area of a path of the shape <any folder>/lead-work/<area>, else null. The key of the
// checks at each start (recovery.ts, spawn.ts): a cwd of this shape is a role worker's, in any
// workspace and whatever areas.json says.
export function workDirArea(p: string): string | null {
  const abs = resolve(p);
  const area = basename(abs);
  return basename(dirname(abs)) === WORK_FOLDER && AREA_RE.test(area) ? area : null;
}

// The area of a record's work folder: a worker with no repo whose cwd has that shape. A cwd that
// is the workspace folder is never a work folder (the workspace path itself can have the shape).
export function workFolderArea(rec: Pick<AgentRecord, "repo" | "kind" | "cwd">, workspaceDir: string): string | null {
  if (rec.repo || isPersistentKind(rec.kind) || typeof rec.cwd !== "string") return null;
  return resolve(rec.cwd) === resolve(workspaceDir) ? null : workDirArea(rec.cwd);
}

// The answer of discard-file for an agent with no repo outside the workspace folder (agents/
// api.ts): a discard never reverts a file of a project.
export const WORK_FOLDER_NO_GIT = "this agent's folder has no git: nothing to discard";

const NOT_FOLDER = (p: string): string => `the work folder ${p} is not a folder (a link or a file is refused)`;

// mkdir does not follow a link at its last part; an entry that is there already must be a real
// folder (lstat: a link is refused, not followed).
async function folder(p: string): Promise<void> {
  try {
    await mkdir(p, { mode: 0o700 });
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = await lstat(p);
  if (st.isSymbolicLink()) throw new Error(`${NOT_FOLDER(p)}: it is a link`);
  if (!st.isDirectory()) throw new Error(NOT_FOLDER(p));
}

export async function ensureAreaWorkDir(workspaceDir: string, area: string): Promise<string> {
  const dir = areaWorkDir(workspaceDir, area);
  const parent = join(workspaceDir, WORK_FOLDER);
  await folder(parent);
  // A project folder with this name: its files are not the area's library.
  const git = await lstat(join(parent, ".git")).then(() => true, () => false);
  if (git) throw new Error(`the place of the work folder is in use: ${parent}`);
  await folder(dir);
  await checkAreaWorkDir(workspaceDir, area, dir);
  return dir;
}

// Before each start (spawn and resume): `dir` must be this workspace's work folder of the area by
// its real path. A link at any part (made after the creation, too) or a folder of another
// workspace fails the start with the reason.
export async function checkAreaWorkDir(workspaceDir: string, area: string, dir: string): Promise<void> {
  const want = join(await realpath(workspaceDir), WORK_FOLDER, area);
  const real = await realpath(dir).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") throw new Error(`the work folder ${dir} is missing`);
    throw e;
  });
  if (real !== want) throw new Error(`the work folder ${dir} is not the work folder of ${area} in this workspace (a link, or another workspace)`);
  if (!(await stat(real)).isDirectory()) throw new Error(NOT_FOLDER(dir));
}

// The work folder of a role lead's worker when it is this workspace's own by its real path, else
// null (every other agent; a link, a missing folder, another workspace). For what the console does
// only with a folder that it made: the trust mark (runtimes/claude.ts) and the worker's file list.
export async function ownWorkFolder(rec: Pick<AgentRecord, "repo" | "kind" | "cwd">, workspaceDir: string): Promise<string | null> {
  const area = workFolderArea(rec, workspaceDir);
  if (area === null) return null;
  const dir = rec.cwd as string;
  return checkAreaWorkDir(workspaceDir, area, dir).then(() => dir, () => null);
}

// The files of a work folder, by path, for its worker's Files panel: regular files only (a link is
// never followed), no name with a dot in front (the console's uploads are in .choibot), and at most
// `max` files and folders. At the limit the documents of a folder stay before its other files.
const WORK_FILES_MAX = 500;
const isDoc = (name: string): boolean => name.toLowerCase().endsWith(".md");
export async function workFiles(dir: string, max = WORK_FILES_MAX): Promise<string[]> {
  const out: string[] = [];
  const dirs = [""];
  for (let i = 0; i < dirs.length && i < max; i++) {
    const all = await readdir(join(dir, dirs[i]), { withFileTypes: true }).catch(() => []);
    for (const e of [...all.filter((e) => isDoc(e.name)), ...all.filter((e) => !isDoc(e.name))]) {
      if (e.name.startsWith(".")) continue;
      const rel = dirs[i] ? `${dirs[i]}/${e.name}` : e.name;
      if (e.isDirectory()) dirs.push(rel);
      else if (e.isFile() && out.push(rel) >= max) return out.sort();
    }
  }
  return out.sort();
}

// The role prompt of a worker at each launch (agents/spawn.ts, recovery.ts). A worker in a work
// folder starts only as the worker of that area's role lead, in this workspace's folder, and never
// under strong protection: else the launch fails, so it never starts with the code prompt. Every
// other worker: workerRoleFor.
export async function workerLaunchRole(rec: AgentRecord, workspaceDir: string, env: Env = process.env): Promise<Role | null> {
  const area = workFolderArea(rec, workspaceDir);
  if (area === null) return workerRoleFor(rec, env);
  if (hardenedDeployment(env)) throw new Error(ROLE_STRONG_ERR);
  const wa = await workerAreaFor(rec, env);
  if (!wa?.role || wa.area !== area) throw new Error(ROLE_WORKER_NO_ROLE_ERR);
  await checkAreaWorkDir(workspaceDir, area, rec.cwd as string);
  return wa.role;
}
