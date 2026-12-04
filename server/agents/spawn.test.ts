import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnAgent, type SpawnDeps } from "./spawn.js";
import { SessionStore } from "./store.js";
import { EventHub, type ConsoleEvent } from "../events.js";
import { agentPrompt, widgetsPrompt } from "./argv.js";
import { buildMethodWorker } from "./method.js";
import { secretsBrief } from "../../bin/lib/secret-brief.mjs";
import { resolveWidgetsDataDir } from "../widgets/paths.js";
import { codexRuntime } from "./runtimes/codex.js";
import { claudeRuntime } from "./runtimes/claude.js";
import { onboardedLaunch } from "./runtimes/claude-trust.js";
import { CLAUDE_CNTRL_LINE, CLAUDE_DASH_LINE, CLAUDE_LONG_LINE, CLAUDE_URL_LINE, CLAUDE_WORD_LINE } from "./runtimes/claude-commands.js";
import type { HelperLaunch } from "./launch.js";
import { NO_MERGE_RULE, NO_OUTWARD_RULE, BRAIN_PROMPT_HEAD } from "../chief/brain/prompt.js";
import { AreaStore } from "../chief/leads/areas.js";
import { roleById } from "../chief/leads/roles.js";
import { ROLE_WORKER_NO_ROLE_ERR, ensureAreaWorkDir } from "../chief/leads/workdir.js";
import { msgPrompt, workerMsgLine } from "../chief/messages/prompt.js";
import { queueAgentPrompt } from "../chief/queue/prompt.js";
import { remindAgentPrompt } from "../chief/remind/prompt.js";
import { RuleStore } from "../chief/brain/store.js";
import { CHIEF_PROMPT_REV, chiefCli, chiefPaths } from "../chief/paths.js";
import { chiefCurrent } from "../chief/chiefaccount.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";

const run = promisify(execFile);

async function setup() {
  const workspaceDir = await mkdtemp(join(tmpdir(), "spawn-ws-"));
  const repo = join(workspaceDir, "myrepo");
  await run("git", ["init", "-b", "main", repo]);
  await run("git", ["-C", repo, "commit", "--allow-empty", "-m", "init"]);
  // A repo with a remote: a repo with no remote gets other prompt texts.
  await run("git", ["-C", repo, "remote", "add", "origin", "https://example.invalid/app.git"]);
  const storeDir = await mkdtemp(join(tmpdir(), "spawn-store-"));
  const store = new SessionStore(storeDir);
  const hub = new EventHub();
  const events: ConsoleEvent[] = [];
  hub.subscribe((e) => events.push(e));
  type Spawned = { id: string; cwd: string; args: string[]; env?: Record<string, string>; command?: string; helperLaunch?: HelperLaunch };
  const spawned: Spawned[] = [];
  const terminals = { spawn: (o: Spawned) => { spawned.push(o); }, kill: () => {} };
  const deps: SpawnDeps = {
    terminals: terminals as unknown as SpawnDeps["terminals"], store, hub,
    workspaceDir, worktreeRoot: join(workspaceDir, ".wt"), port: 3100,
  };
  return {
    deps, repo, store, storeDir, events, spawned,
    cleanup: async () => {
      await rm(workspaceDir, { recursive: true, force: true });
      await rm(storeDir, { recursive: true, force: true });
    },
  };
}

describe("spawnAgent", () => {
  it("a claude spawn carries the onboarding launcher for the helper route; a codex spawn none", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { prompt: "the task", runtime: "claude" });
      if (!r.ok) throw new Error("spawn failed");
      const s = t.spawned[0];
      expect(s.command).toBe(claudeRuntime.bin());
      expect(s.helperLaunch).toEqual({ verb: "spawn", ...onboardedLaunch(claudeRuntime.bin(), s.args) });
      expect(s.args).toContain("the task");
      expect(codexRuntime.helperLaunch).toBeUndefined();
    } finally { await t.cleanup(); }
  });

  it("records spawnedBy only when the request carries it", async () => {
    const t = await setup();
    try {
      const withBy = await spawnAgent(t.deps, { prompt: "x y", spawnedBy: "lead-app-shop" });
      const without = await spawnAgent(t.deps, { prompt: "x y" });
      if (!withBy.ok || !without.ok) throw new Error("spawn failed");
      expect((await t.store.load(withBy.id))!.spawnedBy).toBe("lead-app-shop");
      expect("spawnedBy" in (await t.store.load(without.id))!).toBe(false);
    } finally { await t.cleanup(); }
  });

  it("an issue agent and the first agent wait for a known sign-out as a worker does: a record, no session, the task kept", async () => {
    const t = await setup();
    try {
      const out = { ...t.deps, hold: async () => true };
      const issue = await spawnAgent(out, { repo: t.repo, prompt: "Fix this issue", runtime: "claude", kind: "issue", issueId: "t7", label: "issue: x" });
      const first = await spawnAgent(out, { repo: t.repo, prompt: "the first task", label: "First agent" });
      if (!issue.ok || !first.ok) throw new Error("spawn failed");
      expect(issue).toMatchObject({ status: "idle", waitsLogin: { until: null, signin: true } });
      expect(first).toMatchObject({ status: "idle", waitsLogin: { until: null, signin: true } });
      expect((await t.store.load(issue.id))!.waitsLogin).toEqual({ until: null, prompt: "Fix this issue", signin: true });
      expect((await t.store.load(first.id))!.waitsLogin).toEqual({ until: null, prompt: "the first task", signin: true });
      expect(t.spawned).toHaveLength(0);
      // Signed in: it starts at once, as before.
      const now = await spawnAgent({ ...t.deps, hold: async () => false }, { repo: t.repo, prompt: "Fix it", runtime: "claude", kind: "issue", issueId: "t8" });
      if (!now.ok) throw new Error("spawn failed");
      expect(now.waitsLogin).toBeUndefined();
      expect(t.spawned).toHaveLength(1);
    } finally { await t.cleanup(); }
  });

  it("launches an issue agent: kind, issueId, label, and the issue system prompt", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, {
        repo: t.repo, prompt: "Fix this issue", runtime: "claude",
        kind: "issue", issueId: "t42", label: "issue: login broken",
      });
      expect(r).toMatchObject({ ok: true, status: "running" });
      if (!r.ok) throw new Error("unreachable");
      const rec = await t.store.load(r.id);
      expect(rec).toMatchObject({ kind: "issue", issueId: "t42", label: "issue: login broken", runtime: "claude", repo: t.repo, baseBranch: "main" });
      const args = t.spawned[0].args;
      expect(args.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length))
        .toBe(agentPrompt({ id: r.id, repo: t.repo, kind: "issue" }, resolveWidgetsDataDir(), undefined, undefined, true));
      expect(args[args.length - 1]).toBe("Fix this issue");
      expect(t.events).toContainEqual({ type: "agent-status", agentId: r.id, status: "running" });
    } finally { await t.cleanup(); }
  });

  it("keeps a normal agent free of kind/issueId and on the plain shared-docs prompt", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const rec = await t.store.load(r.id);
      expect(rec?.kind).toBeUndefined();
      expect(rec?.issueId).toBeUndefined();
      expect(rec?.label).toBe("do it");
      const args = t.spawned[0].args;
      expect(args.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length))
        .toBe(agentPrompt({ id: r.id, repo: t.repo }, resolveWidgetsDataDir(), undefined, undefined, true));
    } finally { await t.cleanup(); }
  });

  it("gives a workspace agent the widgets prompt only", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { prompt: "look around" });
      if (!r.ok) throw new Error(r.error);
      const args = t.spawned[0].args;
      expect(args.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length))
        .toBe(widgetsPrompt(`${resolveWidgetsDataDir()}/${r.id}`, { cli: chiefCli(process.cwd()) }));
    } finally { await t.cleanup(); }
  });

  it("gives a codex agent the same prompt through its AGENTS.md", async () => {
    const t = await setup();
    const prev = process.env.CODEX_EXECUTABLE;
    // Fail plugin registration fast instead of shelling out to the real CLI.
    process.env.CODEX_EXECUTABLE = `${t.deps.workspaceDir}/no-such-codex`;
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "x y", runtime: "codex" });
      if (!r.ok) throw new Error(r.error);
      const home = t.spawned[0].env?.CODEX_HOME;
      expect(home).toBeTruthy();
      const md = await readFile(`${home}/AGENTS.md`, "utf8");
      expect(md).toContain(agentPrompt({ id: r.id, repo: t.repo }, resolveWidgetsDataDir()));
      // Its hooks can fail: a kept first message would go again at each start (store.ts).
      const rec = (await t.store.load(r.id))!;
      expect(rec.firstPrompt).toBeUndefined();
      expect(rec.firstPromptAt).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.CODEX_EXECUTABLE;
      else process.env.CODEX_EXECUTABLE = prev;
      await t.cleanup();
    }
  });

  it("model: one alias is stored and passed as --model; none: the setting (opus when not set); a bad one or a codex agent: 400 and no record", async () => {
    const t = await setup();
    try {
      const withModel = await spawnAgent(t.deps, { prompt: "x y", model: " sonnet " });
      const without = await spawnAgent(t.deps, { prompt: "x y", model: "" });
      vi.stubEnv("AGENT_MODEL", "haiku");
      const onSetting = await spawnAgent(t.deps, { prompt: "x y" });
      vi.unstubAllEnvs();
      if (!withModel.ok || !without.ok || !onSetting.ok) throw new Error("spawn failed");
      expect((await t.store.load(withModel.id))!.model).toBe("sonnet");
      expect("model" in (await t.store.load(without.id))!).toBe(false);
      const args = (id: string) => t.spawned.find((x) => x.id === id)!.args;
      expect(args(withModel.id).slice(0, 2)).toEqual(["--model", "sonnet"]);
      expect(args(without.id).slice(0, 2)).toEqual(["--model", "opus"]);
      expect(args(onSetting.id).slice(0, 2)).toEqual(["--model", "haiku"]);
      for (const model of ["gpt-5", "claude-opus-5-5", 3]) {
        expect(await spawnAgent(t.deps, { prompt: "x y", model })).toEqual({ ok: false, code: 400, error: "model must be one of fable, opus, sonnet, haiku" });
      }
      expect(await spawnAgent(t.deps, { prompt: "x y", model: "haiku", runtime: "codex" })).toEqual({ ok: false, code: 400, error: "model is for a Claude agent only" });
      expect(await t.store.list()).toHaveLength(3);
    } finally { await t.cleanup(); }
  });
  it("a prompt of one plain word, an address or a hyphen at the start, a control character or more than 131071 bytes: 400 with one line for the user; no record, no worktree, no start", async () => {
    const t = await setup();
    try {
      // Second read N2: the check comes before any side effect. A post-checkout hook of the repo
      // (git worktree add runs it) writes a mark for each worktree that is made.
      const marks = join(t.repo, ".git", "worktrees-made");
      await writeFile(join(t.repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho made >> '${marks}'\n`, { mode: 0o755 });
      const cases: [string, string][] = [
        ["doctor", CLAUDE_WORD_LINE], [" attach\n", CLAUDE_WORD_LINE], ["hi", CLAUDE_WORD_LINE],
        ["cc://host", CLAUDE_URL_LINE], ["--handle-uri", CLAUDE_DASH_LINE],
        // The text rule of the helper's text_ok (runtimes/claude-commands.ts), before the forms.
        ["fix \u001b[31mthe bug", CLAUDE_CNTRL_LINE], ["two\r\nlines here", CLAUDE_CNTRL_LINE], ["doctor\u000b", CLAUDE_CNTRL_LINE],
        ["a".repeat(131072), CLAUDE_LONG_LINE], ["é".repeat(65536), CLAUDE_LONG_LINE],
      ];
      for (const [prompt, line] of cases) {
        expect(await spawnAgent(t.deps, { prompt }), JSON.stringify(prompt)).toEqual({ ok: false, code: 400, error: line });
        expect(await spawnAgent(t.deps, { repo: t.repo, prompt }), JSON.stringify(prompt)).toEqual({ ok: false, code: 400, error: line });
      }
      expect(await t.store.list()).toEqual([]);
      expect(t.spawned).toEqual([]);
      const { stdout } = await run("git", ["-C", t.repo, "worktree", "list", "--porcelain"]);
      expect(stdout.split("\n").filter((l) => l.startsWith("worktree "))).toHaveLength(1);
      expect(existsSync(marks)).toBe(false);
      // The mark works: a start in the repo with more than one word makes one worktree.
      const ok = await spawnAgent(t.deps, { repo: t.repo, prompt: "doctor please" });
      expect(ok.ok).toBe(true);
      expect(existsSync(marks)).toBe(true);
      // A codex agent reads its prompt in another way: not refused.
      const c = await spawnAgent(t.deps, { prompt: "doctor", runtime: "codex" });
      expect(c.ok).toBe(true);
      const cc = await spawnAgent(t.deps, { prompt: "fix \u001b[31mthe bug", runtime: "codex" });
      expect(cc.ok).toBe(true);
      // The most that one argv word holds: a start.
      const most = await spawnAgent(t.deps, { prompt: `${"é".repeat(65535)}a` });
      if (!most.ok) throw new Error(most.error);
      expect(t.spawned.at(-1)?.args.at(-1)).toBe(`${"é".repeat(65535)}a`);
      // More than one word: a start, with the prompt after "--".
      const r = await spawnAgent(t.deps, { prompt: "doctor please" });
      if (!r.ok) throw new Error(r.error);
      expect(t.spawned.at(-1)?.args.slice(-2)).toEqual(["--", "doctor please"]);
    } finally { await t.cleanup(); }
  });

  it("rejects an unknown repo with 400 and leaves no record", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: "/nope", prompt: "x y" });
      expect(r).toEqual({ ok: false, code: 400, error: "unknown repo" });
      expect(await t.store.list()).toEqual([]);
    } finally { await t.cleanup(); }
  });
});

// Spec §5.2: with chiefActive() the agent env carries its identity and the
// record its prompt revision; flag off (or misconfigured) both stay as today.
describe("spawnAgent chief identity", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  function chiefOn() {
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    vi.stubEnv("CHIEF_CONSOLE_URL", "http://127.0.0.1:4999");
  }

  async function recordKeys(storeDir: string, id: string): Promise<string[]> {
    return Object.keys(JSON.parse(await readFile(join(storeDir, `${id}.json`), "utf8")));
  }

  it("flag off: no env for a default-account claude agent and no chiefRev or chiefAs key on the record", async () => {
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      expect(t.spawned[0].env).toBeUndefined();
      expect(await recordKeys(t.storeDir, r.id)).not.toContain("chiefRev");
      expect(await recordKeys(t.storeDir, r.id)).not.toContain("chiefAs");
    } finally { await t.cleanup(); }
  });

  it("flag on: env carries CHOIBOT_AGENT_ID/CHOIBOT_AGENT_PASS and the record chiefRev and chiefAs (the account of this start)", async () => {
    chiefOn();
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const rec = await t.store.load(r.id);
      if (!rec) throw new Error("no record");
      expect(t.spawned[0].env).toEqual({ CHOIBOT_AGENT_ID: r.id, CHOIBOT_AGENT_PASS: rec.hookToken });
      expect(rec.chiefRev).toBe(CHIEF_PROMPT_REV);
      // No helper in this test: the console's own account.
      expect(rec.chiefAs).toBe("console");
      expect(chiefCurrent(rec)).toBe(true);
    } finally { await t.cleanup(); }
  });

  // A spawn makes a worker (a random id): with the second account set, the argv still has no
  // --setting-sources (runtimes/claude.ts noProjectSources, chief/chiefids.ts).
  it("the second account set: a spawned worker reads its project sources as before", async () => {
    chiefOn();
    vi.stubEnv("CHIEF_PERSISTENT_UID", "4343");
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      expect(t.spawned[0].args).not.toContain("--setting-sources");
      const a = t.spawned[0].args;
      expect(JSON.parse(await readFile(a[a.indexOf("--settings") + 1], "utf8")).pluginConfigs).toBeUndefined();
    } finally { await t.cleanup(); }
  });

  it("flag on: claude argv carries --system-prompt-snapshot off; flag off: it does not", async () => {
    const off = await setup();
    try {
      const r = await spawnAgent(off.deps, { repo: off.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      expect(off.spawned[0].args).not.toContain("--system-prompt-snapshot");
    } finally { await off.cleanup(); }
    chiefOn();
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const a = t.spawned[0].args;
      expect(a).toContain("--system-prompt-snapshot");
      expect(a[a.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
      expect(a.indexOf("--system-prompt-snapshot")).toBe(a.indexOf("--dangerously-skip-permissions") + 1);
    } finally { await t.cleanup(); }
  });

  // The build method (method.ts) is on with no AGENT_SPEC_FIRST key: a repo agent gets its text.
  it("--append-system-prompt: flag on carries NO_MERGE_RULE; flag off equals agentPrompt(rec, root) with the build method", async () => {
    const promptOf = (a: string[]) => a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
    const off = await setup();
    try {
      const r = await spawnAgent(off.deps, { repo: off.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const rec = await off.store.load(r.id);
      if (!rec) throw new Error("no record");
      expect(promptOf(off.spawned[0].args)).toBe(agentPrompt(rec, resolveWidgetsDataDir(), undefined, undefined, true));
    } finally { await off.cleanup(); }
    chiefOn();
    const on = await setup();
    try {
      const r = await spawnAgent(on.deps, { repo: on.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      expect(promptOf(on.spawned[0].args)).toContain(NO_MERGE_RULE);
    } finally { await on.cleanup(); }
  });

  // Leads with a role (task 3a.3): a role lead's worker gets the role prompt at its start.
  it("flag on: the worker of a role lead gets the role's rules and the rule against outward acts; an unreadable areas.json fails the start", async () => {
    chiefOn();
    const data = await mkdtemp(join(tmpdir(), "spawn-role-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    const areas = new AreaStore(chiefPaths(data).areas, { exists: async () => true });
    await areas.setRole("research", "research");
    await areas.set("research", { repos: [], leadId: "lead-research" });
    const t = await setup();
    try {
      const workDir = await ensureAreaWorkDir(t.deps.workspaceDir, "research");
      const r = await spawnAgent(t.deps, { repo: "", workDir, spawnedBy: "lead-research", prompt: "find out" });
      if (!r.ok) throw new Error(r.error);
      const a = t.spawned[0].args;
      const sp = a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
      expect(sp).toContain(roleById("research")!.workerRules);
      expect(sp).toContain(NO_OUTWARD_RULE);
      expect(sp).not.toContain(NO_MERGE_RULE);
      // The record's spawnedBy reaches the prompt: the report line to the lead.
      expect(sp).toContain(`## Messages\n${msgPrompt(chiefCli(process.cwd()))}\n${workerMsgLine(chiefCli(process.cwd()), false)}`);
      // A worker of the user with no repo keeps the code prompt, with no report line.
      const u = await spawnAgent(t.deps, { repo: "", prompt: "do it" });
      if (!u.ok) throw new Error(u.error);
      const b = t.spawned[1].args;
      const usp = b.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
      expect(usp).toContain(NO_MERGE_RULE);
      expect(usp).not.toContain("Report to the agent that started you");
      await rm(chiefPaths(data).areas);
      mkdirSync(chiefPaths(data).areas); // EISDIR on read
      const f = await spawnAgent(t.deps, { repo: "", workDir, spawnedBy: "lead-research", prompt: "find out" });
      expect(f.ok).toBe(false);
      expect(t.spawned).toHaveLength(2);
    } finally { await t.cleanup(); await rm(data, { recursive: true, force: true }); }
  });

  // R3-D5/D6: the checks at the start. The work folder must be this workspace's folder of the
  // lead's area, by its real path; a work folder with no role for it fails the start.
  it("flag on: a role worker's folder of another workspace, or of an area with no role, fails the start with the reason; no record", async () => {
    chiefOn();
    const data = await mkdtemp(join(tmpdir(), "spawn-role-"));
    const other = await mkdtemp(join(tmpdir(), "spawn-role-ws2-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    const areas = new AreaStore(chiefPaths(data).areas, { exists: async () => true });
    await areas.setRole("research", "research");
    await areas.set("research", { repos: [], leadId: "lead-research" });
    const t = await setup();
    try {
      const away = await ensureAreaWorkDir(other, "research");
      const r = await spawnAgent(t.deps, { repo: "", workDir: away, spawnedBy: "lead-research", prompt: "find out" });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toMatch(/is not the work folder of research in this workspace/);
      const workDir = await ensureAreaWorkDir(t.deps.workspaceDir, "research");
      const n = await spawnAgent(t.deps, { repo: "", workDir, spawnedBy: "lead-gone", prompt: "find out" });
      expect(n.ok).toBe(false);
      expect(!n.ok && n.error).toContain(ROLE_WORKER_NO_ROLE_ERR);
      expect(t.spawned).toHaveLength(0);
      expect(await t.store.list()).toEqual([]);
    } finally {
      await t.cleanup();
      await rm(data, { recursive: true, force: true });
      await rm(other, { recursive: true, force: true });
    }
  });

  // Task 3a.4: a failed start of a role worker removes its record and keeps the work folder.
  it("a failed start in the work folder keeps the folder and its files", async () => {
    chiefOn();
    const data = await mkdtemp(join(tmpdir(), "spawn-role-"));
    vi.stubEnv("CHIEF_DATA_DIR", data);
    const areas = new AreaStore(chiefPaths(data).areas, { exists: async () => true });
    await areas.setRole("research", "research");
    await areas.set("research", { repos: [], leadId: "lead-research" });
    const t = await setup();
    try {
      const workDir = await ensureAreaWorkDir(t.deps.workspaceDir, "research");
      writeFileSync(join(workDir, "result.md"), "# kept\n");
      const deps = { ...t.deps, terminals: { spawn: () => { throw new Error("no terminal"); }, kill: () => {} } as unknown as SpawnDeps["terminals"] };
      const r = await spawnAgent(deps, { repo: "", workDir, spawnedBy: "lead-research", prompt: "find out" });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toContain("no terminal");
      expect(await t.store.list()).toEqual([]);
      expect(await readFile(join(workDir, "result.md"), "utf8")).toBe("# kept\n");
    } finally { await t.cleanup(); await rm(data, { recursive: true, force: true }); }
  });

  async function brainDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "spawn-chief-"));
    vi.stubEnv("CHIEF_DATA_DIR", dir);
    const p = chiefPaths(dir);
    mkdirSync(p.brainDir, { recursive: true });
    const s = new RuleStore(p.rules);
    for (const [text, audience] of [["WORKERLINE", "workers"], ["MASTERLINE", "master"]] as const) {
      await s.add({ text, scope: { area: "*", audience }, kind: "preference", source: { origin: "panel" }, state: "active" });
    }
    return dir;
  }

  it("flag on: worker --append-system-prompt carries the brain (workers audience) after the merge rule", async () => {
    chiefOn();
    const dir = await brainDir();
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const a = t.spawned[0].args;
      const sp = a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length) ?? "";
      expect(sp).toContain(BRAIN_PROMPT_HEAD);
      expect(sp).toContain("WORKERLINE");
      expect(sp).not.toContain("MASTERLINE");
      expect(sp.indexOf(BRAIN_PROMPT_HEAD)).toBeGreaterThan(sp.indexOf(NO_MERGE_RULE));
    } finally { await t.cleanup(); await rm(dir, { recursive: true, force: true }); }
  });

  it("flag on: an unreadable rules file (a directory) still spawns, with no brain text", async () => {
    chiefOn();
    const dir = await mkdtemp(join(tmpdir(), "spawn-chief-"));
    vi.stubEnv("CHIEF_DATA_DIR", dir);
    mkdirSync(chiefPaths(dir).rules, { recursive: true });
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "do it" });
      if (!r.ok) throw new Error(r.error);
      const a = t.spawned[0].args;
      const sp = a.find((w) => w.startsWith("--append-system-prompt="))?.slice("--append-system-prompt=".length);
      expect(sp).toContain(NO_MERGE_RULE);
      expect(sp).not.toContain(BRAIN_PROMPT_HEAD);
    } finally { await t.cleanup(); await rm(dir, { recursive: true, force: true }); }
  });

  it("flag on: a codex agent's AGENTS.md has the queue, reminder and messages paragraphs, the secrets block, the build method, then the brain, after the merge rule", async () => {
    chiefOn();
    const dir = await brainDir();
    const t = await setup();
    const prev = process.env.CODEX_EXECUTABLE;
    process.env.CODEX_EXECUTABLE = `${t.deps.workspaceDir}/no-such-codex`;
    try {
      const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "x y", runtime: "codex" });
      if (!r.ok) throw new Error(r.error);
      const md = await readFile(`${t.spawned[0].env?.CODEX_HOME}/AGENTS.md`, "utf8");
      expect(md).toContain(`${NO_MERGE_RULE}\n\n${queueAgentPrompt(chiefCli(process.cwd()))}\n\n${remindAgentPrompt(chiefCli(process.cwd()))}\n\n## Messages\n${msgPrompt(chiefCli(process.cwd()))}\n\n${secretsBrief(chiefCli(process.cwd()))}\n\n${buildMethodWorker({ chief: true })}\n\n${BRAIN_PROMPT_HEAD}`);
      expect(md).toContain("WORKERLINE");
    } finally {
      if (prev === undefined) delete process.env.CODEX_EXECUTABLE; else process.env.CODEX_EXECUTABLE = prev;
      await t.cleanup(); await rm(dir, { recursive: true, force: true });
    }
  });

  it("flag on but misconfigured (no CHIEF_CONSOLE_URL): as flag off", async () => {
    vi.stubEnv("CHIEF_ENABLED", "1");
    vi.stubEnv("CHIEF_USER_AUTH", "log");
    const t = await setup();
    try {
      const r = await spawnAgent(t.deps, { prompt: "look around" });
      if (!r.ok) throw new Error(r.error);
      expect(t.spawned[0].env).toBeUndefined();
      expect(await recordKeys(t.storeDir, r.id)).not.toContain("chiefRev");
    } finally { await t.cleanup(); }
  });

  // CODEX_EXECUTABLE as in api.test.ts: prepare() writes the whole CODEX_HOME,
  // but its `codex plugin add` calls fail fast instead of running the real CLI.
  describe("codex", () => {
    it("flag on: the identity is merged into the CODEX_HOME env, not replacing it", async () => {
      vi.stubEnv("CODEX_EXECUTABLE", "/nonexistent/bin/codex");
      chiefOn();
      const t = await setup();
      try {
        const r = await spawnAgent(t.deps, { repo: t.repo, prompt: "x y", runtime: "codex" });
        if (!r.ok) throw new Error(r.error);
        const rec = await t.store.load(r.id);
        const env = t.spawned[0].env;
        expect(env?.CODEX_HOME).toBeTruthy();
        expect(env?.CHOIBOT_AGENT_ID).toBe(r.id);
        expect(env?.CHOIBOT_AGENT_PASS).toBe(rec?.hookToken);
        expect(t.spawned[0].args).not.toContain("--system-prompt-snapshot");
      } finally { await t.cleanup(); }
    });

    it("config.toml is byte-identical with the flag off and on (identity travels only in the env)", async () => {
      vi.stubEnv("CODEX_EXECUTABLE", "/nonexistent/bin/codex");
      const dir = await mkdtemp(join(tmpdir(), "spawn-codex-toml-"));
      try {
        const rec = {
          id: "cx1", label: "cx", repo: "/r", worktree: dir, branch: "b", baseBranch: "main",
          sessionId: null, hookToken: "tok-cx1", status: "idle" as const, createdAt: 1, cwd: dir,
          runtime: "codex" as const,
        };
        const ctx = { port: 3100, workspaceDir: dir, systemPrompt: "SP" };
        const off = await codexRuntime.prepare(rec, ctx);
        const offToml = await readFile(join(off.env!.CODEX_HOME, "config.toml"));
        chiefOn();
        const on = await codexRuntime.prepare(rec, ctx);
        expect(on.env!.CODEX_HOME).toBe(off.env!.CODEX_HOME);
        const onToml = await readFile(join(on.env!.CODEX_HOME, "config.toml"));
        expect(onToml.equals(offToml)).toBe(true);
      } finally { await rm(dir, { recursive: true, force: true }); }
    });
  });
});
