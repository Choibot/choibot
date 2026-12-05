// server/setup/actions.ts — the actions of the Set-up page for GitHub and the first repo.
//   GET  /api/setup/github/login   the login that runs: its state, the code, the address
//   POST /api/setup/github/login   start a login ({ fresh: true }: a new code)
//   GET  /api/setup/github/name    does git have a name and an e-mail for commits, and what the
//                                  step will set
//   POST /api/setup/github/name    set them from the GitHub login (only where git has none)
//   GET  /api/setup/repos          the repos of the GitHub login (?q= search, ?page=)
//   GET  /api/setup/repos/clone    the copy that runs: its state and how far it is
//   POST /api/setup/repos/clone    copy one repo of the list into the work folder ({ repo })
//   POST /api/setup/repos/local    make a repo with no remote in the work folder ({ name }; no
//                                  name: my-project), with one empty commit on main; refused
//                                  on a git older than 2.38 (agents/gitversion.ts) and for
//                                  the name of the role areas' folder (WORK_FOLDER)
//   GET  /api/setup/first          the first agent and its pull request ticket, as states
//   POST /api/setup/first          start the first agent with its fixed task ({ again: true }: a
//                                  new one, after the first one stopped with no pull request;
//                                  { repo }: the name of one repo of the server's own list).
//                                  A console on the tour gets 409: its first mission is the
//                                  page (mission.ts), never this fixed task.
// Every route is for the paired user only (gateUser): an agent, a lead and the fleet master
// are refused, the reads too (a login code and the names of private repos are in them). A
// console with no device pairing has no user, so no route here answers.
// An answer holds states and plain facts: no token, no line of a tool, and no file path but the
// path of the repo that "Make the repo" made (the user's own work folder).
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { gitTooOldLine, type GitVersionRead } from "../agents/gitversion.js";
import { initLocalRepo } from "../agents/localrepo.js";
import { safeRepoName } from "../agents/repos.js";
import { gateUser, type ChiefGate } from "../chief/gate.js";
import { WORK_FOLDER } from "../chief/leads/workfolder.js";
import { commitNameView, setCommitName, setNeutralCommitName, shareCommitName, type CommitNameDeps } from "./commitname.js";
import type { FirstAgent } from "./firstagent.js";
import type { AppLoginReason, AppLoginState } from "../gh/applogin.js";
import type { LoginReason, LoginState } from "./ghlogin.js";
import type { RepoPick } from "./repopick.js";
import { computerWord } from "../edition.js";

// The login of the step: gh's own (setup/ghlogin.ts), or, with the GitHub app switch on, the
// ChoiBot app's device flow (gh/applogin.ts). Both have the same states.
export type SetupLoginReason = LoginReason | AppLoginReason;
export type SetupLoginState = LoginState | AppLoginState;
export type SetupLogin = { state(): SetupLoginState; start(o: { fresh?: boolean }): Promise<SetupLoginState> };

// The login as the page gets it. `app`: the login is the ChoiBot app's; appUrl is its public
// page on GitHub (null: not set), where the person installs it on the repos that they pick.
export type LoginView = (
  | { state: "idle" | "starting" | "done" }
  | { state: "waiting"; code: string; url: string; leftMs: number }
  | { state: "failed"; reason: SetupLoginReason }
) & { app?: { appUrl: string | null } };

export const NEEDS_PAIRING = { error: "needs-pairing", text: "This action needs a paired device." };

export function registerSetupActions(app: FastifyInstance, d: {
  // The gate of the chief of staff. Absent: device pairing is off, every route answers 403.
  gate?: ChiefGate;
  login: SetupLogin;
  // The GitHub app switch is on: the login is the app's, and each login view says so.
  githubApp?: { appUrl: string | null };
  repos: RepoPick;
  // Absent: this console cannot start the first agent from the page (the routes answer 404).
  first?: FirstAgent;
  // This console has a tour (the tour store): POST /api/setup/first refuses. Absent, false or a
  // throw (logged): no tour.
  tour?: () => boolean | Promise<boolean>;
  commitName?: CommitNameDeps;
  // Strong protection: give the commit name to the agents' account too (agentGitIdentity).
  agentIdentity?: (name: string, email: string) => Promise<boolean>;
  // The work folder: "Make the repo" makes the repo with no remote in it. Absent: that route
  // answers 404.
  workspaceDir?: string;
  // The text of `git --version`. Default: the server's git, read once (agents/gitversion.ts).
  // A git older than 2.38: "Make the repo" refuses (its merge needs `merge-tree --write-tree`).
  gitVersion?: GitVersionRead;
  // An action changed what a check reads: the kept answer of the step list is dropped.
  changed: () => void;
  now?: () => number;
  log?: (s: string) => void;
}): void {
  const log = d.log ?? ((s: string) => console.warn(s));
  const now = d.now ?? Date.now;
  const user = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (!d.gate) { reply.code(403).send(NEEDS_PAIRING); return false; }
    return (await gateUser(d.gate, req, reply)) !== null;
  };

  // The page gets the time that is left, not a clock time: its clock can differ from the server's.
  const via = d.githubApp ? { app: { appUrl: d.githubApp.appUrl } } : {};
  const loginView = (s: SetupLoginState): LoginView =>
    s.state === "waiting" ? { state: "waiting", code: s.code, url: s.url, leftMs: Math.max(0, s.expiresAt - now()), ...via } : { ...s, ...via };

  app.get("/api/setup/github/login", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    return loginView(d.login.state());
  });

  app.post("/api/setup/github/login", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    const fresh = (req.body as { fresh?: unknown } | null)?.fresh === true;
    return loginView(await d.login.start({ fresh }));
  });

  app.get("/api/setup/github/name", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    return commitNameView(d.commitName);
  });

  app.post("/api/setup/github/name", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    const r = await setCommitName(d.commitName);
    if (!r.ok) {
      return reply.code(409).send({ error: r.reason === "no-login" ? "GitHub gave no account. Connect GitHub first." : `${computerWord({ start: true })} did not save the name.` });
    }
    if (r.wrote.length) { log(`[setup] commit ${r.wrote.join(" and ")} set from the GitHub login`); d.changed(); }
    // Strong protection: the agents commit under their own account, with the same name.
    if (d.agentIdentity && !(await shareCommitName(d.agentIdentity, d.commitName))) {
      log("[setup] the commit name did not reach the agents' account");
      // 500, never 502: Cloudflare (the hosted console's edge) puts its own page in place of the body of an origin 502 or 504, and the page then
      // says only "The console did not answer". The same for each sentence below.
      return reply.code(500).send({ error: `${computerWord({ start: true })} did not give the name to your agents. Try again.` });
    }
    return { ok: true, wrote: r.wrote };
  });

  app.get("/api/setup/repos", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    const q = req.query as { q?: string; page?: string; fresh?: string };
    try {
      return await d.repos.page({ q: typeof q.q === "string" ? q.q : "", page: Number(q.page) || 0, fresh: q.fresh === "1" });
    } catch {
      // The cause (a line of gh) stays on the server.
      return reply.code(500).send({ error: "GitHub did not give the list of your repos." });
    }
  });

  app.get("/api/setup/repos/clone", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    return d.repos.cloneState();
  });

  app.post("/api/setup/repos/clone", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    const repo = (req.body as { repo?: unknown } | null)?.repo;
    if (typeof repo !== "string") return reply.code(400).send({ error: "Pick a repo of the list." });
    let r;
    try { r = await d.repos.clone(repo); } catch { return reply.code(500).send({ error: "GitHub did not give the list of your repos." }); }
    if (r.state === "refused") {
      if (r.why === "busy") return reply.code(409).send({ error: "A copy runs now. Wait until it ends." });
      return reply.code(400).send({ error: r.why === "no-push" ? "GitHub gives no push access to this repo." : "Pick a repo of the list." });
    }
    return r;
  });

  let making = false;
  // A set-up with no GitHub: a repo of the server. The neutral pair and the agents' account
  // come first, so a part that does not work makes no folder and "Try again" works.
  app.post("/api/setup/repos/local", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    if (!d.workspaceDir) return reply.code(404).send({ error: "not found" });
    const old = await gitTooOldLine(d.gitVersion);
    if (old !== null) return reply.code(409).send({ error: old });
    const raw = (req.body as { name?: unknown } | null)?.name ?? "";
    const name = typeof raw === "string" ? (raw.trim() === "" ? "my-project" : safeRepoName(raw)) : null;
    if (!name) return reply.code(400).send({ error: "Use only letters, digits, dots, dashes and underscores in the name." });
    // The folder of the role areas' work folders: the repo lists skip it, so a repo there is never found.
    if (name === WORK_FOLDER) return reply.code(409).send({ error: `A folder with this name is for ${computerWord()}'s own use. Use another name.` });
    // One at a time: a second press must not run git in the folder that the first one makes.
    if (making) return reply.code(409).send({ error: `${computerWord({ start: true })} makes a repo now. Wait a moment.` });
    const dest = join(d.workspaceDir, name);
    if (existsSync(dest)) return reply.code(409).send({ error: `A folder with this name is on ${computerWord()}.` });
    making = true;
    try { return await makeLocal(name, dest, reply); } finally { making = false; }
  });
  const makeLocal = async (name: string, dest: string, reply: FastifyReply) => {
    try {
      const r = await setNeutralCommitName(d.commitName);
      if (r.wrote.length) log(`[setup] commit ${r.wrote.join(" and ")} set to the neutral pair`);
    } catch (e) {
      log(`[setup] the neutral pair was not set: ${e instanceof Error ? e.message : String(e)}`);
      return reply.code(500).send({ error: `${computerWord({ start: true })} did not set the name for commits. Try again.` });
    }
    if (d.agentIdentity && !(await shareCommitName(d.agentIdentity, d.commitName).catch(() => false))) {
      log("[setup] the commit name did not reach the agents' account");
      return reply.code(500).send({ error: `${computerWord({ start: true })} did not give the name to your agents. Try again.` });
    }
    const failed = (e: unknown) => {
      // The text of git (or of the file system) stays in the log.
      log(`[setup] the repo ${name} was not made: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`);
      return reply.code(500).send({ error: `${computerWord({ start: true })} did not make the repo. Try again.` });
    };
    // The folder is made here, in one step: a folder that came in meanwhile is refused, and only
    // this folder is removed on a failure.
    try {
      await mkdir(dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return reply.code(409).send({ error: `A folder with this name is on ${computerWord()}.` });
      return failed(e);
    }
    try {
      await initLocalRepo(dest);
    } catch (e) {
      // The folder goes: "Try again" can work.
      await rm(dest, { recursive: true, force: true }).catch(() => {});
      return failed(e);
    }
    // The first agent starts in this repo (the last pick of "Pick a repo").
    await d.first?.picked(name).catch(() => {});
    d.changed();
    log(`[setup] a repo with no remote was made: ${name}`);
    return { ok: true, repo: { name, path: dest } };
  };

  app.get("/api/setup/first", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    if (!d.first) return reply.code(404).send({ error: "not found" });
    return d.first.view();
  });

  const onTour = async (): Promise<boolean> => {
    if (!d.tour) return false;
    try { return (await d.tour()) === true; } catch (e) {
      log(`[setup] the tour store did not answer: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  app.post("/api/setup/first", async (req, reply) => {
    if (!(await user(req, reply))) return reply;
    if (await onTour()) return reply.code(409).send({ error: "tour" });
    if (!d.first) return reply.code(404).send({ error: "not found" });
    const body = req.body as { again?: unknown; repo?: unknown } | null;
    const again = body?.again === true;
    // A name only, matched against the list of the server (firstagent.ts). Never a path.
    if (body?.repo !== undefined && typeof body.repo !== "string") return reply.code(400).send({ error: "Pick a repo of the list." });
    const r = await d.first.start({ again, ...(typeof body?.repo === "string" ? { repo: body.repo } : {}) });
    if (r.ok) return r.view;
    if (r.why === "unknown-repo") return reply.code(400).send({ error: "Pick a repo of the list." });
    if (r.why === "no-repo") return reply.code(409).send({ error: `No repo with push access is on ${computerWord()}. Do the step “Pick a repo” first.` });
    if (r.why === "working") return reply.code(409).send({ error: "The first agent works now. Wait until it stops." });
    if (r.why === "busy") return reply.code(409).send({ error: "The agent starts now. Wait a moment." });
    return reply.code(500).send({ error: "The agent did not start. Press the button again." });
  });
}
