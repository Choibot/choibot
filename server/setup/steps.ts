// server/setup/steps.ts — the set-up steps of a new console, in order. ONE list: the installer
// (`setup`), the health check (`doctor`) and the browser (GET /api/setup/steps) all read it.
//
// The rule: a machine check decides what is done. Nothing else can mark a step done: not a
// guide, not a user, not a stored flag. Each check is a pure function of the facts its probes
// give, so a test runs it with fake probes. The probes that read a real box are in probes.ts.
//
// What a user reads here (title, why, the text of a state) is plain words: no settings key, no
// file path, no secret. The machine is "your server" for the user ("the box" is our word).
// A leaf module (brand.ts and edition.ts only): bin/ and the browser bundle import it
// (src/lib/setup.ts). So the imports below have no ".js": the bundler of the browser does not map
// ".js" to a ".ts" file.
import { CLI_NAME, DISPLAY_NAME, USER_CLI } from "../brand";
import type { MissionState } from "./mission";
import type { TourFacts } from "./next";
import { computerWord, isLocal, thisWord, wordOf } from "../edition";

export const NODE_MIN = 22;

// The two ways the step "Open … from your devices" is done. The page reads which one it is:
// a new device needs the private address, and the tunnel works on one computer only.
export const ACCESS_READY = "The private address is ready";
export const ACCESS_TUNNEL = "Open through the SSH tunnel";
// A hosted console: the web address of the service is the way in. No private address is needed.
export const ACCESS_HOSTED = "Opens at your web address";
// The step "Connect GitHub" with no GitHub login and a repo with no remote on the server.
export const noGithub = (): string => `No GitHub: your code stays on ${computerWord()}. You can connect GitHub later in Settings.`;

// A probe that this reader does not have (the CLI has no probe of the running console).
export class NotChecked extends Error {}
// A check that throws this has no row on this console (the second sign-in, where no second
// account is asked for).
export class NotHere extends Error {}

// How a user starts a command of the CLI: from the folder of the console, or, on an install
// that the install script made, with the command that script wrote (it gives its name, or its
// full path when the shell does not find the name, in the env of each call: install.sh). The
// browser has no such env: there the build of the pages put the command in (brand.ts USER_CLI).
export const cli = (sub: string): string => {
  const own = typeof process === "undefined" ? undefined : process.env?.CHOIBOT_CLI;
  return `${own && /^[A-Za-z0-9/._-]{1,200}$/.test(own) ? own : USER_CLI} ${sub}`;
};

// ------------------------------------------------------------------- the facts

// The box under the console: what `doctor` checks, as plain facts.
export type BoxFacts = {
  linux: boolean;
  // The Node version that runs the console, like "22.11.0".
  node: string;
  // This user can run services (a systemd user manager answers).
  userServices: boolean;
  // Plain names of the tools that are not on the box ("git", "the build tools").
  missingTools: string[];
  // The folder is an install of the console.
  checkout: boolean;
  // The settings the console cannot start without are there.
  settings: boolean;
  // False: the Queue is on, but its settings are not complete.
  queue: boolean;
  // The services of this user stay on after a logout.
  staysOn: boolean;
  // Required technical checks that fail and have no fact of their own here.
  unknownFailures: number;
  service: "running" | "stopped" | "none";
  // The console answers on the box.
  answers: boolean;
};

export type Probes = {
  box(): Promise<BoxFacts>;
  // unknown: the read of the login failed (a helper that did not answer): not "logged out".
  claude(): Promise<{ installed: boolean; loggedIn: boolean; unknown?: boolean }>;
  // hosted: the console runs behind the web address of the hosted service (probes.ts isHosted).
  access(): Promise<{ state: "ready" | "no-address" | "signed-out" | "none"; hosted?: boolean }>;
  // With the GitHub app switch on: app-none (the app is not connected), app-refused (GitHub
  // refused its refresh), app-ended (its key ran out); unsaved: a new key lives in memory only.
  // neutral: git has exactly the neutral pair of a set-up with no GitHub (commitName is false).
  github(): Promise<{
    installed: boolean; login: string | null; commitName: boolean;
    problem?: "signed-out" | "no-answer" | "app-none" | "app-refused" | "app-ended"; unsaved?: boolean; neutral?: boolean;
  }>;
  // onBox: repos on the box with a GitHub address. canPush: the first one GitHub lets this
  // login push to (it has 1 commit or more), else null. local: repos of the work folder with no
  // remote and 1 commit or more (a set-up with no GitHub); firstLocal: the first one by name.
  repos(): Promise<{ onBox: number; canPush: string | null; local: number; firstLocal: string | null }>;
  devices(): Promise<{ pairing: boolean; count: number }>;
  // tickets: the console keeps tickets (the Queue is on), so a pull request can be on record.
  agents(): Promise<{ started: number; running: number; pullRequests: number; tickets: boolean }>;
  // The helpers of the tour's lead (the tour's step "Ask your lead for a page"), and the pull
  // requests on record of those helpers, by the one rule of the mission (missionFacts.ts).
  // waiting: helpers that wait for a Claude login (no session yet: agents/store.ts waitsLogin).
  // tickets: the pin and pull request tickets of the mission (never one of the lead itself) that
  // are not withdrawn (a merged pull request and an answered ticket stay); pins: the pin tickets
  // among them.
  leadAgents(): Promise<{ started: number; running: number; waiting: number; pullRequests: number; tickets: number; pins: number }>;
  merged(): Promise<{ count: number }>;
  // The tickets of the mission (the tickets of leadAgents) that the user answered: a pull request
  // ticket with an answer (or that closed as merged), a pin ticket answered Pin or No.
  answered(): Promise<{ count: number }>;
  // The state of the mission view (mission.ts MissionStore.view), with its quiet window. Only a
  // console with a mission store has it: the S8 line follows the card.
  missionState?(): Promise<MissionState>;
  // account: a Telegram account is connected. tested: a test message went out to it. name: how
  // Telegram names the account. tickets: the ticket cards have a chat (the fleet master chat, or
  // the user's chat with the bot). master: that chat is the fleet master chat.
  telegram(): Promise<{ bot: "none" | "failed" | "ok"; account: boolean; tested: boolean; name: string | null; tickets: boolean; master: boolean }>;
  leads(): Promise<{ on: boolean; live: number }>;
  // The second sign-in (server/chief/chiefaccount.ts): asked for here, ready (its settings and
  // its helper work), signed in, and the persistent agents that wait for it (their ids).
  // unknown: the read of that sign-in failed: not "signed out".
  // The facts the tour's next line reads (next.ts). A part that cannot be read is null or false.
  tourFacts(): Promise<TourFacts>;
  persistentLogin(): Promise<{ wanted: boolean; ready: boolean; loggedIn: boolean; waits: string[]; unknown?: boolean }>;
  // The one Claude sign-in (agents/onesignin.ts). Only the console has it: a check that is called
  // alone with the CLI's probes (bin/lib/login.ts) has no such member.
  oneSignIn?(): Promise<OneSignInFacts>;
};

// The one sign-in, while active: the token of each account is set (true), known not set (false)
// or not read (null); chiefLoggedIn: Claude Code's status as the chief's account (null: not read).
export type OneSignInFacts =
  | { active: false }
  | { active: true; agent: boolean | null; chief: boolean | null; chiefLoggedIn: boolean | null };
type ActiveSignIn = Extract<OneSignInFacts, { active: true }>;

// ------------------------------------------------------------------- the steps

export type StepId =
  | "install" | "claude" | "access" | "pair" | "github" | "repo" | "agent" | "merge"
  | "phone" | "telegram" | "lead" | "persistent";

// The result of one check. `error`: the last error the check saw, in plain words. `local`: the
// step is done with a repo on the server that has no GitHub (its name).
export type Outcome = { done: true; note: string; local?: string } | { done: false; reason: string; error?: string };

// What completes a step: an action (a button, or a command of the CLI) or a form. `built`:
// the part exists in the product today. A part that is not built is a name only: tests see it,
// a user never does (runSteps leaves it out).
export type Completes = { kind: "action" | "form"; name: string; built: boolean };

export type Step = {
  id: StepId;
  title: string;
  // One line: why the user does this.
  why: string;
  // After the first success: the set-up is done without it.
  optional?: true;
  // A console may have no row of it (its check throws NotHere): the page shows it only when
  // the answer of the server holds it.
  sometimes?: true;
  // Steps that must be done first. Always earlier in the list.
  needs?: StepId[];
  // Where the facts are: on the box (the CLI can check with the console stopped) or in the
  // running console.
  on: "box" | "console";
  completes: Completes;
  check(p: Probes): Promise<Outcome>;
  // The tour's last steps: once the tour has ended (runSteps `ended`), the step stays done with
  // this text when its facts are gone (they expire). Its check's own done text comes first.
  kept?: string;
};

const ok = (note: string): Outcome => ({ done: true, note });
const no = (reason: string, error?: string): Outcome => ({ done: false, reason, ...(error ? { error } : {}) });

const list = (words: string[]): string =>
  words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export const STEPS: Step[] = [
  {
    id: "install",
    title: `Install ${DISPLAY_NAME}`,
    get why(): string { return `${computerWord({ start: true })} needs Node, some tools and the console service.`; },
    on: "box",
    completes: { kind: "action", name: "setup", built: true },
    async check(p) {
      const b = await p.box();
      const major = Number(b.node.split(".")[0]);
      if (!b.linux) return no(`${thisWord({ start: true })} does not run Linux. ${DISPLAY_NAME} needs Linux.`);
      if (!(major >= NODE_MIN)) return no(`${thisWord({ start: true })} has ${major > 0 ? `Node ${major}` : "an unknown Node version"}. ${DISPLAY_NAME} needs Node ${NODE_MIN} or newer.`);
      // A local edition: the person never logs in to the guest with SSH.
      if (!b.userServices) return no(`This user cannot run services on ${computerWord()}.${isLocal() ? "" : ` Log in to ${computerWord()} as this user with SSH, not with su.`}`);
      if (b.missingTools.length) return no(`${list(b.missingTools)} ${b.missingTools.length === 1 ? "is" : "are"} not on ${computerWord()}.`);
      if (!b.checkout) return no(`This folder is not an install of ${DISPLAY_NAME}.`);
      if (!b.settings) return no("The settings of the console are not complete.");
      if (!b.queue) return no("The Queue is on, but its settings are not complete.");
      if (!b.staysOn) return no(`${DISPLAY_NAME} stops when you log out of ${computerWord()}.`);
      if (b.unknownFailures > 0) return no("A technical check failed.");
      if (b.service === "none") return no(`The service of ${DISPLAY_NAME} is not installed.`);
      if (b.service === "stopped") return no(`The service of ${DISPLAY_NAME} does not run.`);
      if (!b.answers) return no(`${DISPLAY_NAME} does not answer on ${thisWord()}.`);
      return ok(`Node ${major}, the tools and the service are ready`);
    },
  },
  {
    id: "claude",
    title: "Sign in to Claude",
    why: "Your agents work with your Claude plan.",
    on: "box",
    completes: { kind: "form", name: "claude-login", built: true },
    async check(p) {
      const one = await activeSignIn(p);
      if (one) return oneSignInOutcome(one);
      const c = await p.claude();
      if (!c.installed) return no(`The Claude program is not on ${computerWord()}.`);
      // A read that failed is not a login that is gone: no new sign-in is asked for.
      if (c.unknown) return no(CLAUDE_UNCHECKED);
      if (!c.loggedIn) return no(claudeNotIn());
      return ok("Signed in");
    },
  },
  {
    id: "access",
    title: `Open ${DISPLAY_NAME} from your devices`,
    why: "Only your devices open the console, on a private address.",
    on: "box",
    completes: { kind: "action", name: "private-address", built: false },
    // Done: the private address is ready, OR a device is paired. A paired device proves that
    // the user did open the console from a device: with the SSH tunnel line of the install,
    // which needs no account (pick A, 2026-11-20). The private address is then the first
    // thing that "Add your phone" asks for (ACCESS_READY tells the two apart).
    async check(p) {
      const a = await p.access();
      if (a.hosted === true) return ok(ACCESS_HOSTED);
      if (a.state === "ready") return ok(ACCESS_READY);
      // A reader with no device list (the CLI with the console stopped) has only the facts above.
      let paired = false;
      try {
        const d = await p.devices();
        paired = d.pairing && d.count >= 1;
      } catch (e) {
        if (!(e instanceof NotChecked)) throw e;
      }
      if (paired) return ok(ACCESS_TUNNEL);
      if (a.state === "none") return no(`Tailscale is not on ${computerWord()}. It gives the console a private address.`);
      if (a.state === "signed-out") return no(`Tailscale is on ${computerWord()}, but it is not signed in.`);
      return no("The console has no private address yet.");
    },
  },
  {
    id: "pair",
    title: "Pair this device",
    why: "Only paired devices can use the console.",
    on: "console",
    completes: { kind: "form", name: "pair-device", built: true },
    async check(p) {
      const d = await p.devices();
      if (!d.pairing) return no("Device pairing is off on this console.");
      if (d.count < 1) return no("No device is paired yet.");
      return ok(`${count(d.count, "device")} paired`);
    },
  },
  {
    id: "github",
    title: "Connect GitHub",
    why: "Your agents open pull requests with your GitHub account.",
    on: "box",
    completes: { kind: "action", name: "github-login", built: true },
    async check(p) {
      const g = await p.github();
      // No GitHub login, and a repo with no remote on the server: the set-up goes on with no
      // GitHub. A key of the app that broke shows its own line below. A read of the repos that
      // fails: the check as below.
      const broke = g.problem === "app-refused" || g.problem === "app-ended";
      const r = !g.login && !broke ? await p.repos().catch(() => null) : null;
      if (r && r.local >= 1) return { ...ok(noGithub()), ...(r.firstLocal ? { local: r.firstLocal } : {}) };
      if (!g.installed) return no(`The GitHub tool is not on ${computerWord()}.`);
      // Not connected yet: the normal start, not a failure. The row's own part says what to do.
      if (g.problem === "app-none") return no("GitHub is not connected.");
      if (g.problem === "app-refused") return no(`GitHub no longer takes the key of ${computerWord()}.`, "Connect GitHub again.");
      if (g.problem === "app-ended") return no(`The GitHub key of ${computerWord()} ran out.`, "Connect GitHub again.");
      // Signed out is the normal start: no warning before the first try (the card shows the
      // warning of a try that failed).
      if (!g.login) return g.problem === "signed-out" ? no("GitHub is not connected.") : no("GitHub is not connected.", "GitHub did not answer.");
      // The page keys its name form on the words "for commits" (needsCommitName).
      if (g.neutral) return no(`GitHub is connected as ${g.login}. Your commits get the name ChoiBot. Use your GitHub name and e-mail for commits.`);
      if (!g.commitName) return no(`GitHub is connected as ${g.login}. ${computerWord({ start: true })} has no name and e-mail for commits yet.`);
      return ok(g.unsaved ? `Connected as ${g.login}. ${computerWord({ start: true })} could not save the new key: after a restart, connect GitHub again.` : `Connected as ${g.login}`);
    },
  },
  {
    id: "repo",
    title: "Pick a repo",
    why: "The first agent works in this repo.",
    needs: ["github"],
    on: "box",
    completes: { kind: "form", name: "repo-picker", built: true },
    async check(p) {
      const r = await p.repos();
      // No GitHub repo with push access: a repo with no remote does (its work stays on the server).
      if (r.local >= 1 && r.firstLocal && (r.onBox < 1 || !r.canPush)) return { ...ok(r.firstLocal), local: r.firstLocal };
      if (r.onBox < 1) return no(`No repo is on ${computerWord()} yet.`);
      if (!r.canPush) return no(`GitHub gives no push access to the repos on ${computerWord()}. Agents cannot open pull requests there.`);
      return ok(r.onBox === 1 ? r.canPush : `${r.canPush} and ${r.onBox - 1} more`);
    },
  },
  {
    id: "agent",
    title: "Start the first agent",
    why: "An agent does one small task and opens a PR.",
    needs: ["claude", "repo"],
    on: "console",
    completes: { kind: "action", name: "first-agent", built: true },
    // Done: a pull request of an agent is on record (a ticket). An agent that only started is
    // not enough: it can stop with no pull request, and then the user must see it here. A
    // console with no Queue has no tickets: there, an agent that started is all there is.
    async check(p) {
      const a = await p.agents();
      const note = a.running > 0 ? `${count(a.running, "agent")} at work` : "Started";
      if (a.pullRequests >= 1) return ok(note);
      if (a.started < 1) return no("No agent has started yet.");
      if (!a.tickets) return ok(note);
      if (a.running > 0) return no("An agent works. Its pull request is not open yet.");
      return no("An agent started, but no pull request is on record yet.");
    },
  },
  {
    id: "merge",
    title: "Merge the first PR",
    why: "Read what your agent did, then merge it here.",
    needs: ["agent"],
    on: "console",
    completes: { kind: "action", name: "merge", built: true },
    async check(p) {
      const m = await p.merged();
      if (m.count < 1) return no("No pull request of an agent is merged yet.");
      return ok("Merged");
    },
  },
  {
    id: "phone",
    title: "Add your phone",
    why: "Scan a code with the phone. 1 minute.",
    optional: true,
    needs: ["pair"],
    on: "console",
    completes: { kind: "form", name: "add-device", built: true },
    async check(p) {
      const d = await p.devices();
      if (!d.pairing) return no("Device pairing is off on this console.");
      if (d.count < 2) return no("Only 1 device is paired.");
      return ok(`${count(d.count, "device")} paired`);
    },
  },
  {
    id: "telegram",
    title: "Telegram",
    why: "Answer tickets on your phone with one tap. 3 minutes.",
    optional: true,
    on: "console",
    completes: { kind: "form", name: "telegram", built: true },
    async check(p) {
      const t = await p.telegram();
      if (t.bot === "none") return no("No Telegram bot is set up.");
      if (t.bot === "failed") return no("The Telegram bot does not work.", "Telegram did not accept the bot, or it did not answer.");
      // Done only when tickets really reach Telegram. A console with its fleet master chat set
      // (by hand, or with a code) is done, as before.
      if (t.tickets && t.master) return ok("Tickets come to Telegram");
      if (!t.account) return no("The bot works. It waits for your message.");
      if (!t.tickets) return no("Your Telegram account is connected, but the Queue of this console does not run, so no ticket comes to Telegram.");
      if (!t.tested) return no("Your Telegram account is connected, but no test message went out yet.");
      return ok(t.name ? `Tickets come to ${t.name} in Telegram` : "Tickets come to Telegram");
    },
  },
  {
    id: "lead",
    title: "A lead for your repo",
    why: "A lead plans the work and runs your agents.",
    optional: true,
    needs: ["repo"],
    on: "console",
    completes: { kind: "action", name: "new-lead", built: true },
    async check(p) {
      const l = await p.leads();
      if (!l.on) return no("Leads are off on this console.");
      if (l.live < 1) return no("No lead runs yet.");
      return ok(`${count(l.live, "lead")} at work`);
    },
  },
  {
    // Only where the second account is asked for (strong protection): elsewhere no row.
    id: "persistent",
    sometimes: true,
    title: "Sign in for your assistant",
    why: "Your assistant and leads get their own sign-in. Same plan.",
    optional: true,
    on: "console",
    completes: { kind: "form", name: "persistent-login", built: true },
    async check(p) {
      // One sign-in covers the lead too: there is no second sign-in to ask for.
      if (await activeSignIn(p)) throw new NotHere();
      const s = await p.persistentLogin().catch((e: unknown) => { throw e instanceof NotChecked ? new NotHere() : e; });
      if (!s.wanted) throw new NotHere();
      // Asked for, but the server cannot make it yet: no sign-in is offered (the page shows
      // this text and no login card), and the fix is a command of the server.
      if (!s.ready) return no(persistentNotReady());
      if (s.unknown) return no(SIGNIN_UNCHECKED);
      if (s.loggedIn) return ok("Signed in");
      if (s.waits.length > 0) return no(`${list(s.waits.map(waiterName))} ${s.waits.length === 1 ? "waits" : "wait"} for this sign-in.`);
      return no("Not signed in yet. Sign in when you want them.");
    },
  },
];

// A read of a Claude login that failed (the helper did not answer, or not in time): the text of
// the row. The page offers Check again with it, and no sign-in (src/components/setup/SetupList.tsx).
export const CLAUDE_UNCHECKED = "Could not check your Claude sign-in.";
export const SIGNIN_UNCHECKED = "Could not check this sign-in.";
const claudeNotIn = (): string => `Claude is not signed in on ${computerWord()}.`;
// The note of step "claude" while the one sign-in is active.
export const ONE_SIGN_IN_NOTE = "Signed in · your lead and your helpers";

// The facts of the one sign-in while it is active, else null (not active, or a reader with no
// such probe: the CLI).
async function activeSignIn(p: Probes): Promise<ActiveSignIn | null> {
  if (typeof p.oneSignIn !== "function") return null;
  try {
    const s = await p.oneSignIn();
    return s.active ? s : null;
  } catch (e) {
    if (e instanceof NotChecked) return null;
    throw e;
  }
}

// Step "claude" while active. A token known not set comes first, then a read with no answer.
// Both tokens set: the chief's own status decides.
function oneSignInOutcome(s: ActiveSignIn): Outcome {
  if (s.agent === false || s.chief === false) return no(claudeNotIn());
  if (s.agent === null || s.chief === null || s.chiefLoggedIn === null) return no(CLAUDE_UNCHECKED);
  return s.chiefLoggedIn ? ok(ONE_SIGN_IN_NOTE) : no(claudeNotIn());
}

// The second sign-in is asked for, but the server is not ready for it: the row's text. The page
// offers no sign-in with it (src/components/setup/SetupList.tsx).
// `word`: the page passes its own computerWord (the page has no process.env of the console).
export const persistentNotReady = (word: (o?: { start?: boolean }) => string = computerWord): string => `${word({ start: true })} is not ready for this sign-in yet. Run strong-setup again on ${word()}, as root, then press Check again.`;
// The same text with the word of each edition: the page compares the server's text with these
// (its own edition can be unknown yet).
export const PERSISTENT_NOT_READY_TEXTS: readonly string[] = (["server", "local-mac", "local-windows"] as const)
  .map((e) => persistentNotReady((o) => wordOf(e, o)));
// The command that the page shows under it: the RUNBOOK's ("Strong protection", the first run).
// (The row's text has no path: plain() turns a path into "a file".)
export const PERSISTENT_FIX_COMMAND = `sudo /opt/${CLI_NAME}/bin/${CLI_NAME} strong-setup --user ${CLI_NAME}`;

// How the page names a persistent agent that waits (plain words: no id).
function waiterName(id: string, i: number): string {
  const name = id === "fleet-master" ? "the fleet master" : id === "coordinator" ? "the helper for tickets" : id.startsWith("lead-") ? `the lead for ${id.slice(5)}` : "an agent";
  return i === 0 ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

export const stepOf = (id: StepId): Step => STEPS.find((s) => s.id === id)!;

// ------------------------------------------------------------- the tour order

// The first run of a console with a tour (design C1): the user makes a LEAD, and the lead starts
// the first helper. Only a console with a tour record has this order (server/setup/api.ts `tour`);
// every other console keeps STEPS as it is. The steps that do not change are the same objects.
//
// While two sign-ins exist, the lead's own sign-in (the second account) is part of the lead card:
// the lead waits for it (chief/chiefwait.ts), so the step is done only when the lead can work.
// The list has no row "persistent". With the one sign-in active, step "claude" covers the lead
// too: the lead card reads only the leads.
export const LEAD_NONE = "No lead yet.";
export const LEAD_NEEDS_CLAUDE = "Your lead needs one more approval. Same plan.";
export const HELPER_NONE = "Your lead has not started a helper yet.";
export const HELPER_WAITS = "Your lead's helper waits for a Claude sign-in.";
export const HELPER_STOPPED = "Your lead's helper stopped with no ticket.";
// A helper of the lead runs and no ticket is there yet: the step stays open.
export const HELPER_WORKS = "Your lead's helper is at work.";
// Done: a pin ticket of a helper (the page) is on record.
export const HELPER_PAGE = "Your page is ready.";
// Done with a pull request ticket of a helper of the lead (a ticket of the lead itself never
// counts: missionFacts.ts).
export const HELPER_PR = "The helper sent its change.";
// The mission view says stopped: the lead ended its turn with no helper at work and no page.
export const MISSION_STOPPED = "Your lead stopped with no page.";

// The S8 line of a console with a mission record: the line of the card's state (mission.ts
// MissionView), so the line never says "stopped" while the card shows a helper at work. null: the
// checks' own text (no record: ask; a ticket: page).
export function missionLine(state: MissionState | null): string | null {
  switch (state) {
    case "helper": return HELPER_WORKS;
    case "sent": return HELPER_NONE;
    case "waits": return HELPER_WAITS;
    case "stopped": return MISSION_STOPPED;
    default: return null;
  }
}

const TOUR_LEAD: Step = {
  id: "lead",
  title: "Make your lead",
  why: "Your lead plans the work and starts helpers for it.",
  needs: ["repo", "claude"],
  on: "console",
  completes: { kind: "form", name: "make-lead", built: false },
  async check(p) {
    const l = await p.leads();
    if (!l.on) return no("Leads are off on this console.");
    if (l.live < 1) return no(LEAD_NONE);
    if (await activeSignIn(p)) return ok(`${count(l.live, "lead")} at work`);
    // The second sign-in: a console with no such reader (the CLI), or where it is not asked for.
    const s = await p.persistentLogin().catch((e: unknown) => { if (e instanceof NotChecked) return null; throw e; });
    if (s?.wanted) {
      if (!s.ready) return no(persistentNotReady());
      if (s.unknown) return no(SIGNIN_UNCHECKED);
      if (!s.loggedIn) return no(LEAD_NEEDS_CLAUDE);
    }
    return ok(`${count(l.live, "lead")} at work`);
  },
};

const TOUR_AGENT: Step = {
  id: "agent",
  title: "Ask your lead for a page",
  why: "A helper of your lead makes the page.",
  needs: ["lead"],
  on: "console",
  completes: { kind: "action", name: "lead-helper", built: false },
  kept: HELPER_PR,
  // Done: a ticket of a helper of the tour's lead is on record: the pin ticket of the page, or a
  // pull request ticket (the mission of a console from before the page). A helper that only runs
  // does not end it, so the next step always has a ticket. Open, with a mission record: the line
  // of the mission view (missionLine); else the facts of the helpers.
  async check(p) {
    const a = await p.leadAgents();
    if (a.tickets >= 1) return ok(a.pins >= 1 ? HELPER_PAGE : HELPER_PR);
    const line = missionLine(p.missionState ? await p.missionState().catch(() => null) : null);
    if (line !== null) return no(line);
    if (a.running > 0) return no(HELPER_WORKS);
    if (a.waiting > 0) return no(HELPER_WAITS);
    if (a.started < 1) return no(HELPER_NONE);
    return no(HELPER_STOPPED);
  },
};

// The tour's own copies of two shared steps: the old list keeps its titles and texts.
const TOUR_CLAUDE: Step = { ...stepOf("claude"), why: "Your lead and your helpers work with your Claude plan." };

export const MERGE_WAITS = "Your first ticket waits for your answer.";
// The card title when the ticket of the step is a pull request ticket (today's merge card).
export const MERGE_TITLE_PR = "Answer your first ticket";
// Done: the person answered the ticket: Pin or No on the pin ticket, or the pull request rules.
// The end of this step opens every room and ends the tour (tour.ts).
const MERGE_DONE = "Answered";
const TOUR_MERGE: Step = {
  id: "merge",
  title: "Pin your first page",
  why: "Pin the page to keep it in your sidebar.",
  needs: ["agent"],
  on: "console",
  completes: { kind: "action", name: "merge", built: true },
  kept: MERGE_DONE,
  async check(p) {
    const a = await p.answered();
    if (a.count < 1) return no(MERGE_WAITS);
    return ok(MERGE_DONE);
  },
};

const same = (ids: StepId[]): Step[] => ids.map(stepOf);
export const TOUR_STEPS: Step[] = [
  ...same(["install"]),
  TOUR_CLAUDE,
  ...same(["access", "pair", "github", "repo"]),
  TOUR_LEAD,
  TOUR_AGENT,
  TOUR_MERGE,
  ...same(["phone", "telegram"]),
];

// The list of a console: the tour order, or the list of every other console.
// A local edition (the console on a person's own computer) has no private address and no phone
// step: "access" and "phone" go out of the list, read at each call. The filtered tour list is
// still a tour list (the runner checks the order by it).
const LOCAL_SKIPS: StepId[] = ["access", "phone"];
const TOUR_LISTS = new WeakSet<Step[]>([TOUR_STEPS]);
// `local`: on the server, read from the env; the page gives the edition that it read.
export function stepsFor(tour: boolean, local: boolean = isLocal()): Step[] {
  const base = tour ? TOUR_STEPS : STEPS;
  if (!local) return base;
  const list = base.filter((s) => !LOCAL_SKIPS.includes(s.id));
  if (tour) TOUR_LISTS.add(list);
  return list;
}

// ------------------------------------------------------------------ the runner

export type StepState = "done" | "todo" | "blocked";

// What a reader gets for one step. Plain words only.
export type StepStatus = {
  id: StepId;
  title: string;
  why: string;
  optional: boolean;
  state: StepState;
  // done: a short note ("Connected as ada-dev"). Else: why the step is open.
  text: string;
  // blocked: the step to do first.
  blockedBy?: StepId;
  error?: string;
  // The action or the form that completes the step. Absent while it is not built.
  completes?: { kind: Completes["kind"]; name: string };
  // done: the step is done with a repo on the server that has no GitHub (its name).
  local?: string;
};

export const NOT_CHECKED = "This step is not checked here.";
export const CHECK_FAILED = "The check did not run.";

// The last guard on what a user reads: a file path or a settings key that came in with a
// fact (a repo name, an answer of a tool) does not go out.
export function plain(text: string): string {
  return text
    .replace(/(^|[\s"'(=:])~?\/[\w.@-]+(\/[\w.@-]*)*/g, "$1a file")
    .replace(/\b[A-Z][A-Z0-9]*(_[A-Z0-9]+)+\b/g, "a setting");
}

// Runs every check, in the order of the list. A probe runs one time for all the steps that
// read it. A check that throws leaves its step open: a step is done only when its check says so.
// ended: the tour has ended (tour.ts TourStore.ended). The one exception to the rule above: a step
// with a `kept` text (the tour's S8 and S9) is done then, whatever its facts say now.
export async function runSteps(
  probes: Partial<Probes>,
  opts: { steps?: Step[]; onError?: (id: StepId, e: unknown) => void; ended?: boolean } = {},
): Promise<StepStatus[]> {
  const memo = new Map<string, Promise<unknown>>();
  const once = new Proxy({} as Probes, {
    get: (_t, name: string) => () => {
      const probe = (probes as Record<string, (() => Promise<unknown>) | undefined>)[name];
      if (!probe) return Promise.reject(new NotChecked(name));
      if (!memo.has(name)) memo.set(name, Promise.resolve().then(probe));
      return memo.get(name)!;
    },
  });

  const out: StepStatus[] = [];
  const doneIds = new Set<StepId>();
  const steps = opts.steps ?? STEPS;
  // The title of a step to do first: from the list that runs (the tour has its own titles).
  const titleOf = (id: StepId): string => (steps.find((s) => s.id === id) ?? stepOf(id)).title;
  const inOrder = TOUR_LISTS.has(steps);
  for (const step of steps) {
    let outcome: Outcome;
    try {
      outcome = await step.check(once);
    } catch (e) {
      if (e instanceof NotHere) continue;
      if (!(e instanceof NotChecked)) opts.onError?.(step.id, e);
      outcome = { done: false, reason: e instanceof NotChecked ? NOT_CHECKED : CHECK_FAILED };
    }
    // The tour has ended: the step keeps its end (its own done text while its facts are there).
    const keep = opts.ended === true && step.kept !== undefined;
    if (keep && outcome.done !== true) outcome = ok(step.kept!);
    const base = {
      id: step.id, title: step.title, why: step.why, optional: step.optional === true,
      ...(step.completes.built ? { completes: { kind: step.completes.kind, name: step.completes.name } } : {}),
    };
    const first = (step.needs ?? []).find((n) => !doneIds.has(n));
    // The tour's list (TOUR_STEPS) goes in order: a step with an open need is never done, also
    // when its own check passes. The list of every other console is as it was.
    if (first && !keep && (inOrder || outcome.done !== true)) {
      out.push({ ...base, state: "blocked", text: `First: ${titleOf(first)}.`, blockedBy: first });
      continue;
    }
    if (outcome.done === true) {
      doneIds.add(step.id);
      out.push({ ...base, state: "done", text: plain(outcome.note), ...(outcome.local ? { local: plain(outcome.local) } : {}) });
      continue;
    }
    out.push({ ...base, state: "todo", text: plain(outcome.reason), ...(outcome.error ? { error: plain(outcome.error) } : {}) });
  }
  return out;
}
