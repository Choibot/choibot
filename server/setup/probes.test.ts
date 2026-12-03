// server/setup/probes.test.ts — the probes of the step list give plain facts: each one against
// a fake tool (the exec seam is mocked: nothing is spawned) or fake console state.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../bin/lib/exec.js", () => ({ which: vi.fn(), run: vi.fn() }));
vi.mock("../gh/repos.js", () => ({ listRepos: vi.fn() }));
vi.mock("../gh/exec.js", async (orig) => ({ ...(await orig<typeof import("../gh/exec.js")>()), gh: vi.fn() }));
vi.mock("../agents/git.js", async (orig) => ({ ...(await orig<typeof import("../agents/git.js")>()), runGit: vi.fn() }));

import { run, which } from "../../bin/lib/exec.js";
import { runGit } from "../agents/git.js";
import { initLocalRepo, NEUTRAL_EMAIL, NEUTRAL_NAME } from "../agents/localrepo.js";
import type { AgentRecord } from "../agents/store.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";
import type { QueueItem } from "../chief/queue/types.js";
import { gh, GhError } from "../gh/exec.js";
import { listRepos } from "../gh/repos.js";
import type { AppTokenState } from "../gh/applogin.js";
import { consoleStepProbes } from "./api.js";
import type { MissionView } from "./mission.js";
import { boxProbes, consoleProbes, firstTaskRepos, isHosted, pushRepos, type ConsoleDeps } from "./probes.js";
import type { BoxFacts } from "./steps.js";

const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const fail = (stderr = "") => ({ code: 1, stdout: "", stderr });
const box = (env: Record<string, string | undefined> = {}) => boxProbes({ env, box: async () => ({}) as BoxFacts });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "setup-probes-"));
  vi.mocked(which).mockReset().mockImplementation(async (b) => `/usr/bin/${b}`);
  vi.mocked(run).mockReset().mockResolvedValue(ok());
  vi.mocked(listRepos).mockReset().mockResolvedValue([]);
  vi.mocked(gh).mockReset().mockResolvedValue("");
  vi.mocked(runGit).mockReset().mockResolvedValue({ stdout: "abc\n", stderr: "" });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("claude", () => {
  const env = (over: Record<string, string> = {}) => ({ CLAUDE_CONFIG_DIR: dir, CLAUDE_ACCOUNTS_DIR: join(dir, "accounts"), PATH: "", ...over });

  it("finds the program the settings name, and no login in an empty config dir", async () => {
    expect(await box(env({ CLAUDE_CODE_EXECUTABLE: process.execPath })).claude()).toEqual({ installed: true, loggedIn: false });
  });

  it("says not installed when the named program is not there, or none is on the box", async () => {
    expect((await box(env({ CLAUDE_CODE_EXECUTABLE: join(dir, "no-claude") })).claude()).installed).toBe(false);
    expect((await box(env()).claude()).installed).toBe(false);
  });

  it("passes on a login read with no answer (the strong reader): not known, not a sign-out", async () => {
    const strong = (r: Awaited<ReturnType<NonNullable<Parameters<typeof boxProbes>[0]["agentStatus"]>>>) =>
      boxProbes({ env: env({ CLAUDE_CODE_EXECUTABLE: process.execPath }), box: async () => ({}) as BoxFacts, agentStatus: async () => r });
    expect(await strong({ loggedIn: false, email: null, plan: null, unknown: true }).claude()).toEqual({ installed: true, loggedIn: false, unknown: true });
    expect(await strong({ loggedIn: false, email: null, plan: null }).claude()).toEqual({ installed: true, loggedIn: false });
    expect(await strong({ loggedIn: true, email: null, plan: null }).claude()).toEqual({ installed: true, loggedIn: true });
  });

  it("sees a login", async () => {
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "made-up-for-this-test" } }));
    expect((await box(env()).claude()).loggedIn).toBe(true);
  });
});

describe("access", () => {
  it("says none without Tailscale", async () => {
    vi.mocked(which).mockResolvedValue(null);
    expect(await box().access()).toEqual({ state: "none" });
  });

  it("says signed out when Tailscale does not answer", async () => {
    vi.mocked(run).mockResolvedValue(fail("tailscaled not running"));
    expect(await box().access()).toEqual({ state: "signed-out" });
  });

  it("is ready only when the address goes to the console's own port", async () => {
    vi.mocked(run).mockResolvedValue(ok("https://box.example.ts.net (tailnet only)\n|-- / proxy http://127.0.0.1:3100\n"));
    expect(await box().access()).toEqual({ state: "ready" });
    expect(await box({ PORT: "3101" }).access()).toEqual({ state: "no-address" });
  });
});

describe("access, hosted", () => {
  it("is hosted when the proxy settings are all set and valid; else the Tailscale read decides", async () => {
    const hosted = { CONSOLE_PROXY_FROM: "10.0.0.2", CONSOLE_PROXY_NETWORK: "10.0.0.0/24", CONSOLE_PROXY_PORT: "8443", CONSOLE_PROXY_TOKEN_SHA256: "a".repeat(64), CONSOLE_PROXY_TLS_DIR: "/etc/tls" };
    expect(isHosted(hosted)).toBe(true);
    expect(await box(hosted).access()).toEqual({ state: "none", hosted: true });
    expect(isHosted({})).toBe(false);
    expect(isHosted({ ...hosted, CONSOLE_PROXY_PORT: "x" })).toBe(false);
    expect(isHosted({ CONSOLE_PROXY_PORT: "8443" })).toBe(false);
    vi.mocked(which).mockResolvedValue(null);
    expect(await box({}).access()).toEqual({ state: "none" });
  });
});

describe("github", () => {
  // git config --global --get <key>: the value, or exit 1 when it is not set.
  const commits = (name = "Ada", mail = "ada@example.invalid") => vi.mocked(runGit).mockImplementation(async (_p, args) => {
    const v = args.includes("user.name") ? name : mail;
    if (!v) throw new Error("exit 1");
    return { stdout: `${v}\n`, stderr: "" };
  });

  it("gives the login and the commit name", async () => {
    vi.mocked(gh).mockResolvedValue("ada-dev\n");
    commits();
    expect(await box().github()).toEqual({ installed: true, login: "ada-dev", commitName: true });
    expect(vi.mocked(gh)).toHaveBeenCalledWith(["api", "user", "--jq", ".login"]);
  });

  it("says not installed when the GitHub tool is not on the box", async () => {
    vi.mocked(gh).mockRejectedValue(new GhError("unknown", "spawn gh ENOENT"));
    expect(await box().github()).toEqual({ installed: false, login: null, commitName: false });
  });

  it("tells a missing login from no answer", async () => {
    commits();
    vi.mocked(gh).mockRejectedValue(new GhError("not_authed", "To get started with GitHub CLI, please run:  gh auth login"));
    expect(await box().github()).toEqual({ installed: true, login: null, problem: "signed-out", commitName: true });
    vi.mocked(gh).mockRejectedValue(new GhError("unknown", "gh: Bad credentials (HTTP 401)"));
    expect(await box().github()).toMatchObject({ login: null, problem: "signed-out" });
    vi.mocked(gh).mockRejectedValue(new GhError("unknown", "error connecting to api.github.com"));
    expect(await box().github()).toMatchObject({ login: null, problem: "no-answer" });
  });

  it("takes only a text that is a GitHub login", async () => {
    vi.mocked(gh).mockResolvedValue("{\"message\": \"not a login\"}");
    expect(await box().github()).toMatchObject({ login: null, problem: "no-answer" });
  });

  it("with the GitHub app switch on, only the app's key counts: never another login of gh", async () => {
    vi.mocked(gh).mockClear();
    vi.mocked(gh).mockResolvedValue("ada-dev\n");
    commits();
    const withApp = (t: AppTokenState) => boxProbes({ env: {}, box: async () => ({}) as BoxFacts, githubApp: async () => t });
    expect(await withApp({ state: "none" }).github()).toEqual({ installed: true, login: null, problem: "app-none", commitName: false });
    expect(await withApp({ state: "signed-out", why: "refused" }).github()).toMatchObject({ login: null, problem: "app-refused" });
    expect(await withApp({ state: "signed-out", why: "ended" }).github()).toMatchObject({ login: null, problem: "app-ended" });
    // gh was not asked: its stored login (the old one) never makes the step done.
    expect(vi.mocked(gh)).not.toHaveBeenCalled();
    expect(await withApp({ state: "ok", accessExpiresAt: null, refreshExpiresAt: null }).github()).toEqual({ installed: true, login: "ada-dev", commitName: true });
    expect(await withApp({ state: "ok", accessExpiresAt: null, refreshExpiresAt: null, unsaved: true }).github()).toMatchObject({ login: "ada-dev", unsaved: true });
  });

  it("needs both a name and an e-mail for commits", async () => {
    vi.mocked(gh).mockResolvedValue("ada-dev");
    commits("Ada", "");
    expect((await box().github()).commitName).toBe(false);
    commits("", "ada@example.invalid");
    expect((await box().github()).commitName).toBe(false);
  });

  it("says when git has exactly the neutral pair: no name for commits yet", async () => {
    vi.mocked(gh).mockResolvedValue("ada-dev\n");
    commits(NEUTRAL_NAME, NEUTRAL_EMAIL);
    expect(await box().github()).toEqual({ installed: true, login: "ada-dev", commitName: false, neutral: true });
    // Only the exact pair: the neutral name with another e-mail is the user's own pair.
    commits(NEUTRAL_NAME, "ada@example.invalid");
    expect(await box().github()).toEqual({ installed: true, login: "ada-dev", commitName: true });
    commits("Ada", NEUTRAL_EMAIL);
    expect(await box().github()).toEqual({ installed: true, login: "ada-dev", commitName: true });
  });
});

describe("repos", () => {
  const repo = (name: string) => ({ name, slug: `acme/${name}`, path: join(dir, name) });
  const push = (can: string[]) => vi.mocked(gh).mockImplementation(async (args) =>
    (can.some((n) => args[1] === `repos/acme/${n}`) ? "true\n" : "false\n"));

  it("counts no repo", async () => {
    expect(await box({ WORKSPACE_DIR: dir }).repos()).toEqual({ onBox: 0, canPush: null, local: 0, firstLocal: null });
    expect(vi.mocked(listRepos)).toHaveBeenCalledWith(dir);
    expect(vi.mocked(gh)).not.toHaveBeenCalled();
  });

  it("gives the first repo, by name, that GitHub lets this login push to", async () => {
    vi.mocked(listRepos).mockResolvedValue([repo("api"), repo("infra"), repo("shop")]);
    push(["infra", "shop"]);
    expect(await box().repos()).toEqual({ onBox: 3, canPush: "infra", local: 0, firstLocal: null });
  });

  it("says no push when every repo is read only, or GitHub gives no answer", async () => {
    vi.mocked(listRepos).mockResolvedValue([repo("api"), repo("shop")]);
    push([]);
    expect(await box().repos()).toEqual({ onBox: 2, canPush: null, local: 0, firstLocal: null });
    vi.mocked(gh).mockRejectedValue(new GhError("not_authed", "gh auth login"));
    expect(await box().repos()).toEqual({ onBox: 2, canPush: null, local: 0, firstLocal: null });
  });

  it("skips a repo with no commit", async () => {
    vi.mocked(listRepos).mockResolvedValue([repo("empty"), repo("shop")]);
    vi.mocked(runGit).mockImplementation(async (path) => {
      if (path.endsWith("empty")) throw new Error("fatal: needed a single revision");
      return { stdout: "abc\n", stderr: "" };
    });
    push(["empty", "shop"]);
    expect(await box().repos()).toEqual({ onBox: 2, canPush: "shop", local: 0, firstLocal: null });
  });

  it("stops asking GitHub after the first group with a hit", async () => {
    vi.mocked(listRepos).mockResolvedValue(Array.from({ length: 12 }, (_, i) => repo(`r${String(i).padStart(2, "0")}`)));
    push(["r01"]);
    expect((await box().repos()).canPush).toBe("r01");
    expect(vi.mocked(gh)).toHaveBeenCalledTimes(5);
  });

  it("pushRepos gives every repo with push access, in the order of the work folder (the first task)", async () => {
    vi.mocked(listRepos).mockResolvedValue([repo("api"), repo("empty"), repo("infra"), repo("notes"), repo("old"), repo("shop"), repo("zed")]);
    vi.mocked(runGit).mockImplementation(async (path) => {
      if (path.endsWith("empty")) throw new Error("fatal: needed a single revision");
      return { stdout: "abc\n", stderr: "" };
    });
    push(["api", "empty", "notes", "shop"]);
    expect(await pushRepos({ WORKSPACE_DIR: dir })).toEqual({ onBox: 7, names: ["api", "notes", "shop"] });
    expect(await pushRepos({ WORKSPACE_DIR: dir }, { first: true })).toEqual({ onBox: 7, names: ["api"] });
  });
});

describe("repos with no remote", () => {
  it("repos probe counts a local repo with a commit, not one with a GitLab remote, not one with no commit", async () => {
    // Real git in temp folders (the global config is the test HOME's, never written).
    const real = await vi.importActual<typeof import("../agents/git.js")>("../agents/git.js");
    vi.mocked(runGit).mockImplementation(real.runGit);
    const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
    await initLocalRepo(join(dir, "zed"));
    await initLocalRepo(join(dir, "mine"));
    await initLocalRepo(join(dir, "lab"));
    git("-C", join(dir, "lab"), "remote", "add", "origin", "https://gitlab.com/acme/lab.git");
    git("init", "-q", "-b", "main", join(dir, "fresh"));
    mkdirSync(join(dir, "notes"));
    // The work folder of the role areas is never a project, also when it is a repo.
    await initLocalRepo(join(dir, WORK_FOLDER));
    expect(await box({ WORKSPACE_DIR: dir }).repos()).toEqual({ onBox: 0, canPush: null, local: 2, firstLocal: "mine" });
    expect(vi.mocked(gh)).not.toHaveBeenCalled();
    // The first task can run in them; the tour's facts name the first one.
    expect(await firstTaskRepos({ WORKSPACE_DIR: dir })).toEqual([{ name: "mine", path: join(dir, "mine") }, { name: "zed", path: join(dir, "zed") }]);
    const probes = consoleStepProbes({
      env: { WORKSPACE_DIR: dir }, repoDir: "/nowhere", agents: { list: async () => [], exists: async () => false }, bot: async () => ({ ok: false, error: "x" }),
    });
    expect((await probes.tourFacts!()).repo).toBe("mine");
  });
});

describe("the probes of the running console", () => {
  const TOKEN = "123456789:AAH-made-up-token-for-tests-ONLY_x";
  const rec = (id: string, over: Partial<AgentRecord> = {}): AgentRecord =>
    ({ id, label: id, repo: "", worktree: "", branch: "", baseBranch: "", sessionId: null, hookToken: "h", status: "idle", createdAt: 1, ...over });
  const item = (id: string, over: Partial<QueueItem> = {}): QueueItem =>
    ({ id, kind: "pr", status: "open", ...over }) as QueueItem;

  function deps(o: { records?: AgentRecord[]; items?: QueueItem[]; devices?: number; problem?: string | null; chief?: boolean;
    areas?: Record<string, { repos: string[]; leadId?: string; removedAt?: number }> | null; env?: Record<string, string>; botOk?: boolean; link?: ConsoleDeps["link"]; leadWaits?: ConsoleDeps["leadWaits"];
    mission?: ConsoleDeps["mission"] } = {}) {
    const records = o.records ?? [];
    const list = vi.fn(async () => o.items ?? []);
    const bot = vi.fn(async () => (o.botOk === false ? { ok: false as const, error: "Unauthorized" } : { ok: true as const, username: "b", name: "B" }));
    const d: ConsoleDeps = {
      env: o.env ?? {},
      agents: { list: async () => records, exists: async (id) => records.some((r) => r.id === id) },
      ...(o.chief === false ? {} : { chief: {
        problem: o.problem ?? null,
        devices: { list: async () => Array.from({ length: o.devices ?? 0 }, (_, i) => ({ label: `d${i}`, createdAt: 1, lastUsedAt: 1 })) },
        queue: { list },
      } }),
      ...(o.areas === null ? {} : { areas: { read: async () => o.areas ?? {} } }),
      bot,
      ...(o.link ? { link: o.link } : {}),
      ...(o.leadWaits ? { leadWaits: o.leadWaits } : {}),
      ...(o.mission ? { mission: o.mission } : {}),
    };
    return { probes: consoleProbes(d), list, bot };
  }

  it("counts the paired devices, and says when pairing is off", async () => {
    expect(await deps({ devices: 2 }).probes.devices()).toEqual({ pairing: true, count: 2 });
    expect(await deps({ chief: false }).probes.devices()).toEqual({ pairing: false, count: 0 });
    expect(await deps({ devices: 2, problem: "the Queue cannot start" }).probes.devices()).toEqual({ pairing: false, count: 0 });
  });

  it("counts worker agents only, and the pull requests on record", async () => {
    const { probes } = deps({
      records: [
        rec("w1", { status: "running" }), rec("w2", { status: "running", closedAt: 5 }), rec("w3", { kind: "issue" }),
        rec("fleet-master", { kind: "fleet-master", status: "running" }), rec("lead-app", { kind: "lead", status: "running" }),
      ],
      items: [item("q1"), item("q2", { kind: "choice" }), item("q3", { status: "withdrawn", lastError: "merged" })],
    });
    expect(await probes.agents()).toEqual({ started: 3, running: 1, pullRequests: 2, tickets: true });
  });

  // The tour's lead: the lead of the first area with a repo and a lead record (missionFacts.ts).
  const SHOP = { shop: { repos: ["shop"], leadId: "lead-shop" } };

  it("an idle agent with a sub-agent at work counts as running; an old command does not", async () => {
    const bg = { id: "s", kind: "sub" as const, at: Date.now() };
    const old = { id: "c", kind: "cmd" as const, at: Date.now() - 61 * 60_000 };
    const { probes } = deps({
      areas: SHOP,
      records: [
        rec("lead-shop", { kind: "lead" }),
        rec("w1", { status: "idle", bg: [bg] }), rec("w2", { status: "idle", bg: [old] }),
        rec("h1", { status: "idle", spawnedBy: "lead-shop", bg: [bg] }), rec("h2", { status: "idle", spawnedBy: "lead-shop", bg: [old] }),
      ],
    });
    expect(await probes.agents()).toMatchObject({ started: 4, running: 2 });
    expect(await probes.leadAgents()).toMatchObject({ started: 2, running: 1 });
  });

  it("counts the helpers that the tour's lead started, and the pull requests of those helpers (not of the lead; review B)", async () => {
    const { probes, list } = deps({
      areas: SHOP,
      records: [
        rec("h1", { status: "running", spawnedBy: "lead-shop" }), rec("h2", { spawnedBy: "lead-shop", closedAt: 5, status: "running" }),
        rec("mine", { status: "running" }), rec("by-agent", { status: "running", spawnedBy: "w9" }),
        rec("by-master", { status: "running", spawnedBy: "fleet-master" }), rec("lead-shop", { kind: "lead", status: "running", spawnedBy: "lead-x" }),
        rec("bad", { status: "running", spawnedBy: "lead-Shop" }),
      ],
      items: [
        item("q1", { agentId: "h2" }), item("q2", { agentId: "lead-shop" }), item("q3", { agentId: "mine" }),
        item("q4", { agentId: "h1", kind: "choice" }), item("q5", { agentId: "gone-helper" }),
      ],
    });
    // q1 only: q2 is the lead's own, q5 is of an agent with no record and no mission record.
    expect(await probes.leadAgents()).toEqual({ started: 2, running: 1, waiting: 0, pullRequests: 1, tickets: 1, pins: 0 });
    await probes.agents();
    expect(list).toHaveBeenCalledTimes(1);
    expect(await deps({ records: [rec("mine", { status: "running" })] }).probes.leadAgents()).toEqual({ started: 0, running: 0, waiting: 0, pullRequests: 0, tickets: 0, pins: 0 });
    // A helper that waits for a login (no session yet) is waiting, never running; a closed one is neither.
    const w = { until: null, prompt: "x", signin: true as const };
    expect(await deps({ areas: SHOP, records: [rec("lead-shop", { kind: "lead" }), rec("h3", { status: "running", spawnedBy: "lead-shop", waitsLogin: w }), rec("h4", { status: "idle", spawnedBy: "lead-shop", waitsLogin: w, closedAt: 5 })] }).probes.leadAgents())
      .toEqual({ started: 2, running: 0, waiting: 1, pullRequests: 0, tickets: 0, pins: 0 });
  });

  it("a lead that opens the pull request itself, with no helper: its ticket does not count (review B: the lead's own ticket never counts)", async () => {
    const { probes } = deps({
      areas: SHOP,
      records: [rec("lead-shop", { kind: "lead", status: "running" })],
      items: [item("q1", { agentId: "lead-shop" }), item("q2", { agentId: "lead-shop", kind: "question", pin: { widget: "w" } })],
    });
    expect(await probes.leadAgents()).toEqual({ started: 0, running: 0, waiting: 0, pullRequests: 0, tickets: 0, pins: 0 });
    expect(await probes.answered()).toEqual({ count: 0 });
  });

  it("tickets: the pin and pull request tickets of a helper of the tour's lead; a withdrawn one is no ticket, a merged pull request stays", async () => {
    const pin = (id: string, over: Partial<QueueItem> = {}) => item(id, { kind: "question", pin: { widget: "w" }, ...over });
    const records = [rec("lead-shop", { kind: "lead" }), rec("h1", { spawnedBy: "lead-shop", status: "running" }), rec("mine", { status: "running" })];
    const count = async (items: QueueItem[]) => { const a = await deps({ areas: SHOP, records, items }).probes.leadAgents(); return { tickets: a.tickets, pins: a.pins }; };
    // A pin ticket ends S8; so does a pull request ticket.
    expect(await count([pin("p1", { agentId: "h1" })])).toEqual({ tickets: 1, pins: 1 });
    expect(await count([item("r1", { agentId: "h1" })])).toEqual({ tickets: 1, pins: 0 });
    // A withdrawn pin ticket does not; a pull request closed with no merge does not; a merged one does.
    expect(await count([pin("p2", { agentId: "h1", status: "withdrawn", lastError: "agent-gone" })])).toEqual({ tickets: 0, pins: 0 });
    expect(await count([item("r2", { agentId: "h1", status: "withdrawn", lastError: "closed" })])).toEqual({ tickets: 0, pins: 0 });
    expect(await count([item("r3", { agentId: "h1", status: "withdrawn", lastError: "merged" })])).toEqual({ tickets: 1, pins: 0 });
    // An answered pin ticket ("pin" or "no") stays a ticket.
    const answered = (value: string) => pin(`a-${value}`, { agentId: "h1", status: "answered", answer: { value, by: "user", via: "tab", at: 2 } as QueueItem["answer"] });
    expect(await count([answered("pin"), answered("no")])).toEqual({ tickets: 2, pins: 2 });
    // Not the person's own agent, not another question.
    expect(await count([pin("p3", { agentId: "mine" }), item("c1", { agentId: "h1", kind: "choice" })])).toEqual({ tickets: 0, pins: 0 });
  });

  it("counts only a pull request ticket that closed as merged", async () => {
    const { probes, list } = deps({ items: [
      item("q1"), item("q2", { status: "withdrawn", lastError: "closed" }), item("q3", { status: "withdrawn", lastError: "merged" }),
      item("q4", { kind: "choice", status: "withdrawn", lastError: "merged" }), item("q5", { status: "answered" }),
    ] });
    expect(await probes.merged()).toEqual({ count: 1 });
    await probes.agents();
    expect(list).toHaveBeenCalledTimes(1); // the tickets are read one time for both probes
    expect(await deps({ chief: false }).probes.merged()).toEqual({ count: 0 });
  });

  it("answered counts the tickets of a helper of the tour's lead that have an answer, status answered, or merged; not the lead's own, not a worker ticket", async () => {
    const records = [rec("lead-shop", { kind: "lead" }), rec("h1", { spawnedBy: "lead-shop" }), rec("mine", { status: "running" })];
    const items = [
      item("a1", { agentId: "h1", answer: { value: "merge" } as QueueItem["answer"] }),
      item("a2", { agentId: "lead-shop", status: "answered" }),
      item("a3", { agentId: "h1", status: "withdrawn", lastError: "merged" }),
      item("a4", { agentId: "h1" }),
      item("a5", { agentId: "h1", status: "withdrawn", lastError: "closed" }),
      item("a6", { agentId: "mine", status: "answered" }),
      item("a7", { agentId: "h1", kind: "choice", status: "answered" }),
      // A pin ticket: "pin" and "no" are both an answer; open or withdrawn is none.
      item("a8", { agentId: "h1", kind: "question", pin: { widget: "w" }, status: "answered", answer: { value: "pin" } as QueueItem["answer"] }),
      item("a9", { agentId: "h1", kind: "question", pin: { widget: "w" }, status: "answered", answer: { value: "no" } as QueueItem["answer"] }),
      item("a10", { agentId: "h1", kind: "question", pin: { widget: "w" } }),
      item("a11", { agentId: "h1", kind: "question", pin: { widget: "w" }, status: "withdrawn", lastError: "agent-gone" }),
      item("a12", { agentId: "mine", kind: "question", pin: { widget: "w" }, status: "answered", answer: { value: "pin" } as QueueItem["answer"] }),
    ];
    // a1, a3, a8, a9 (a2 is the lead's own: review B).
    expect(await deps({ areas: SHOP, records, items }).probes.answered()).toEqual({ count: 4 });
    // "No" alone ends S9 as "Pin" does.
    expect(await deps({ areas: SHOP, records, items: [items[8]] }).probes.answered()).toEqual({ count: 1 });
    expect(await deps({ chief: false }).probes.answered()).toEqual({ count: 0 });
  });

  it("tourFacts reads the repo, the lead and its wait, the newest running helper and the first ticket with no answer, with its kind", async () => {
    vi.mocked(listRepos).mockResolvedValue([{ name: "shop", slug: "me/shop", path: join(dir, "shop") }]);
    vi.mocked(gh).mockResolvedValue("true");
    const records = [
      rec("lead-shop", { kind: "lead" }),
      rec("h1", { spawnedBy: "lead-shop", status: "running", createdAt: 5, label: "Old one" }),
      rec("h2", { spawnedBy: "lead-shop", status: "running", createdAt: 9, label: "New one" }),
      rec("h3", { spawnedBy: "lead-shop", status: "running", createdAt: 12, closedAt: 13 }),
      rec("mine", { status: "running", createdAt: 20 }),
    ];
    const items = [item("t0", { agentId: "mine" }), item("t1", { agentId: "h1", status: "answered" }), item("t2", { agentId: "h2" })];
    const { probes } = deps({ records, items, env: { WORKSPACE_DIR: dir }, areas: { shop: { repos: ["shop"], leadId: "lead-shop" } }, leadWaits: (id) => id === "lead-shop" });
    expect(await probes.tourFacts()).toEqual({
      repo: "shop", lead: { area: "shop", waits: true }, helper: { id: "h2", title: "New one" }, ticket: { id: "t2", kind: "pr" },
    });
    // An open pin ticket of a helper is a ticket too, with its kind.
    const pinned = deps({ records, items: [item("t3", { agentId: "h2", kind: "question", pin: { widget: "w" } })], env: { WORKSPACE_DIR: dir }, areas: { shop: { repos: ["shop"], leadId: "lead-shop" } } });
    expect((await pinned.probes.tourFacts()).ticket).toEqual({ id: "t3", kind: "pin" });
  });

  it("tourFacts: a lead that waits on the second sign-in (leadWaits true, the record has no login hold) gives waits true", async () => {
    const { probes } = deps({ records: [rec("lead-shop", { kind: "lead" })], areas: { shop: { repos: ["shop"] } }, leadWaits: () => true });
    expect((await probes.tourFacts()).lead).toEqual({ area: "shop", waits: true });
  });

  it("tourFacts takes its lead from the one rule of the mission (missionFacts.ts tourLead), not from its own copy", async () => {
    const records = [rec("lead-docs", { kind: "lead" }), rec("lead-old", { kind: "lead" }), rec("lead-shop", { kind: "lead" }), rec("lead-app", { kind: "lead" })];
    // An area with no repo and a removed area come first: neither has the tour's lead.
    const areas = { docs: { repos: [], leadId: "lead-docs" }, old: { repos: ["old"], leadId: "lead-old", removedAt: 5 }, shop: { repos: ["shop"], leadId: "lead-shop" }, app: { repos: ["app"], leadId: "lead-app" } };
    const waits = vi.fn((id: string) => id === "lead-app");
    expect((await deps({ records, areas, leadWaits: waits }).probes.tourFacts()).lead).toEqual({ area: "shop", waits: false });
    expect(waits).toHaveBeenCalledWith("lead-shop");
    // A mission record names its lead: that one, also when another area comes first.
    const view: MissionView = { state: "sent", area: "app", repo: "app", ask: null, tries: 1, ticket: null };
    const mission = { current: async () => ({ v: 1 as const, area: "app", leadId: "lead-app", text: "x", sentAt: 1, tries: 1 }), view: async () => view };
    expect((await deps({ records, areas, mission, leadWaits: waits }).probes.tourFacts()).lead).toEqual({ area: "app", waits: true });
    // No area with a repo and a lead record: no lead.
    expect((await deps({ records, areas: { docs: areas.docs, old: areas.old } }).probes.tourFacts()).lead).toBeNull();
  });

  it("tourFacts gives null for every part that fails or is missing, and never throws", async () => {
    vi.mocked(listRepos).mockRejectedValue(new Error("no folder"));
    const bad = deps({ chief: false, areas: null, env: { WORKSPACE_DIR: dir } });
    expect(await bad.probes.tourFacts()).toEqual({ repo: null, lead: null, helper: null, ticket: null });
    const broken = deps({ areas: { shop: { repos: ["shop"], leadId: "lead-shop" } }, records: [rec("lead-shop", { kind: "lead" })], env: { WORKSPACE_DIR: dir }, leadWaits: () => { throw new Error("x"); } });
    expect(await broken.probes.tourFacts()).toEqual({ repo: null, lead: { area: "shop", waits: false }, helper: null, ticket: null });
  });

  it("says Telegram is not set up without a bot, and asks nobody", async () => {
    const { probes, bot } = deps();
    expect(await probes.telegram()).toEqual({ bot: "none", account: false, tested: false, name: null, tickets: false, master: false });
    expect(bot).not.toHaveBeenCalled();
  });

  it("reads the account that a one-time code connected: its name and the test message", async () => {
    const env = { TELEGRAM_BOT_TOKEN: TOKEN };
    const link = (v: { connected: boolean; name: string | null; tested: boolean }) => async () => v;
    expect(await deps({ env, link: link({ connected: false, name: null, tested: false }) }).probes.telegram())
      .toEqual({ bot: "ok", account: false, tested: false, name: null, tickets: false, master: false });
    // The account is in the settings after the restart: the ticket cards go to its chat with the bot.
    const bound = { ...env, TELEGRAM_ISSUES_USER_ID: "4242" };
    expect(await deps({ env: bound, link: link({ connected: true, name: "@ada", tested: true }) }).probes.telegram())
      .toEqual({ bot: "ok", account: true, tested: true, name: "@ada", tickets: true, master: false });
    // With the Queue off no ticket card goes anywhere.
    expect((await deps({ env: bound, chief: false, link: link({ connected: true, name: "@ada", tested: true }) }).probes.telegram()).tickets).toBe(false);
  });

  it("sees the bot and the chat of the tickets, and never gives the token", async () => {
    const env = { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_ISSUES_USER_ID: "4242", TELEGRAM_MASTER_CHAT_ID: "-1001234567890", TELEGRAM_MASTER_THREAD_ID: "2" };
    const full = await deps({ env }).probes.telegram();
    // The ids set by hand in the settings file (the owner's console): an account, no test on record.
    const byHand = { account: true, tested: false, name: null };
    expect(full).toEqual({ bot: "ok", ...byHand, tickets: true, master: true });
    expect(JSON.stringify(full)).not.toContain(TOKEN);
    expect(await deps({ env: { TELEGRAM_BOT_TOKEN: TOKEN } }).probes.telegram()).toEqual({ bot: "ok", account: false, tested: false, name: null, tickets: false, master: false });
    expect(await deps({ env, botOk: false }).probes.telegram()).toEqual({ bot: "failed", ...byHand, tickets: true, master: true });
    expect(await deps({ env, chief: false }).probes.telegram()).toEqual({ bot: "ok", ...byHand, tickets: false, master: true });
  });

  it("counts the leads that exist", async () => {
    const areas = { app: { repos: ["shop"], leadId: "lead-app" }, api: { repos: ["api"], leadId: "lead-api" }, docs: { repos: ["docs"] } };
    expect(await deps({ areas, records: [rec("lead-app", { kind: "lead" })] }).probes.leads()).toEqual({ on: true, live: 1 });
    expect(await deps({ areas: null }).probes.leads()).toEqual({ on: false, live: 0 });
  });
});

describe("one repo read for each run", () => {
  it("the repos probe and the tour's facts share one read of the repos", async () => {
    mkdirSync(join(dir, "shop"));
    vi.mocked(listRepos).mockResolvedValue([{ name: "shop", slug: "me/shop", path: join(dir, "shop") }]);
    vi.mocked(gh).mockResolvedValue("true");
    const make = () => consoleStepProbes({
      env: { WORKSPACE_DIR: dir }, repoDir: "/nowhere", agents: { list: async () => [], exists: async () => false }, bot: async () => ({ ok: false, error: "x" }),
    });
    const probes = make();
    expect((await probes.repos!()).canPush).toBe("shop");
    expect((await probes.tourFacts!()).repo).toBe("shop");
    expect(vi.mocked(listRepos)).toHaveBeenCalledTimes(1);
    // The next run (a new set of probes) reads again.
    await make().tourFacts!();
    expect(vi.mocked(listRepos)).toHaveBeenCalledTimes(2);
  });
});
