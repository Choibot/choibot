import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderCtx, folderOwner, listProjects, projectDirName, projectRoots, subFile, subFiles, type AgentInfo } from "./finder.js";

const S1 = "11111111-2222-3333-4444-555555555555";
const S2 = "66666666-7777-8888-9999-000000000000";
let tmp: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "usage-find-")); tmp.push(d); return d; };
afterEach(() => { for (const d of tmp) rmSync(d, { recursive: true, force: true }); tmp = []; });

describe("projectRoots", () => {
  it("counts a symlinked root one time, and an account with no projects folder not at all", async () => {
    const d = dir();
    const real = join(d, "real-projects");
    mkdirSync(real);
    const home = join(d, "claude");
    mkdirSync(home);
    symlinkSync(real, join(home, "projects"));
    const acc = join(d, "accounts");
    for (const a of ["one", "two", "three"]) mkdirSync(join(acc, a), { recursive: true });
    symlinkSync(real, join(acc, "one", "projects"));
    symlinkSync(real, join(acc, "two", "projects"));
    const own = join(acc, "three", "projects");
    mkdirSync(own);
    const roots = await projectRoots({ CLAUDE_CONFIG_DIR: home, CLAUDE_ACCOUNTS_DIR: acc });
    expect(roots.sort()).toEqual([own, real].sort());
  });
});

describe("listProjects", () => {
  it("lists session and sub-agent files newest first, follows no link, skips old files", async () => {
    const root = dir();
    const p = join(root, "-ws-repo");
    mkdirSync(join(p, S1, "subagents"), { recursive: true });
    writeFileSync(join(p, `${S1}.jsonl`), "{}\n");
    writeFileSync(join(p, S1, "subagents", "agent-a1.jsonl"), "{}\n");
    writeFileSync(join(p, S1, "subagents", "agent-a1.meta.json"), "{}");
    writeFileSync(join(p, `${S2}.jsonl`), "{}\n");
    writeFileSync(join(p, "notes.txt"), "x");
    const old = Date.now() / 1000 - 90 * 86400;
    utimesSync(join(p, `${S2}.jsonl`), old, old);
    const now = Date.now() / 1000;
    utimesSync(join(p, `${S1}.jsonl`), now - 10, now - 10);
    // A linked project folder and a linked session file are not followed.
    const outside = dir();
    mkdirSync(join(outside, "x"));
    writeFileSync(join(outside, "x", `${S2}.jsonl`), "{}\n");
    symlinkSync(join(outside, "x"), join(root, "-linked"));
    symlinkSync(join(outside, "x", `${S2}.jsonl`), join(p, "66666666-7777-8888-9999-00000000000a.jsonl"));
    const got = await listProjects([root], Date.now() - 62 * 86400_000);
    expect(got.map((f) => [f.dir, f.session, f.sub, f.path.slice(root.length)])).toEqual([
      ["-ws-repo", S1, true, `/-ws-repo/${S1}/subagents/agent-a1.jsonl`],
      ["-ws-repo", S1, false, `/-ws-repo/${S1}.jsonl`],
    ]);
  });

  it("gives nothing for a root that is not there", async () => {
    expect(await listProjects([join(dir(), "none")], 0)).toEqual([]);
  });
});

describe("sub-agent files", () => {
  it("lists the files of a session folder, and makes the path of one id", async () => {
    const d = dir();
    mkdirSync(join(d, S1, "subagents"), { recursive: true });
    writeFileSync(join(d, S1, "subagents", "agent-b2.jsonl"), "");
    expect(await subFiles(join(d, S1))).toEqual([join(d, S1, "subagents", "agent-b2.jsonl")]);
    expect(await subFiles(join(d, S2))).toEqual([]);
    expect(subFile(join(d, `${S1}.jsonl`), "b2")).toBe(join(d, S1, "subagents", "agent-b2.jsonl"));
    expect(subFile(join(d, `${S1}.jsonl`), "../x")).toBeNull();
  });
});

describe("folderOwner", () => {
  const ws = "/srv/ws";
  const agents: Record<string, AgentInfo> = {
    "aaaaaaaa-0000-0000-0000-000000000001": { k: "lead", ar: "web", f: projectDirName("/srv/homes/leads/web/agent") },
    "bbbbbbbb-0000-0000-0000-000000000002": { k: "worker", ar: "web", f: projectDirName(`${ws}/app/.agent-worktrees/agent-bbbbbbbb`) },
    "cccccccc-0000-0000-0000-000000000003": { k: "worker", ar: "data", f: projectDirName(`${ws}/app/.agent-worktrees/fix-cccccccc/sub`) },
    "dddddddd-0000-0000-0000-000000000004": { k: "master", f: projectDirName("/srv/homes/fleet-master/agent") },
    "eeeeeeee-0000-0000-0000-000000000005": { k: "worker", f: projectDirName(ws) },
    "ffffffff-0000-0000-0000-000000000006": { k: "worker", ar: "web", f: projectDirName(ws) },
  };
  const ctx = folderCtx(agents, { workspaceDir: ws, worktreeRoot: ".agent-worktrees", areas: ["web", "web-shop", "data"] });

  it("finds the one agent of a folder", () => {
    expect(folderOwner(projectDirName("/srv/homes/leads/web/agent"), ctx)).toEqual({ rank: 2, owner: { agent: "aaaaaaaa-0000-0000-0000-000000000001", kind: "lead", area: "web" } });
    expect(folderOwner(projectDirName("/srv/homes/fleet-master/agent"), ctx)?.owner.kind).toBe("master");
    expect(folderOwner(projectDirName(`${ws}/app/.agent-worktrees/agent-bbbbbbbb`), ctx)?.rank).toBe(2);
  });

  it("finds a worktree by the first 8 characters of the id", () => {
    expect(folderOwner(projectDirName(`${ws}/app/.agent-worktrees/fix-cccccccc`), ctx)).toEqual({ rank: 3, owner: { agent: "cccccccc-0000-0000-0000-000000000003", kind: "worker", area: "data" } });
    // An unknown id under the workspace is "Other agents".
    expect(folderOwner(projectDirName(`${ws}/app/.agent-worktrees/agent-12345678`), ctx)).toEqual({ rank: 6, owner: { kind: "other" } });
  });

  it("gives the work folder of an area to a worker of that area (the longest area name first)", () => {
    expect(folderOwner(projectDirName(`${ws}/lead-work/web`), ctx)).toEqual({ rank: 4, owner: { kind: "worker", area: "web" } });
    expect(folderOwner(projectDirName(`${ws}/lead-work/web-shop/x`), ctx)).toEqual({ rank: 4, owner: { kind: "worker", area: "web-shop" } });
  });

  it("gives the workspace (a folder of two agents) to Other agents, and no owner outside it", () => {
    expect(folderOwner(projectDirName(ws), ctx)).toEqual({ rank: 6, owner: { kind: "other" } });
    expect(folderOwner(projectDirName("/home/person/own-project"), ctx)).toBeNull();
    expect(folderOwner(projectDirName("/srv/wsx"), ctx)).toBeNull();
  });
});
