// server/gh/turnpr.e2e.test.ts — a worker opens its PR itself with `gh pr create` (its own login,
// basic protection), in a turn of the made-up agent program (scripts/chief-fake-claude.sh,
// CHIEF_FAKE_TURNS=1), with a fake `gh` on its PATH. The hook route ends the turn; the lead's
// event queue records the PR (makeTurnPr, one call of the fake gh) and gives its lead the
// pr-silent line at once. No real GitHub call: the console's gh is the same fake, by its path.
import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAgentApi } from "../agents/api.js";
import { buildHookSettings } from "../agents/hooks.js";
import { type AgentRecord, SessionStore } from "../agents/store.js";
import { leadDigestGap, leadExplained, leadMessaged, lastTurnMessaged, leadQuiet } from "../chief/leads/quiet.js";
import { MessageStore } from "../chief/messages/store.js";
import type { QueueItem } from "../chief/queue/types.js";
import { EventHub } from "../events.js";
import { InputTracker } from "../master/draft.js";
import { EventQueue } from "../master/events.js";
import { MasterInbox } from "../master/inbox.js";
import type { GhJsonRunner } from "./status.js";
import { makeTurnPr } from "./turnpr.js";

const execFileP = promisify(execFile);
const SCRIPT = join(__dirname, "..", "..", "scripts", "chief-fake-claude.sh");
const LEAD = "lead-app-shop";
const W = "9c0d1e2f-0000-0000-0000-000000000003";
const BRANCH = "agent/w1";
const PR = "https://github.com/o/app-shop/pull/12";
const LINE = `[events] agent-9c0d1e2f app-shop "Fix login" opened pull request #12 (${PR}) and sent you no message: check it`;
const CREATE = "gh pr create --draft --base main --title T --body B";

// The fake gh: each call is a line of $FAKE_GH_LOG. `pr create` opens PR #12 one time (the
// state file); `pr view <branch>` gives it while it exists.
const FAKE_GH = `#!/bin/bash
printf '%s\\n' "$*" >>"$FAKE_GH_LOG"
case "$1 $2" in
  "pr create")
    if [ -f "$FAKE_GH_STATE" ]; then echo "a pull request for branch already exists: ${PR}" >&2; exit 1; fi
    : >"$FAKE_GH_STATE"; echo "${PR}" ;;
  "pr view")
    if [ ! -f "$FAKE_GH_STATE" ]; then echo "no pull requests found for branch \\"$3\\"" >&2; exit 1; fi
    printf '{"number":12,"url":"${PR}","state":"OPEN","headRefName":"%s","isCrossRepository":false}\\n' "$3" ;;
  *) echo "fake gh: unknown command: $*" >&2; exit 1 ;;
esac
`;

let root: string;
let app: FastifyInstance;
let child: ChildProcess | null;
let inbox: MasterInbox | null;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), "turnpr-e2e-")); child = null; inbox = null; });
afterEach(async () => {
  inbox?.stop();
  child?.stdin?.end();
  child?.kill("SIGKILL");
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

async function until<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

async function setup(o: { items?: Partial<QueueItem>[] } = {}) {
  const home = join(root, "home");
  const projectsRoot = join(home, ".claude", "projects");
  const bin = join(root, "bin");
  const repo = join(root, "app-shop");
  for (const d of [home, bin, repo, join(root, "log")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q");
  git("symbolic-ref", "HEAD", `refs/heads/${BRANCH}`);
  git("remote", "add", "origin", "https://github.com/o/app-shop.git");
  const workerGh = join(root, "gh-worker.log");
  const consoleGh = join(root, "gh-console.log");
  const ghState = join(root, "gh-state");

  const store = new SessionStore(join(root, "store"));
  const token = "tok-0123456789abcdef0123";
  await store.save({ id: LEAD, label: LEAD, kind: "lead", area: "app-shop", repo: "", worktree: "", branch: "", baseBranch: "",
    sessionId: null, hookToken: "tok-lead-0123456789", status: "idle", createdAt: 1 } as AgentRecord);
  await store.save({ id: W, label: "Fix login", repo, worktree: repo, cwd: repo, branch: BRANCH, baseBranch: "main",
    sessionId: null, hookToken: token, status: "idle", createdAt: 1, spawnedBy: LEAD });

  const hub = new EventHub();
  app = Fastify();
  const terminals = { spawn() {}, kill() {}, has: () => true, write() {}, resize() {}, attach() { return null; } };
  registerAgentApi(app, { terminals: terminals as never, store, hub, workspaceDir: join(root, "ws"), projectsRoot });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const port = (app.server.address() as { port: number }).port;

  // The console's gh: the same fake, by its path, with a log of its own.
  const ghJson = (async (args: string[], opts: { cwd?: string } = {}) => {
    const { stdout } = await execFileP(join(bin, "gh"), args, {
      cwd: opts.cwd, env: { PATH: "/usr/bin:/bin", FAKE_GH_LOG: consoleGh, FAKE_GH_STATE: ghState } as Record<string, string> as NodeJS.ProcessEnv,
    });
    return JSON.parse(stdout);
  }) as GhJsonRunner;
  const items = (o.items ?? []) as QueueItem[];
  const queue = { list: async () => items };
  const messages = new MessageStore(join(root, "messages"));
  const turnPr = makeTurnPr({ store, ghJson, workspaceDir: join(root, "ws"), projectsRoot });
  let looks = 0;
  let checks = 0;
  // The real lead policy (leadQuiet passes turnPr on); its last-turn read looks in this test's
  // projects folder. Counted, so a test waits for the end of each look and check.
  const lq = leadQuiet({ agents: store, userPresent: () => false, queue, workspaceDir: join(root, "ws"), messages, turnPr });
  const explained = leadExplained({
    agents: store, queue,
    messaged: leadMessaged({ messages, lastTurn: (rec) => lastTurnMessaged(rec, { workspaceDir: join(root, "ws"), projectsRoot }) }),
  });
  const q = new EventQueue({
    hub, agents: store, issues: { list: async () => [] }, acted: { recent: () => false },
    accept: async (r) => r.spawnedBy === LEAD,
    quiet: {
      ...lq,
      lead: {
        explained: (id) => explained(id).finally(() => { checks++; }),
        turnPr: (rec) => lq.lead!.turnPr!(rec).finally(() => { looks++; }),
      },
    },
  });
  await q.start();
  const sent: string[] = [];
  inbox = new MasterInbox({
    hub, events: q, tracker: new InputTracker(() => Date.now()), agentId: LEAD,
    send: async (text) => { sent.push(text); return true; }, digestGapMs: leadDigestGap(q),
  });
  inbox.start("idle", { tickMs: 0 });
  // A first line to the lead: the digest gap now holds every line that is not an alert.
  q.addQueueLine("qaaaaaaaa", "pr", "app-shop");
  await inbox.tick();
  expect(sent).toEqual(["[events] queue qaaaaaaaa pr app-shop"]);
  hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });

  const settings = join(root, "settings.json");
  writeFileSync(settings, JSON.stringify(buildHookSettings({ agentId: W, token, port })));
  child = spawn("bash", [SCRIPT, "--settings", settings], {
    cwd: repo,
    env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, LANG: "C.UTF-8", HOME: home,
      CHIEF_FAKE_LOG: join(root, "log"), CHOIBOT_AGENT_ID: W, CHIEF_FAKE_TURNS: "1", FAKE_GH_LOG: workerGh, FAKE_GH_STATE: ghState,
    } as Record<string, string> as NodeJS.ProcessEnv,
    stdio: ["pipe", "ignore", "ignore"],
  });
  await until("the session id from SessionStart", async () => (await store.load(W))?.sessionId);

  // One turn of the worker: the line, then the end of the console's look (and of its check).
  const turn = async (cmd: string, o: { checked?: boolean } = {}) => {
    const n = looks;
    const c = checks;
    child!.stdin!.write(`turn: ${cmd}\n`);
    await until("the look at the end of the turn", async () => looks > n);
    if (o.checked) await until("the check of the line", async () => checks > c);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    await inbox!.tick();
  };
  const viewCalls = () => lines(consoleGh).filter((l) => l.startsWith("pr view "));
  return { store, sent, turn, viewCalls, workerGh, consoleGh, hub };
}

describe("a PR that the worker opened itself: the lead's line", () => {
  it("the turn with `gh pr create`: one line at once, the record holds the PR; a second create keeps the old prAt; a turn with no sign makes no call", async () => {
    const t = await setup();
    await t.turn(CREATE, { checked: true });
    expect(lines(t.workerGh)).toEqual([CREATE.slice(3)]);
    expect(t.viewCalls()).toEqual([`pr view ${BRANCH} --json number,url,state,headRefName,isCrossRepository`]);
    const rec = (await t.store.load(W))!;
    expect(rec).toMatchObject({ prUrl: PR, prNumber: 12 });
    expect(rec.prAt).toBeGreaterThan(rec.turnAt!);
    // The alert skips the digest gap of the first line.
    await until("the PR line", async () => t.sent.length === 2);
    expect(t.sent[1]).toBe(LINE);
    t.hub.emitEvent({ type: "agent-hook", agentId: LEAD, event: "Stop" });

    // A second `gh pr create` (GitHub says the PR exists): one look, the old prAt, no line.
    await t.turn(CREATE);
    expect(t.viewCalls()).toHaveLength(2);
    const again = (await t.store.load(W))!;
    expect(again.prAt).toBe(rec.prAt);
    expect(again.turnAt).toBeGreaterThan(rec.turnAt!);
    expect(t.sent).toHaveLength(2);

    // A turn with no `gh pr create`: no call of gh.
    await t.turn("echo hi");
    expect(t.viewCalls()).toHaveLength(2);
    expect(t.sent).toHaveLength(2);
  }, 60_000);

  it("an open queue item of the worker explains the turn: the PR is recorded, and no line", async () => {
    const t = await setup({ items: [{ id: "qbbbbbbbb", agentId: W, status: "open" }] });
    await t.turn(CREATE, { checked: true });
    expect(t.viewCalls()).toHaveLength(1);
    expect(await t.store.load(W)).toMatchObject({ prUrl: PR, prNumber: 12 });
    expect(t.sent).toHaveLength(1);
  }, 60_000);
});
