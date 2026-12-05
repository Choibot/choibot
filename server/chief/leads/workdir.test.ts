import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgentApi } from "../../agents/api.js";
import { EventHub } from "../../events.js";
import { SessionStore, type AgentRecord } from "../../agents/store.js";
import { workspaceChangedFiles } from "../../agents/workspace.js";
import { registerFilesApi } from "../../files/api.js";
import { listRepos as ghListRepos } from "../../gh/repos.js";
import { ROLE_STRONG_ERR } from "./roles.js";
import {
  ROLE_WORKER_NO_ROLE_ERR, WORK_FOLDER, areaWorkDir, checkAreaWorkDir, ensureAreaWorkDir, workDirArea, workFiles, workFolderArea, workerLaunchRole,
} from "./workdir.js";

const run = promisify(execFile);
let ws: string;
beforeEach(async () => { ws = await mkdtemp(join(tmpdir(), "chief-workdir-")); });
afterEach(async () => { await rm(ws, { recursive: true, force: true }); });

describe("areaWorkDir", () => {
  it("is <workspace>/<work folder>/<area>", () => {
    expect(areaWorkDir(ws, "research")).toBe(join(ws, WORK_FOLDER, "research"));
  });
  it("refuses an area name that fails AREA_RE", () => {
    for (const bad of ["", "..", "../etc", "a/b", "A", ".x"]) expect(() => areaWorkDir(ws, bad), bad).toThrow();
  });
});

// The work folder is known by its shape (<any folder>/lead-work/<area>), not by the workspace
// setting of now: a change of the setting never makes a role worker a workspace agent.
describe("workDirArea", () => {
  it("the area of <any folder>/<work folder>/<area>, else null", () => {
    expect(workDirArea(areaWorkDir(ws, "research"))).toBe("research");
    expect(workDirArea(`${areaWorkDir(ws, "research")}/`)).toBe("research");
    expect(workDirArea("/elsewhere/lead-work/research")).toBe("research");
    for (const p of [ws, join(ws, WORK_FOLDER), join(ws, "app"), join(ws, WORK_FOLDER, "research", "sub"), join(ws, WORK_FOLDER, ".."), join(ws, WORK_FOLDER, "Bad"), "/lead-work-x/research"]) {
      expect(workDirArea(p), p).toBeNull();
    }
  });
});

// R3-D5: before each start, the folder must be this workspace's work folder of the area, by its
// real path: a link at any part, or a folder of another workspace, fails the start.
describe("checkAreaWorkDir", () => {
  it("passes for the area's work folder, also when the workspace is given through a link", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await expect(checkAreaWorkDir(ws, "research", dir)).resolves.toBeUndefined();
    const via = `${ws}-via`;
    await symlink(ws, via);
    try {
      await expect(checkAreaWorkDir(via, "research", areaWorkDir(via, "research"))).resolves.toBeUndefined();
      await expect(checkAreaWorkDir(ws, "research", areaWorkDir(via, "research"))).resolves.toBeUndefined();
    } finally { await rm(via, { force: true }); }
  });
  it("fails for the folder of another area, of another workspace, or a missing one", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await ensureAreaWorkDir(ws, "other");
    await expect(checkAreaWorkDir(ws, "other", dir)).rejects.toThrow(/is not the work folder of other in this workspace/);
    const ws2 = await mkdtemp(join(tmpdir(), "chief-workdir-ws2-"));
    try {
      const dir2 = await ensureAreaWorkDir(ws2, "research");
      await expect(checkAreaWorkDir(ws, "research", dir2)).rejects.toThrow(/is not the work folder of research in this workspace/);
    } finally { await rm(ws2, { recursive: true, force: true }); }
    await expect(checkAreaWorkDir(ws, "gone", areaWorkDir(ws, "gone"))).rejects.toThrow(/is missing/);
  });
  it("fails when the area's entry, or the parent, became a link after the creation", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "chief-workdir-away-"));
    try {
      const dir = await ensureAreaWorkDir(ws, "research");
      await rm(dir, { recursive: true });
      await symlink(elsewhere, dir);
      await expect(checkAreaWorkDir(ws, "research", dir)).rejects.toThrow(/is not the work folder of research/);
      await rm(join(ws, WORK_FOLDER), { recursive: true });
      await mkdir(join(elsewhere, "research"));
      await symlink(elsewhere, join(ws, WORK_FOLDER));
      await expect(checkAreaWorkDir(ws, "research", dir)).rejects.toThrow(/is not the work folder of research/);
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });
  it("fails for a file in the place of the folder", async () => {
    await mkdir(join(ws, WORK_FOLDER), { mode: 0o700 });
    await writeFile(join(ws, WORK_FOLDER, "research"), "a file");
    await expect(checkAreaWorkDir(ws, "research", areaWorkDir(ws, "research"))).rejects.toThrow(/not a folder/);
  });
});

// R3-D5/D6: the role of a worker at each start. A worker in a work folder starts only as a worker
// of that area's role lead, in this workspace's folder; never with the code prompt.
describe("workerLaunchRole", () => {
  let data: string;
  const on = (): NodeJS.ProcessEnv => ({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_DATA_DIR: data }) as unknown as NodeJS.ProcessEnv;
  const worker = (cwd: string, spawnedBy = "lead-research") =>
    ({ id: "w1", repo: "", worktree: cwd, cwd, spawnedBy }) as unknown as AgentRecord;
  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), "chief-workdir-data-"));
    await writeFile(join(data, "areas.json"), JSON.stringify({
      research: { repos: [], leadId: "lead-research", role: "research" },
      other: { repos: [], leadId: "lead-other", role: "research" },
      code: { repos: ["app"], leadId: "lead-code" },
    }));
  });
  afterEach(async () => { await rm(data, { recursive: true, force: true }); });

  it("the role of the area's lead, for its worker in this workspace's folder", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    expect((await workerLaunchRole(worker(dir), ws, on()))?.id).toBe("research");
  });
  it("a worker in a work folder with no role for it fails: areas.json missing, the area gone or with no role, another area's folder, the chief off", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    const otherDir = await ensureAreaWorkDir(ws, "other");
    await expect(workerLaunchRole(worker(dir), ws, { CHIEF_DATA_DIR: data })).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
    await expect(workerLaunchRole(worker(otherDir), ws, on())).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
    await expect(workerLaunchRole(worker(dir, "lead-code"), ws, on())).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
    await writeFile(join(data, "areas.json"), JSON.stringify({ research: { repos: [], leadId: "lead-research" } }));
    await expect(workerLaunchRole(worker(dir), ws, on())).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
    await writeFile(join(data, "areas.json"), "{}");
    await expect(workerLaunchRole(worker(dir), ws, on())).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
    await rm(join(data, "areas.json"));
    await expect(workerLaunchRole(worker(dir), ws, on())).rejects.toThrow(ROLE_WORKER_NO_ROLE_ERR);
  });
  it("a worker in another workspace's folder, or a link, fails with the reason", async () => {
    const ws2 = await mkdtemp(join(tmpdir(), "chief-workdir-ws2-"));
    try {
      const dir2 = await ensureAreaWorkDir(ws2, "research");
      await expect(workerLaunchRole(worker(dir2), ws, on())).rejects.toThrow(/is not the work folder of research in this workspace/);
      await mkdir(join(ws, WORK_FOLDER), { mode: 0o700 });
      await symlink(dir2, areaWorkDir(ws, "research"));
      await expect(workerLaunchRole(worker(areaWorkDir(ws, "research")), ws, on())).rejects.toThrow(/is not the work folder of research/);
    } finally { await rm(ws2, { recursive: true, force: true }); }
  });
  it("strong protection: a worker in a work folder does not start", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await expect(workerLaunchRole(worker(dir), ws, { ...on(), CHIEF_AGENT_UID: "1001" })).rejects.toThrow(ROLE_STRONG_ERR);
  });
  it("every other worker: as workerRoleFor (null for a workspace agent, a repo worker, a lead)", async () => {
    expect(await workerLaunchRole({ ...worker(ws), spawnedBy: undefined }, ws, on())).toBeNull();
    expect(await workerLaunchRole({ ...worker(join(ws, "app")), repo: join(ws, "app") }, ws, on())).toBeNull();
    const lead = { id: "lead-research", kind: "lead", area: "research", repo: "", worktree: "/h", cwd: "/h/leads/research" } as unknown as AgentRecord;
    expect(await workerLaunchRole(lead, ws, on())).toBeNull();
  });
  // R3-D10: the workspace path itself can have the shape <x>/lead-work/<name>.
  it("a cwd that is the workspace folder is never a work folder, also when its path ends in lead-work/<name>", async () => {
    const odd = join(ws, WORK_FOLDER, "notes");
    await mkdir(odd, { recursive: true });
    const agent = { ...worker(odd), spawnedBy: undefined };
    expect(workFolderArea(agent, odd)).toBeNull();
    expect(workFolderArea({ ...agent, cwd: `${odd}/` }, odd)).toBeNull();
    expect(workFolderArea(agent, `${odd}/.`)).toBeNull();
    expect(workFolderArea(agent, ws)).toBe("notes");
    expect(await workerLaunchRole(agent, odd, on())).toBeNull();
    expect(await workerLaunchRole(agent, odd, { ...on(), CHIEF_AGENT_UID: "1001" })).toBeNull();
  });
});

describe("ensureAreaWorkDir", () => {
  it("makes the folder and its parent, mode 0700, and returns its path", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    expect(dir).toBe(areaWorkDir(ws, "research"));
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(ws, WORK_FOLDER))).mode & 0o777).toBe(0o700);
  });
  it("a second call keeps the folder and its files", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await writeFile(join(dir, "notes.md"), "kept");
    expect(await ensureAreaWorkDir(ws, "research")).toBe(dir);
    expect(await readdir(dir)).toEqual(["notes.md"]);
  });
  it("refuses an area name that fails AREA_RE and makes nothing", async () => {
    await expect(ensureAreaWorkDir(ws, "../etc")).rejects.toThrow();
    expect(await readdir(ws)).toEqual([]);
  });
  it("refuses a parent that is a link, and writes nothing where it points", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "chief-workdir-away-"));
    try {
      await symlink(elsewhere, join(ws, WORK_FOLDER));
      await expect(ensureAreaWorkDir(ws, "research")).rejects.toThrow(/link/);
      expect(await readdir(elsewhere)).toEqual([]);
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });
  it("refuses an area entry that is a link to a folder", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "chief-workdir-away-"));
    try {
      await mkdir(join(ws, WORK_FOLDER), { mode: 0o700 });
      await symlink(elsewhere, join(ws, WORK_FOLDER, "research"));
      await expect(ensureAreaWorkDir(ws, "research")).rejects.toThrow(/not a folder/);
    } finally { await rm(elsewhere, { recursive: true, force: true }); }
  });
  it("refuses an existing entry that is not a folder, and keeps it", async () => {
    await mkdir(join(ws, WORK_FOLDER), { mode: 0o700 });
    await writeFile(join(ws, WORK_FOLDER, "research"), "a file");
    await expect(ensureAreaWorkDir(ws, "research")).rejects.toThrow(/not a folder/);
    expect((await lstat(join(ws, WORK_FOLDER, "research"))).isFile()).toBe(true);
    // The parent as a file: refused too.
    await rm(join(ws, WORK_FOLDER), { recursive: true });
    await writeFile(join(ws, WORK_FOLDER), "a file");
    await expect(ensureAreaWorkDir(ws, "research")).rejects.toThrow(/not a folder/);
  });
  it("a workspace given through a link: the folder is made in the real workspace and passes the check", async () => {
    const via = `${ws}-via`;
    await symlink(ws, via);
    try {
      expect(await ensureAreaWorkDir(via, "research")).toBe(areaWorkDir(via, "research"));
      expect((await stat(areaWorkDir(ws, "research"))).isDirectory()).toBe(true);
    } finally { await rm(via, { force: true }); }
  });
  it("refuses a parent that holds a .git entry (a project with the folder's name)", async () => {
    await mkdir(join(ws, WORK_FOLDER, ".git"), { recursive: true });
    await expect(ensureAreaWorkDir(ws, "research")).rejects.toThrow(/in use/);
    expect(await readdir(join(ws, WORK_FOLDER))).toEqual([".git"]);
  });
});

// The repos list and the Changes scan never take the work folder for a project, also when
// it holds many files.
describe("the work folder is not a project", () => {
  beforeEach(async () => {
    const app = join(ws, "app");
    await mkdir(app);
    await run("git", ["-C", app, "init", "-q", "-b", "main"]);
    await run("git", ["-C", app, "config", "user.email", "t@t"]);
    await run("git", ["-C", app, "config", "user.name", "t"]);
    await writeFile(join(app, "a.txt"), "one\n");
    await run("git", ["-C", app, "add", "-A"]);
    await run("git", ["-C", app, "commit", "-q", "-m", "one"]);
    await writeFile(join(app, "a.txt"), "two\n");
    const dir = await ensureAreaWorkDir(ws, "research");
    await mkdir(join(dir, "sub"));
    await Promise.all(Array.from({ length: 1000 }, (_, i) => writeFile(join(dir, i % 2 ? "sub" : "", `f${i}.md`), `# ${i}\n`)));
  });

  it("GET /api/repos lists only the project", async () => {
    const store = new SessionStore(await mkdtemp(join(tmpdir(), "chief-workdir-store-")));
    const app = Fastify();
    registerAgentApi(app, { terminals: { kill: () => {} } as never, store, hub: new EventHub(), workspaceDir: ws });
    const res = await app.inject({ method: "GET", url: "/api/repos" });
    expect(res.statusCode).toBe(200);
    expect(res.json().repos.map((r: { name: string }) => r.name)).toEqual(["app"]);
  });

  it("the workspace Changes scan lists only the project's change", async () => {
    expect((await workspaceChangedFiles(ws)).map((f) => f.rel)).toEqual(["app/a.txt"]);
  });

  // R3-D4: a work folder that became a git repo after the spawn check (git init in it, a
  // GitHub origin) is still not a project: both lists skip it by its name.
  it("a work folder made a git repo with a GitHub origin: not in the repos lists, not in the Changes scan", async () => {
    const wf = join(ws, WORK_FOLDER);
    await run("git", ["-C", wf, "init", "-q", "-b", "main"]);
    await run("git", ["-C", wf, "remote", "add", "origin", "git@github.com:someone/notes.git"]);
    const store = new SessionStore(await mkdtemp(join(tmpdir(), "chief-workdir-store-")));
    const app = Fastify();
    registerAgentApi(app, { terminals: { kill: () => {} } as never, store, hub: new EventHub(), workspaceDir: ws });
    const res = await app.inject({ method: "GET", url: "/api/repos" });
    expect(res.json().repos.map((r: { name: string }) => r.name)).toEqual(["app"]);
    expect((await workspaceChangedFiles(ws)).map((f) => f.rel)).toEqual(["app/a.txt"]);
    expect((await ghListRepos(ws)).map((r) => r.name)).toEqual([]);
  });

  it("the Files view's Changes of the work folder: no git, no change", async () => {
    const app = Fastify();
    registerFilesApi(app, { workspaceDir: ws });
    const res = await app.inject({ method: "GET", url: `/api/files/changes?root=${encodeURIComponent(areaWorkDir(ws, "research"))}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ changes: [], git: false });
  });
});

describe("workFiles: the list of a work folder", () => {
  it("the regular files of the folder and its sub-folders, by path; no link, no name with a dot in front", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await mkdir(join(dir, "sources", "old"), { recursive: true });
    await mkdir(join(dir, ".choibot", "uploads"), { recursive: true });
    await mkdir(join(ws, "app"));
    for (const f of ["report.md", "a.csv", "sources/one.md", "sources/old/two.md", ".hidden", ".choibot/uploads/p.png"]) await writeFile(join(dir, f), "x");
    await writeFile(join(ws, "app", "secret.txt"), "x");
    await symlink(join(ws, "app"), join(dir, "app"));
    await symlink(join(ws, "app", "secret.txt"), join(dir, "secret.txt"));
    expect(await workFiles(dir)).toEqual(["a.csv", "report.md", "sources/old/two.md", "sources/one.md"]);
  });
  it("an empty or missing folder: no file", async () => {
    expect(await workFiles(await ensureAreaWorkDir(ws, "research"))).toEqual([]);
    expect(await workFiles(join(ws, "none"))).toEqual([]);
  });
  it("stops at its limit", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await Promise.all(Array.from({ length: 12 }, (_, i) => writeFile(join(dir, `f${i}`), "")));
    expect(await workFiles(dir, 10)).toHaveLength(10);
  });
  it("the documents of a folder come before its other files at the limit", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await Promise.all(Array.from({ length: 40 }, (_, i) => writeFile(join(dir, `a${i}.html`), "")));
    await writeFile(join(dir, "report.md"), "");
    await writeFile(join(dir, "z.MD"), "");
    const list = await workFiles(dir, 5);
    expect(list).toHaveLength(5);
    expect(list).toEqual(expect.arrayContaining(["report.md", "z.MD"]));
  });
});

// An agent in a work folder (a role lead's worker) has no git: its Changes, diff and git state
// are empty, and a discard never reverts a file of a project in the workspace.
describe("the agent routes of a worker in the work folder", () => {
  let storeDir: string;
  beforeEach(async () => {
    const app = join(ws, "app");
    await mkdir(app);
    await run("git", ["-C", app, "init", "-q", "-b", "main"]);
    await run("git", ["-C", app, "config", "user.email", "t@t"]);
    await run("git", ["-C", app, "config", "user.name", "t"]);
    await writeFile(join(app, "a.txt"), "one\n");
    await run("git", ["-C", app, "add", "-A"]);
    await run("git", ["-C", app, "commit", "-q", "-m", "one"]);
    await writeFile(join(app, "a.txt"), "two\n");
    storeDir = await mkdtemp(join(tmpdir(), "chief-workdir-store-"));
  });
  afterEach(async () => { await rm(storeDir, { recursive: true, force: true }); });

  async function withAgent(cwd: string) {
    const store = new SessionStore(storeDir);
    const id = randomUUID();
    const rec: AgentRecord = {
      id, label: "w", repo: "", worktree: cwd, branch: "", baseBranch: "", sessionId: null,
      hookToken: randomUUID(), status: "idle", createdAt: 1, cwd, runtime: "claude",
    };
    await store.save(rec);
    const app = Fastify();
    registerAgentApi(app, { terminals: { kill: () => {}, has: () => false } as never, store, hub: new EventHub(), workspaceDir: ws });
    return { app, id };
  }

  it("a role worker: the files of its work folder, an empty diff, no git state, and a discard is refused and keeps the file", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await writeFile(join(dir, "notes.md"), "# kept\n");
    const { app, id } = await withAgent(dir);
    expect((await app.inject({ method: "GET", url: `/api/agents/${id}/changed` })).json())
      .toEqual({ files: [{ rel: "notes.md", path: join(dir, "notes.md"), status: "untracked", state: "untracked" }] });
    expect((await app.inject({ method: "GET", url: `/api/agents/${id}/diff` })).json()).toEqual({ diff: "" });
    expect((await app.inject({ method: "GET", url: `/api/agents/${id}/git` })).json().git.error).toBe(true);
    const d = await app.inject({ method: "POST", url: `/api/agents/${id}/discard-file`, payload: { rel: "app/a.txt" } });
    expect(d.statusCode).toBe(400);
    expect(await readFile(join(ws, "app", "a.txt"), "utf8")).toBe("two\n");
    expect(await readFile(join(dir, "notes.md"), "utf8")).toBe("# kept\n");
  });

  it("a role worker's record says that its folder is a work folder; no other record does", async () => {
    const mark = async (cwd: string) => {
      const { app, id } = await withAgent(cwd);
      const one = (await app.inject({ method: "GET", url: `/api/agents/${id}` })).json();
      const all = (await app.inject({ method: "GET", url: "/api/agents" })).json().sessions.find((r: { id: string }) => r.id === id);
      expect(all.workFolder).toBe(one.workFolder);
      return one.workFolder;
    };
    expect(await mark(await ensureAreaWorkDir(ws, "research"))).toBe(true);
    for (const cwd of [ws, join(ws, "app")]) expect(await mark(cwd), cwd).toBeUndefined();
  });

  it("strong protection: no list of the work folder", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await writeFile(join(dir, "notes.md"), "# kept\n");
    const { app, id } = await withAgent(dir);
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" })) vi.stubEnv(k, v);
    try { expect((await app.inject({ method: "GET", url: `/api/agents/${id}/changed` })).json()).toEqual({ files: [] }); }
    finally { vi.unstubAllEnvs(); }
  });

  // R3-D3: a record with no repo whose folder is not the workspace (by its resolved path) has no
  // git: after a change of the workspace setting, its worker never reads or reverts the projects.
  it("a worker of another workspace's work folder, or of any folder that is not the workspace: no change, an empty diff, a discard refused", async () => {
    const old = await mkdtemp(join(tmpdir(), "chief-workdir-old-"));
    try {
      for (const cwd of [await ensureAreaWorkDir(old, "research"), old, join(ws, "app")]) {
        const { app, id } = await withAgent(cwd);
        expect((await app.inject({ method: "GET", url: `/api/agents/${id}/changed` })).json(), cwd).toEqual({ files: [] });
        expect((await app.inject({ method: "GET", url: `/api/agents/${id}/diff` })).json(), cwd).toEqual({ diff: "" });
        const d = await app.inject({ method: "POST", url: `/api/agents/${id}/discard-file`, payload: { rel: "app/a.txt" } });
        expect(d.statusCode, cwd).toBe(400);
        expect(await readFile(join(ws, "app", "a.txt"), "utf8")).toBe("two\n");
      }
    } finally { await rm(old, { recursive: true, force: true }); }
  });

  it("a workspace agent whose cwd is the workspace in another form (a trailing slash, a dot part) keeps today's view", async () => {
    for (const cwd of [`${ws}/`, `${ws}/./`]) {
      const { app, id } = await withAgent(cwd);
      expect((await app.inject({ method: "GET", url: `/api/agents/${id}/changed` })).json().files.map((f: { rel: string }) => f.rel), cwd).toEqual(["app/a.txt"]);
    }
  });

  it("a workspace agent at the workspace root keeps today's view of the projects' changes", async () => {
    const { app, id } = await withAgent(ws);
    expect((await app.inject({ method: "GET", url: `/api/agents/${id}/changed` })).json().files.map((f: { rel: string }) => f.rel)).toEqual(["app/a.txt"]);
  });
});

// Task 3a.4: no path deletes the work folder. The worker's record has the work folder as its
// cwd and worktree; each removal below keeps the folder and the file in it.
describe("nothing deletes the work folder", () => {
  let storeDir: string;
  let home: string;
  beforeEach(async () => {
    storeDir = await mkdtemp(join(tmpdir(), "chief-workdir-store-"));
    home = await mkdtemp(join(tmpdir(), "chief-workdir-lead-"));
  });
  afterEach(async () => {
    await rm(storeDir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it("discard, close and delete of a role worker, then close and delete of its lead", async () => {
    const dir = await ensureAreaWorkDir(ws, "research");
    await writeFile(join(dir, "result.md"), "# result\n");
    const kept = async (step: string) => {
      expect((await stat(dir)).isDirectory(), step).toBe(true);
      expect(await readFile(join(dir, "result.md"), "utf8"), step).toBe("# result\n");
    };
    const store = new SessionStore(storeDir);
    const id = randomUUID();
    const base = { branch: "", baseBranch: "", sessionId: null, status: "idle" as const, createdAt: 1, runtime: "claude" as const };
    await store.save({ ...base, id, label: "w", repo: "", worktree: dir, cwd: dir, hookToken: randomUUID(), spawnedBy: "lead-research" });
    await store.save({ ...base, id: "lead-research", label: "lead", kind: "lead", area: "research", repo: "", worktree: home, cwd: home, hookToken: randomUUID() });
    const app = Fastify();
    registerAgentApi(app, { terminals: { kill: () => {}, has: () => false } as never, store, hub: new EventHub(), workspaceDir: ws });
    for (const [step, url] of [
      ["discard", `/api/agents/${id}/discard`],
      ["close", `/api/agents/${id}/close`],
      ["delete", `/api/agents/${id}/delete`],
      ["lead close", "/api/agents/lead-research/close"],
      ["lead delete", "/api/agents/lead-research/delete"],
    ] as const) {
      const r = await app.inject({ method: "POST", url });
      expect(r.statusCode, `${step}: ${r.body}`).toBeLessThan(500);
      await kept(step);
    }
    expect(await store.load(id)).toBeNull();
  });
});
