// server/agents/recovery.ts
// Self-healing agent recovery: resume/reconcile dead agents (restoring their
// full conversation via the runtime's resume path when the transcript survives).
import { startModel, type AgentModel } from "./model.js";
import { isPersistentKind, type AgentRecord, type SessionStore } from "./store.js";
import type { TerminalManager } from "./terminal.js";
import { pick } from "./runtimes/index.js";
import { claudeAgentEnv, claudeRuntime, LEAD_STREAM_ENV, LEAD_STREAM_FLAGS, noProjectSources } from "./runtimes/claude.js";
import { claudePromptProblem, claudeTextProblem } from "./runtimes/claude-commands.js";
import { sendWhenReady } from "../issues/reply.js";
import type { Preset } from "./runtimes/types.js";
import { agentPrompt, type ChiefPromptOpts } from "./argv.js";
import { specFirst } from "./method.js";
import { isLocalRepo } from "./localrepo.js";
import { resolveWidgetsDataDir } from "../widgets/paths.js";
import { ensureChoiBotExcluded } from "./upload.js";
import { fleetMasterSystemPrompt } from "../master/prompt.js";
import { resolveMasterDataDir } from "../master/paths.js";
import { coordinatorSystemPrompt } from "../coordinator/prompt.js";
import { COORDINATOR_MODEL, resolveCoordinatorDataDir } from "../coordinator/paths.js";
import { resolveCronDataDir } from "../../bin/lib/cronspec.js";
import { loginInPlaceOf, type AccountPaths } from "./accounts.js";
import { chiefPromptFor } from "../chief/brain/prompt.js";
import { chiefActive, chiefPaths, resolveChiefDataDir, CHIEF_PROMPT_REV, agentIdentityEnv } from "../chief/paths.js";
import { AREA_RE, AreaStore } from "../chief/leads/areas.js";
import { leadSystemPrompt } from "../chief/leads/prompt.js";
import { randomUUID } from "node:crypto";
import { readAbout, roleCharter } from "../chief/leads/charter.js";
import { ROLE_STRONG_ERR, roleById } from "../chief/leads/roles.js";
import { areaWorkDir, workFolderArea, workerLaunchRole } from "../chief/leads/workdir.js";
import { hardenedDeployment } from "../chief/hardened.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isClone } from "./agentclone.js";
import type { ChiefWait } from "../chief/chiefwait.js";
import type { LoginHold } from "./loginhold.js";
import { hostOf } from "./host.js";
import { chiefCurrent, sessionAccount } from "../chief/chiefaccount.js";
import { onChain } from "../chief/files.js";
import { HELD_WHY } from "./headless/host.js";
import { CONSOLE_STOPS } from "./headless/transport.js";
import { HEADLESS_HELD, WHY_TERMINAL, chiefHeadlessWanted, endLeftHeadless, headless, headlessOffWhy, leadsHeadlessWanted, leftHeadless, type LaunchOutcome } from "./headless/wiring.js";
import { helperLaunchOf } from "./launch.js";
import { LEAD_REMOVED_ERR } from "../chief/leads/areas.js";
import { subsWork } from "../../src/lib/bgWork.js";

// The Claude transcript helpers moved into the Claude runtime adapter;
// re-exported here so existing imports keep working.
export { claudeTranscriptPath, ensureTranscriptAt, shouldResume } from "./runtimes/claude.js";

// Everything resumeAgent/reconcileAgents need, decoupled from the HTTP layer so
// both the boot reconciler and the resume endpoint can share one path (DRY).
export interface RecoveryCtx {
  terminals: TerminalManager;
  store: SessionStore;
  port: number;
  workspaceDir: string;
  // Where the Claude login dirs live (accounts.ts). Production omits it and the
  // runtime resolves it from the environment; tests aim it at a fixture.
  accounts?: AccountPaths;
  // CLAUDE-ONLY test seam, and named so. When both are provided they replace
  // the runtime's prepare() for writing per-agent hook settings — which is a
  // Claude-shaped job: a settings-file path plus a writer. Codex configures
  // itself through a whole generated CODEX_HOME (hook plugin, skills, trust
  // entries, an auth symlink) that has no path-plus-writer form, so a Codex
  // record must never come down here: it would launch against the user's real
  // ~/.codex with no hooks and no status reporting. resumeAgent enforces that
  // by ignoring these for any non-Claude runtime.
  //
  // Production leaves them unset (makeRecoveryCtx omits both, so the runtime
  // adapter handles it); fakes in tests stub them to keep resume logic
  // exercisable without touching the real filesystem.
  claudeHooksPathFor?: (rec: AgentRecord) => string;
  writeClaudeHookSettings?: (rec: AgentRecord, settingsPath: string) => Promise<void>;
  // The second account's sign-in (chief/chiefwait.ts): a persistent agent waits for it.
  chiefWait?: Pick<ChiefWait, "mayStart">;
  // The persistent agents that a "Sign out" stopped (agents/loginhold.ts): one waits until its
  // login is signed in again.
  loginHold?: Pick<LoginHold, "mayStart">;
  // The exit handler's set of the ids that strong protection stops (exit.ts `refused`): their
  // exit gives "error" in silence. Absent: such an exit is a usual one.
  refusedExits?: Set<string>;
  // The wait of a kept line for the screen (typeKeptLine; issues/reply.ts sendWhenReady). Tests
  // make it short; production leaves it unset.
  sleep?: (ms: number) => Promise<void>;
  // The move of a persistent agent between its terminal and no terminal (moveLeadHost):
  // chief/relaunch.ts restartSession with its `when` (index.ts). Absent: a live one does not move now.
  relaunchLead?: (id: string, when: (rec: AgentRecord, busy: boolean) => Promise<boolean>) => Promise<{ outcome: string; error?: string }>;
}

// The host of the next start of a persistent agent (a lead, the fleet master, the Coordinator): no
// terminal when the wiring takes it (headless/wiring.ts whyTerminal: the switch of its kind, not
// terminal:true, a transport for its account), else the terminal. No wiring: the terminal.
export function wantedHost(rec: AgentRecord): "terminal" | "headless" {
  return headless()?.eligible(rec) ? "headless" : "terminal";
}

export const MOVE_IDLE_ERR = "Possible when the lead is idle.";

// Why a persistent agent cannot run with no terminal from its next start (its terminal choice
// aside), or null: it can. The wiring's whyTerminal; no wiring: the switch of its kind is off (the
// leads', or the chief switch of the fleet master and the Coordinator), else why the boot made none
// (no systemd user scope, or no helper takes them). The move (moveLeadHost) and the leads row
// (noTerminalOffer) read this one answer.
function noTerminalWhy(rec: AgentRecord): string | null {
  const w = headless();
  if (w) return w.whyTerminal({ ...rec, terminal: undefined });
  const lead = rec.kind === "lead";
  const on = lead ? leadsHeadlessWanted() : chiefHeadlessWanted();
  return on ? headlessOffWhy() ?? WHY_TERMINAL.noHelper : lead ? WHY_TERMINAL.leadsOff : WHY_TERMINAL.chiefOff;
}

// The switch of the leads is on (the wiring's, else the env's): GET /api/leads tells the page.
export function noTerminalLeadsOn(): boolean {
  const w = headless();
  return w ? w.leadsOn : leadsHeadlessWanted();
}

// The item "Run with no terminal" of a lead's pane, for its row of GET /api/leads. null: no item
// (not a lead, a lead with no terminal already, or the switch of the leads is off). Else the
// reason that holds the move, as moveLeadHost gives it (removed, running, then noTerminalWhy), or
// none: the move can happen.
export function noTerminalOffer(rec: AgentRecord): { why?: string } | null {
  if (rec.kind !== "lead" || rec.host === "headless") return null;
  if (!noTerminalLeadsOn()) return null;
  const why = rec.removedAt !== undefined ? LEAD_REMOVED_ERR : rec.status === "running" || subsWork(rec) ? MOVE_IDLE_ERR : noTerminalWhy(rec);
  return why ? { why } : {};
}
// At boot only recent input holds a move: the output of a reattach is not a turn.
const BOOT_INPUT_QUIET_MS = 5_000;

// The move of a lead to its terminal or to no terminal (POST /api/agents/:id/host, and at boot).
// The fleet master and the Coordinator move the same way at boot (lead.ts moveAtBoot).
// Not while it runs. The choice goes in the record (terminal:true for the terminal, none for no
// terminal), in the relaunch's `when`, so the start after the kill reads it. A lead that does not
// live, or that lives on the target host already, only gets the choice. A live lead on the other
// host: its program ends and it starts again on the target host with the same session, through
// the relaunch (its feed holds the messages until its SessionStart: lead.ts holdOnRelaunch). At
// boot (o.boot) the record keeps its choice: the lead goes where wantedHost says.
export async function moveLeadHost(
  rec: AgentRecord, to: "terminal" | "headless", ctx: RecoveryCtx, o: { boot?: boolean } = {},
): Promise<{ ok: true; next?: true } | { ok: false; why: string }> {
  if (!isPersistentKind(rec.kind)) return { ok: false, why: "Only a lead, the fleet master or the Coordinator moves between a terminal and no terminal." };
  if (rec.removedAt !== undefined) return { ok: false, why: LEAD_REMOVED_ERR };
  if (rec.status === "running" || subsWork(rec)) return { ok: false, why: MOVE_IDLE_ERR };
  const w = headless();
  if (to === "headless") {
    const why = noTerminalWhy(rec);
    if (why) return { ok: false, why };
  }
  const terminal = to === "terminal" ? true : undefined;
  const choose = async (cur: AgentRecord) => { if (!o.boot && cur.terminal !== terminal) await ctx.store.patch(cur.id, { terminal }); };
  const onHost = hostOf(rec.id);
  const t = onHost ?? ctx.terminals;
  const live = t.has(rec.id) || (await hasPersistedSession(t, rec.id));
  if (!live || (onHost ? "headless" : "terminal") === to) {
    await choose(rec);
    // next: a lead that does not live gets the choice for its next start (the pane says so).
    return live ? { ok: true } : { ok: true, next: true };
  }
  if (!ctx.relaunchLead) return { ok: false, why: "The console cannot move a live lead now." };
  const r = await ctx.relaunchLead(rec.id, async (cur, busy) => {
    if (cur.status === "running" || subsWork(cur) || cur.removedAt !== undefined) return false;
    // Its host changed while this move waited for the lock (another move took it): no second
    // restart. A boot move then sees it on its wanted host and stops (lead.ts moveAtBoot).
    if (hostOf(cur.id) !== onHost) return false;
    if (o.boot ? Date.now() - (ctx.terminals.lastInputAt?.(cur.id) ?? 0) < BOOT_INPUT_QUIET_MS : busy) return false;
    // No terminal: a turn, or a message that the program did not take yet.
    if (onHost && w && (w.inTurn(cur.id) || w.hostFor(cur.id).pending(cur.id).length > 0)) return false;
    await choose(cur);
    return true;
  });
  if (r.outcome === "relaunched") return { ok: true };
  if (r.outcome === "retry-on-idle") return { ok: false, why: MOVE_IDLE_ERR };
  return { ok: false, why: r.error ?? `the move did not end (${r.outcome})` };
}

// A master's identity lives in its system prompt, not its transcript, so it is
// re-applied on every relaunch (resume included). null = not a master. Exported for tests.
// `workspaceDir`: a lead with a role gets its work folder there (chief/leads/workdir.ts); with
// none, its prompt says that it has no workers on this console.
export async function masterPreset(rec: AgentRecord, chief?: ChiefPromptOpts, workspaceDir?: string): Promise<Preset | null> {
  const kind = rec.kind;
  if (kind === "fleet-master") {
    return { systemPrompt: fleetMasterSystemPrompt({
      repoDir: process.cwd(), masterDataDir: resolveMasterDataDir(), claudeBin: claudeRuntime.bin(),
      cronDataDir: resolveCronDataDir(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(chief ? { chief } : {}),
    }) };
  }
  // The Coordinator (server/coordinator): its narrow prompt and its own, cheaper model. It runs
  // only with the chief active (reconcile skips it otherwise).
  if (kind === "coordinator" && chief) {
    return {
      systemPrompt: coordinatorSystemPrompt({ dataDir: resolveCoordinatorDataDir(), chief }),
      ...(COORDINATOR_MODEL ? { model: COORDINATOR_MODEL } : {}),
    };
  }
  if (kind === "lead" && chief && rec.area !== undefined && !AREA_RE.test(rec.area)) {
    console.warn(`[chief] lead ${rec.id} has a bad area ${JSON.stringify(rec.area)}; using the worker prompt`);
    return null;
  }
  if (kind === "lead" && chief && rec.area) {
    // Reached only with the chief active (reconcile skips leads otherwise).
    const chiefDir = resolveChiefDataDir();
    const entry = (await new AreaStore(chiefPaths(chiefDir).areas, { exists: async () => true }).read())[rec.area];
    const repos = entry?.repos;
    const consoleDir = join(chiefPaths(chiefDir).leadsDir, rec.area);
    // A lead with a role: its role's charter and the user's about text, read at each launch.
    const role = roleById(entry?.role);
    // Strong protection: a lead with a role does not start on this version (chief/leads/roles.ts).
    // Here too, as a relaunch or a Resume does not pass ensureLead.
    if (role && hardenedDeployment()) throw new Error(ROLE_STRONG_ERR);
    const charter = role
      ? roleCharter(role, await readAbout(consoleDir).catch(() => ""))
      : await readFile(join(consoleDir, "charter.md"), "utf8").catch(() => "");
    return { systemPrompt: leadSystemPrompt({
      area: rec.area, charter, repos: Array.isArray(repos) ? repos : [], cli: chief.cli, brain: chief.brain, chiefDir,
      method: specFirst(),
      ...(role ? { role } : {}),
      ...(role && workspaceDir ? { workDir: areaWorkDir(workspaceDir, rec.area) } : {}),
    }) };
  }
  return null;
}

// Bring one agent back if it isn't already live. "alive" = the session survived
// (already tracked here, or a live dtach socket we reattached). Otherwise spawn
// a fresh runtime CLI, resuming its conversation when the transcript is intact
// ("resumed") or cold-starting in the worktree when it isn't ("cold").
// `prompt` is submitted as the first turn of the relaunched session (a new
// prompt sent to a stopped closed agent). It is not used when the session is
// still alive. With no `prompt`, a start with no session to resume sends the
// agent's kept first message (firstPrompt, store.ts): Claude never took it in.
// One start at a time per id (the Resume route, the boot, a relaunch, a revive): a second start
// waits for the first and then finds its session alive. Without it, two starts of one stale
// record could each write a new hook token, and the record could keep the second token while the
// live session has the first. Not re-entrant: nothing inside starts the same id again.
export function resumeAgent(
  rec: AgentRecord,
  ctx: RecoveryCtx,
  opts: { prompt?: string } = {},
): Promise<"resumed" | "cold" | "alive" | "waits"> {
  const prev = resumeChains.get(rec.id) ?? Promise.resolve();
  const run = prev.then(() => resumeAgentNow(rec, ctx, opts), () => resumeAgentNow(rec, ctx, opts));
  const tail = run.catch(() => {});
  resumeChains.set(rec.id, tail);
  void tail.then(() => { if (resumeChains.get(rec.id) === tail) resumeChains.delete(rec.id); });
  return run;
}

const resumeChains = new Map<string, Promise<unknown>>();

async function resumeAgentNow(
  rec: AgentRecord,
  ctx: RecoveryCtx,
  opts: { prompt?: string },
): Promise<"resumed" | "cold" | "alive" | "waits"> {
  // A removed lead never starts. This check is first, before the alive return.
  if (rec.removedAt !== undefined) throw new Error(LEAD_REMOVED_ERR);
  // Strong protection: a lead with a role and a worker in a work folder do not run on this
  // version. The check comes before the alive return, so a session from before the move stops.
  if (hardenedDeployment() && (await isRoleAgent(rec, ctx.workspaceDir))) await refuseRoleAgent(rec.id, ctx);
  // This start passed the check: the reason of an earlier refusal goes.
  if (rec.refused) await ctx.store.patch(rec.id, { refused: undefined });
  const t = hostOf(rec.id) ?? ctx.terminals;
  if (t.has(rec.id)) return "alive";
  if (await t.reattach(rec.id)) return "alive";
  // A worker that waits for a login with room or for the sign-in (spawn.ts waitsLogin) has no
  // session yet. Only the minute's check or a move starts it (agents/api.ts startWaiting), with
  // its kept first message: a restart, Resume or Reopen leaves it waiting.
  if (rec.waitsLogin) return "waits";
  // A persistent agent (a lead, the fleet master, the Coordinator): its host now (wantedHost). A
  // headless worker (headless/wiring.ts) with the flag off: nothing is prepared or started. A
  // headless worker whose scope is not live, on a console whose boot holds new starts (wiring.ts
  // hold: no systemd user scope, a Claude below the floor of the stream path, or a helper that did
  // not answer), or whose wiring has the three switches off (a run left, the way back): it starts
  // in a terminal, on its session.
  const lead = isPersistentKind(rec.kind);
  const lw = headless();
  // A Codex worker runs with no terminal only (headless/wiring.ts codexWhy): no start, with the
  // reason, when the wiring does not take it. A record of the terminal Codex of an earlier console
  // starts with no terminal too, on a new thread: its old one is not in the runner's folder.
  const codex = pick(rec).id === "codex";
  if (codex) {
    const why = lw ? lw.whyTerminal(rec) : WHY_TERMINAL.codexWorkersOff;
    if (why) throw new Error(why);
    if (rec.host !== "headless") {
      await ctx.store.patch(rec.id, { host: "headless", sessionId: null });
      rec = { ...rec, host: "headless", sessionId: null };
    }
  }
  const workerOut = !lead && !codex && rec.host === "headless" && lw !== null && (lw.hold !== null || lw.switchesOff);
  const to = lead ? wantedHost(rec) : rec.host === "headless" && !workerOut ? "headless" : "terminal";
  const hw = to === "headless" ? headless() : null;
  if (!lead && rec.host === "headless" && !hw && !workerOut) throw new Error(`${rec.id} is a headless worker, and headless workers are off (AGENT_HEADLESS)`);
  // A persistent agent of the second account waits for that account's sign-in (chief/
  // chiefwait.ts): no session starts, and its record keeps its status.
  if (ctx.chiefWait && !(await ctx.chiefWait.mayStart(rec.id))) return "waits";
  // The same for a persistent agent that a sign-out stopped, until its login is signed in again.
  if (ctx.loginHold && !(await ctx.loginHold.mayStart(rec))) return "waits";
  // A persistent agent that ran with no terminal starts in its terminal: the scope that is left
  // stops first, also when its record lost its host (the host that owns it still knows the id). A
  // scope that does not stop: no start (it never runs twice). The same for a worker of workerOut.
  if ((lead && to === "terminal" && (rec.host === "headless" || leftHeadless(rec.id))) || workerOut) {
    await stopLeftScope(rec.id, ctx, rec.kind === "lead" ? "lead" : lead ? "agent" : "worker");
    await ctx.store.patch(rec.id, { host: undefined });
    rec = { ...rec, host: undefined };
  }

  // A console-made agent (the Coordinator, a lead, the fleet master) whose Claude login is
  // signed out starts on a login that works: nobody would see why it does nothing. A worker
  // keeps its login: its pane says that the login is signed out, and the user moves it.
  if (isPersistentKind(rec.kind)) {
    const next = await loginInPlaceOf(rec.account, ctx.accounts).catch(() => null);
    if (next) {
      console.warn(`[accounts] ${rec.id}: its Claude login ${rec.account ?? "default"} is signed out; it starts on ${next.account ?? "default"}`);
      await ctx.store.patch(rec.id, { account: next.account });
      rec = { ...rec, account: next.account };
    }
  }

  // Records carry their spawn dir; older ones don't, so infer it as before —
  // workspace agents run at the workspace root, repo agents in their worktree.
  const cwd = rec.cwd ?? (rec.repo ? rec.worktree : ctx.workspaceDir);
  const runtime = pick(rec);
  // Chief of staff (spec §5.2): read once, so the env and the status patch agree.
  const chief = chiefActive();
  // The rule, on every console with the chief core on: a start in another state than the record's
  // last start (another rev, or another account: a boot with the chief core off runs every agent
  // as the console's account; a record with no rev or no account) gets a new hook token, so the
  // token of the earlier state is no longer valid (chief/auth.ts). On a console of one account
  // too: a rev change or a changed probe result gives each stale start a new token. A console
  // with the core off never changes a token. Before the hook settings and the env are made,
  // which both carry it.
  if (chief && !chiefCurrent(rec)) {
    const hookToken = randomUUID();
    await ctx.store.patch(rec.id, { hookToken });
    rec = { ...rec, hookToken };
  }
  const chiefPrompt: ChiefPromptOpts | undefined = await chiefPromptFor(rec.kind, { repoDir: process.cwd() });
  // A master's identity lives in its system prompt, not its transcript, so it
  // is re-applied on every relaunch (resume included). Computed BEFORE
  // prepare() so both it and buildArgs carry the same prompt — Claude delivers
  // it via --append-system-prompt, Codex via the generated AGENTS.md.
  // The master check stays first: a master never gets the widgets text. A role lead's worker
  // gets its role's prompt; a worker in a work folder with no role for it, or in a folder that
  // is not this workspace's, fails the launch (workdir.ts workerLaunchRole), as does an
  // areas.json that cannot be read.
  const preset: Preset = (await masterPreset(rec, chiefPrompt, ctx.workspaceDir))
    ?? { systemPrompt: agentPrompt(rec, resolveWidgetsDataDir(), chiefPrompt, (await workerLaunchRole(rec, ctx.workspaceDir)) ?? undefined, specFirst(), { noRemote: rec.repo ? await isLocalRepo(rec.repo).catch(() => false) : false }) };
  let env: Record<string, string> | undefined;
  let settingsPath: string | undefined;
  // The seam is Claude-shaped (see RecoveryCtx) — every other runtime keeps its
  // own prepare(), whatever a caller passes.
  if (runtime.id === "claude" && ctx.claudeHooksPathFor && ctx.writeClaudeHookSettings) {
    settingsPath = ctx.claudeHooksPathFor(rec);
    await ctx.writeClaudeHookSettings(rec, settingsPath);
    // The seam skips the adapter's shadow-dir sync, but the account still has
    // to reach the child: an agent pinned to a login must not silently run
    // under the default one. Hardened: AGENT_CLAUDE_CONFIG_DIR (ruling F1).
    const accountEnv = claudeAgentEnv(rec, ctx.accounts);
    if (Object.keys(accountEnv).length) env = accountEnv;
  } else {
    ({ env, settingsPath } = await runtime.prepare(rec, {
      port: ctx.port, workspaceDir: ctx.workspaceDir, systemPrompt: preset.systemPrompt,
      accounts: ctx.accounts,
    }));
  }
  // Both branches above: the identity is merged into their env, never replacing it.
  if (chief) env = { ...(env ?? {}), ...agentIdentityEnv(rec) };

  // Worktrees created before the exclusion moved to creation time only get
  // .choibot/ excluded on their first screenshot upload — ensure it here too so
  // the files of pre-existing agents there never dirty their Changes rail.
  // Strong protection: an agent's own clone got its excludes when it was made (no git there).
  if (rec.repo && !isClone(rec)) {
    try {
      await ensureChoiBotExcluded(rec.worktree, rec.repo);
    } catch {
      /* cosmetic — never blocks a resume */
    }
  }

  const canResume = await runtime.canResume(rec, cwd);
  // A cold start of a Claude agent before its first turn: the task goes in again (a resume has
  // it in its session). Never for Codex or a headless worker (store.ts firstPrompt).
  // A first prompt that the start check refuses (runtimes/claude-commands.ts; a record from before
  // that rule) is not sent again: the agent starts with no prompt, not with a failed start.
  // A kept first prompt that no Claude argv word can hold (a control character other than LF and
  // TAB, more than 131071 bytes: claudeTextProblem; a record from before that rule) is neither
  // sent nor typed: the start goes on without it, the record drops it, and one log line names the
  // agent's id (never the text).
  const keptBad = opts.prompt === undefined && runtime.id === "claude" && !hw && rec.firstPrompt !== undefined
    && claudeTextProblem(rec.firstPrompt) !== null;
  if (keptBad) console.warn(`[recovery] ${rec.id}: its kept first message cannot go to Claude (a control character or too long); the start goes on without it`);
  const resend = opts.prompt === undefined && !canResume && runtime.id === "claude" && !hw && rec.firstPrompt !== undefined
    && !keptBad && !claudePromptProblem(rec.firstPrompt);
  const prompt = opts.prompt ?? (resend ? rec.firstPrompt : undefined);
  // A kept line of the forms of claudePromptProblem is never dropped in silence: the agent starts
  // with no prompt word, and the line is typed in one time when the screen takes a paste
  // (typeKeptLine). Claude's UserPromptSubmit hook clears firstPrompt (api.ts), so a later start
  // types it again only when it never went in. Also on a resume: such a line goes in only by typing.
  const typeKept = opts.prompt === undefined && runtime.id === "claude" && !hw && rec.firstPrompt !== undefined
    && !keptBad && claudePromptProblem(rec.firstPrompt) !== null;
  // The model (model.ts startModel), also on a resume: a resumed session keeps the model it was
  // saved on unless --model says another (code.claude.com/docs/en/model-config).
  const model = runtime.id === "claude" && !preset.model ? startModel(rec, { fresh: !canResume }) : undefined;
  // runModel: the model of this start (the --model passed). None passed (a resumed lead or master
  // session): the field stays, as the session goes on on the model it was saved on.
  const runModel = preset.model ?? model;
  // A persistent agent of the second account reads no project sources, on a cold start and on a
  // resume alike (runtimes/claude.ts noProjectSources). Decided per record, never by chiefActive().
  const projectSourcesOff = noProjectSources(rec);
  // A headless worker (headless/wiring.ts) starts again headless; the prompt is its first message.
  // A persistent agent with no terminal: the args of its terminal start, then LEAD_STREAM_FLAGS (no
  // question tool: nobody would see it), with LEAD_STREAM_ENV.
  if (hw) {
    // A Codex worker: its pick (absent: the tool's default), and its id (the name of its profile).
    const runPreset = model ? { ...preset, model } : codex && rec.runModel ? { ...preset, model: rec.runModel } : preset;
    const args = runtime.buildArgs(
      runPreset,
      { settingsPath, resume: canResume ? rec.sessionId! : undefined, cwd, id: rec.id, promptSnapshotOff: chief, projectSourcesOff },
    );
    const leadArgs = lead ? [...args, ...LEAD_STREAM_FLAGS] : args;
    const leadEnv = lead ? { ...(env ?? {}), ...LEAD_STREAM_ENV } : env;
    let started: LaunchOutcome;
    try {
      started = await hw.launch(rec, { cwd, args: leadArgs, command: runtime.bin(), env: leadEnv, settingsPath });
    } catch (e) {
      // A persistent agent with no terminal that does not start (a relaunch, the boot, its first
      // start with no terminal), unless another console holds it (that console runs it) or this
      // console stops (its next boot takes it back): "error", and a quick end (store.ts quickEnds).
      const why = e instanceof Error ? e.message : "";
      if (lead && !why.startsWith(HELD_WHY) && !why.endsWith(CONSOLE_STOPS)) {
        await noStartComes(rec.id, ctx);
        await hw.launchFailed(rec.id);
      }
      throw e;
    }
    // The helper found no Claude sign-in (78 before any start): the hold at once, with the task of
    // this start for a worker; no status step here, and the callers do none for "waits".
    if (started === "no-sign-in") { hw.held(rec.id, opts.prompt); return "waits"; }
    await ctx.store.patch(rec.id, { status: "idle", chiefRev: chief ? CHIEF_PROMPT_REV : undefined, chiefAs: chief ? sessionAccount(rec.id) : undefined, ...(runModel ? { runModel } : {}), ...(rec.modelWaits ? { modelWaits: undefined } : {}), ...(lead ? { host: "headless" as const } : {}) });
    await hw.first(rec.id, opts.prompt);
    return canResume ? "resumed" : "cold";
  }
  const args = runtime.buildArgs(
    model ? { ...preset, model } : preset,
    { settingsPath, resume: canResume ? rec.sessionId! : undefined, cwd, prompt, promptSnapshotOff: chief, projectSourcesOff },
  );
  const bin = runtime.bin();
  const helperLaunch = helperLaunchOf(rec, "terminal", bin, args);
  // The one sign-in: the helper can end this start with 78 before Claude runs (no sign-in token),
  // and the hold of that exit has no prompt (exit.ts). The line of this start is kept as the first
  // message (store.ts firstPrompt), so the start after the sign-in sends it (api.ts startWaiting).
  // Claude's take of it (the hook route) ends the kept copy.
  if (helperLaunch.verb === "spawn-claude" && opts.prompt?.trim()) {
    await ctx.store.patch(rec.id, { firstPrompt: opts.prompt, firstPromptAt: Date.now() });
  }
  ctx.terminals.spawn({ id: rec.id, cwd, args, command: bin, env, persist: true, helperLaunch });
  // Comes up idle, waiting for input; UserPromptSubmit flips it to running.
  // chiefRev and chiefAs ride in the same write: set when launched with the identity env,
  // cleared (undefined is dropped by JSON) when launched without it.
  // A start in a terminal: the quick ends of its runs with no terminal are over (store.ts quickEnds).
  await ctx.store.patch(rec.id, {
    status: "idle", chiefRev: chief ? CHIEF_PROMPT_REV : undefined, chiefAs: chief ? sessionAccount(rec.id) : undefined, ...(runModel ? { runModel } : {}), ...(rec.modelWaits ? { modelWaits: undefined } : {}), ...(resend || typeKept ? { firstPromptAt: Date.now() } : {}),
    ...(keptBad ? { firstPrompt: undefined, firstPromptAt: undefined } : {}),
    ...(rec.quickEnds !== undefined ? { quickEnds: undefined } : {}),
  });
  if (typeKept) typeKeptLine(ctx, rec.id, rec.firstPrompt!);
  return canResume ? "resumed" : "cold";
}

// The kept line of a start (typeKept above): one paste when the screen is ready, as a Telegram
// reply to an agent that starts (issues/reply.ts sendWhenReady). Not ready in time or not live:
// nothing is written, the line stays in the record, and the next start types it.
function typeKeptLine(ctx: RecoveryCtx, id: string, line: string): void {
  void sendWhenReady(ctx.terminals, id, line, ctx.sleep).catch(() => "not-live" as const).then((r) => {
    if (r !== "sent") console.warn(`[recovery] ${id}: its kept first message was not typed in (${r}); the next start types it`);
  });
}

// The scope of an agent that ran with no terminal, before a start in its terminal: it stops (its end
// is taken) on the host that owns it, the user gets the messages that it did not take (the words
// of a restart), and its folders go (hostOf then gives the terminal): wiring.ts endLeftHeadless.
// A throw with a plain reason, and one log line. A persistent agent's run that did not stop (not
// one that another console holds) puts it in "error" (noStartComes). who: the word of the texts.
async function stopLeftScope(id: string, ctx: Pick<RecoveryCtx, "store">, who: "lead" | "agent" | "worker"): Promise<void> {
  try {
    await endLeftHeadless(id);
  } catch (e) {
    const held = e instanceof Error && e.message === HEADLESS_HELD;
    console.warn(`[${who === "lead" ? "leads" : "recovery"}] ${id}: not started in its terminal: its run with no terminal did not end (${e instanceof Error ? e.message : String(e)})`);
    if (!held && who !== "worker") await noStartComes(id, ctx);
    throw new Error(held
      ? `Another console holds this ${who}. Try again when that console has stopped.`
      : `The ${who}'s run with no terminal did not stop, so it does not start in its terminal. See the console's log.`);
  }
}

// A persistent agent with no terminal whose start did not happen: "error". No start comes, so its lines do not wait
// for one (composer.ts leadStartComes), and a Resume shows the reason. The start's own throw stays.
async function noStartComes(id: string, ctx: Pick<RecoveryCtx, "store">): Promise<void> {
  await ctx.store.patch(id, { status: "error" })
    .catch((err: unknown) => console.warn(`[leads] ${id}: status not saved: ${err instanceof Error ? err.message : String(err)}`));
}

// Move an agent to another Claude login. CLAUDE_CONFIG_DIR is read once at
// process start, so a live agent has to be relaunched: end its PTY, then bring
// it back through the normal resume path, which restores the conversation via
// `--resume` (the transcript is shared between account dirs — see accounts.ts).
// A dead agent just takes the new account; its next Resume uses it. The record
// is patched BEFORE the kill so the exit handler's own status patch (load+save
// of the whole record) can never overwrite the account with the old one.
export async function switchAccount(
  rec: AgentRecord,
  account: string | undefined,
  ctx: RecoveryCtx,
): Promise<"resumed" | "cold" | "patched"> {
  return onChain(restartKey(rec.id), () => restartWith(rec.id, { account }, ctx));
}

// One change of an agent at a time: a login move holds this chain, and the route of the model
// holds it for the whole of its change (api.ts changeModel), so each start has both.
export const restartKey = (id: string): string => `agent-restart:${id}`;

// Give a worker with a terminal another model: its Claude reads --model once, at its start, so a
// live one starts again as above. The caller holds the chain of restartKey, checks that the worker is
// idle (a restart cuts a turn), and on a throw writes the old model back. A program with no terminal is asked (host.ts setModel).
export async function switchModel(rec: AgentRecord, model: AgentModel, ctx: RecoveryCtx): Promise<"resumed" | "cold" | "patched"> {
  return restartWith(rec.id, { model, runModel: model }, ctx);
}

async function restartWith(
  id: string, fields: Pick<Partial<AgentRecord>, "account" | "model" | "runModel">, ctx: RecoveryCtx,
): Promise<"resumed" | "cold" | "patched"> {
  await ctx.store.patch(id, fields);
  const t = hostOf(id) ?? ctx.terminals;
  const live = t.has(id) || (await hasPersistedSession(t, id));
  if (!live) return "patched";
  t.kill(id);
  if (!(await waitUntilGone(t, id))) {
    // The old session would not end. Resuming now would just reattach it, still
    // on the old login or model, while the record claims the new one — say so instead.
    throw new Error("the running session did not end; try again");
  }
  // Read after the kill: an agent that was closed or removed in that wait does not start again.
  const next = await ctx.store.load(id);
  if (!next || next.closedAt !== undefined || next.removedAt !== undefined) return "patched";
  const outcome = await resumeAgent(next, ctx);
  // "waits": the record has its new login or model; the session starts after the second sign-in.
  return outcome === "alive" || outcome === "waits" ? "patched" : outcome;
}

// A lead with a role, or a worker in a work folder (keyed on its cwd: no areas.json is needed).
// For a lead, an areas.json that cannot be read gives false: the launch goes on, and
// masterPreset reads the file again.
async function isRoleAgent(rec: AgentRecord, workspaceDir: string): Promise<boolean> {
  if (workFolderArea(rec, workspaceDir) !== null) return true;
  if (rec.kind !== "lead" || !rec.area || !AREA_RE.test(rec.area)) return false;
  try {
    const entry = (await new AreaStore(chiefPaths(resolveChiefDataDir()).areas, { exists: async () => true }).read())[rec.area];
    return roleById(entry?.role) !== null;
  } catch {
    return false;
  }
}

// Strong protection: throws ROLE_STRONG_ERR (chief/leads/lead.ts, resumeAgent). A live session of
// a role agent (held here, or one that lives on for a reattach) is stopped first, with one log
// line, and its record says "error" with the reason. A held session's exit goes through the exit
// handler's `refused` set: "error" again, in silence (no "finished" message). A session that is
// not held here fires no exit, so its id never goes in the set. With no live session, nothing of
// the agent changes.
export async function refuseRoleAgent(id: string, ctx: Pick<RecoveryCtx, "terminals" | "store" | "refusedExits">): Promise<never> {
  const t = hostOf(id) ?? ctx.terminals;
  const held = t.has(id);
  if (held || (await hasPersistedSession(t, id))) {
    await ctx.store.patch(id, { status: "error", refused: { text: ROLE_STRONG_ERR, at: Date.now() } })
      .catch((e: unknown) => console.warn(`[chief] ${id}: its record is not marked: ${e instanceof Error ? e.message : e}`));
    if (held) ctx.refusedExits?.add(id);
    t.kill(id);
    console.warn(`[chief] ${id}: its session is stopped: ${ROLE_STRONG_ERR}`);
  }
  throw new Error(ROLE_STRONG_ERR);
}

async function hasPersistedSession(terminals: Pick<RecoveryCtx["terminals"], "hasSession">, id: string): Promise<boolean> {
  return typeof terminals.hasSession === "function" ? terminals.hasSession(id) : false;
}

// kill() is asynchronous on both ends: the local PTY exits a beat later, and
// the dtach master (pkill'd) removes its socket when it goes. Spawning before
// both are gone would either throw ("terminal already exists") or `-A`ttach to
// the dying master. Bounded: a wedged session falls through and the spawn's
// own error surfaces instead of hanging the request. Resolves false on timeout.
export async function waitUntilGone(terminals: Pick<RecoveryCtx["terminals"], "has" | "hasSession">, id: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!terminals.has(id) && !(await hasPersistedSession(terminals, id))) {
      // Let the exit handler's status patch land before resume writes its own.
      await new Promise((r) => setTimeout(r, 150));
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

// Boot reconciliation: resume every dead, non-done agent that is not closed. A
// closed agent stays stopped until an explicit Reopen/Resume or a new prompt
// (closed.ts); boot never brings it back. One agent's failure
// must never abort the loop or crash boot, so each is wrapped in try/catch.
export async function reconcileAgents(
  ctx: RecoveryCtx,
): Promise<{ resumed: string[]; cold: string[]; alive: string[]; waits: string[]; failed: string[] }> {
  const out = {
    resumed: [] as string[],
    cold: [] as string[],
    alive: [] as string[],
    // Persistent agents that wait for the second sign-in (chief/chiefwait.ts), and workers that
    // wait for a login (store.ts waitsLogin): not failed.
    waits: [] as string[],
    failed: [] as string[],
  };
  for (const rec of await ctx.store.list()) {
    if (rec.status === "done" || rec.closedAt !== undefined) continue;
    // Leads and the Coordinator are chief features: with the flag off (or
    // misconfigured) such a record is never resumed.
    if ((rec.kind === "lead" || rec.kind === "coordinator") && !chiefActive(process.env)) continue;
    try {
      const r = await resumeAgent(rec, ctx);
      out[r].push(rec.id);
    } catch (e) {
      out.failed.push(rec.id);
      console.error(`[reconcile] ${rec.id} failed:`, e instanceof Error ? e.message : e);
    }
  }
  console.log(
    // waits= is last: a check reads the fields before it as they were.
    `[reconcile] resumed=${out.resumed.length} cold=${out.cold.length} alive=${out.alive.length} failed=${out.failed.length} waits=${out.waits.length}`,
  );
  return out;
}
