// src/lib/setup.ts — the Set-up page's side of the step list (GET /api/setup/steps). The list
// itself (titles, the one line of why, the order) is server/setup/steps.ts, which the browser
// imports too: the rows are on screen at once, and the answer of the server fills in each state.
// Only a machine check on the server marks a step done; nothing here can.
import { stepsFor, type StepId, type StepStatus } from "../../server/setup/steps";
import { currentEdition } from "./edition";
import type { NextLine } from "../../server/setup/next";
import type { MissionView } from "../../server/setup/mission"; // type-only: mission.ts has node imports
import { USER_CLI } from "../../server/brand";
import { chiefFetch } from "./chief";
import { computerWord } from "./edition";

// protection: "strong" when the agents run under their own account on the server.
// githubApp: the ChoiBot GitHub app switch is on: "Connect GitHub" and "Pick a repo" are one row.
// tour: the console has a tour (a new console): the list of the tour, the lead before the first
// helper. Every other console keeps the old list.
// `commitName`: git on the server has a name and an e-mail for commits (server/setup/api.ts).
// `gitTooOld`: the server's git is older than 2.38: the server's line for the card "Make the repo".
// `mission`: the tour's first mission (server/setup/mission.ts). `making`: the console makes the
// lead now, or its last make failed (chief/leads/lead.ts leadMaking). Both only with a tour.
export type LeadMaking = { busy: boolean; failed: boolean };
export type SetupAnswer = {
  steps: StepStatus[]; checkedAt: number; home: boolean; protection?: "strong" | "basic"; githubApp?: boolean; tour?: boolean; next?: NextLine | null;
  commitName?: boolean;
  gitTooOld?: string;
  mission?: MissionView;
  making?: LeadMaking;
};

// done: its check passes. turn: open, and nothing is in its way. waits: a step before it is
// open. optional: open, and the set-up is done without it. checking: no answer yet.
export type RowState = "done" | "turn" | "waits" | "optional" | "checking";

export type SetupRow = {
  id: StepId; title: string; why: string; optional: boolean; state: RowState;
  // done: a short note. turn, optional: why the step is open. waits: the step to do first.
  text: string;
  error?: string;
  // The one row "Connect GitHub" of the ChoiBot app (githubApp): `app`, and the part that it draws
  // now: the GitHub approval, then the choice of the repo ("Pick a repo"'s own check).
  app?: true;
  part?: "github" | "repo";
  // The row is a step of the tour order (answer.tour): its card can differ ("agent" and "merge":
  // the first mission, MissionStep and PinStep; "lead": the making state).
  tour?: true;
  // The tour's rows "agent" and "merge": the first mission (answer.mission, the same object).
  mission?: MissionView;
  // The tour's row "lead": the console makes the lead now, or its last make failed (answer.making).
  making?: LeadMaking;
  // The GitHub row only: git on the server has a name for commits (answer.commitName). The card's
  // second way (a repo on the server with no GitHub, LocalRepo) says the name commits then get.
  commitName?: boolean;
  // The GitHub row only: the server's git is too old for a repo with no GitHub (answer.gitTooOld,
  // the server's line). The second way then shows that line in place of its button.
  gitTooOld?: string;
  // A done row of "Connect GitHub" or "Pick a repo" with a repo on the server that has no GitHub:
  // its name. The card then says where the code is, in its one line (`why`).
  local?: string;
};

// The one line of a done step with a repo on the server that has no GitHub.
export const noGithubLine = (repo: string): string => `No GitHub. Your code is in ${repo} on ${computerWord()}.`;
export const localRepoLine = (repo: string): string => `Your repo: ${repo}, on ${computerWord()}.`;

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

// Every step of the list, in its order, with the state the server gave. A step the answer does
// not hold (an older server, no answer yet) is "checking": never done. A step that a console
// may leave out (`sometimes`: the second sign-in) is shown only when the answer holds it.
export function setupRows(answer: SetupAnswer | null): SetupRow[] {
  const got = new Map((answer?.steps ?? []).filter((s) => s && str(s.id)).map((s) => [s.id, s]));
  const rows = stepsFor(answer?.tour === true, currentEdition() !== "server").filter((step) => !step.sometimes || got.has(step.id)).map((step): SetupRow => {
    const optional = step.optional === true;
    const s = got.get(step.id);
    const tour = answer?.tour === true;
    const base = {
      id: step.id, title: step.title, why: step.why, optional, ...(tour ? { tour: true as const } : {}),
      ...(tour && answer?.mission && (step.id === "agent" || step.id === "merge") ? { mission: answer.mission } : {}),
      ...(tour && answer?.making && step.id === "lead" ? { making: answer.making } : {}),
    };
    if (!s || !str(s.text)) return { ...base, state: "checking", text: "" };
    const state: RowState = s.state === "done" ? "done" : s.state === "blocked" ? "waits" : optional ? "optional" : "turn";
    const named = step.id === "github" && typeof answer?.commitName === "boolean" ? { commitName: answer.commitName } : {};
    const old = step.id === "github" && str(answer?.gitTooOld) ? { gitTooOld: answer.gitTooOld } : {};
    const local = state === "done" && str(s.local) && (step.id === "github" || step.id === "repo")
      ? { local: s.local, why: step.id === "github" ? noGithubLine(s.local) : localRepoLine(s.local) }
      : {};
    return { ...base, state, text: s.text, ...(str(s.error) ? { error: s.error } : {}), ...named, ...old, ...local };
  });
  return answer?.githubApp === true ? oneGithubStep(rows) : rows;
}

// The ChoiBot GitHub app: GitHub's two screens (the approval, then the choice of repos) are one
// step on the page. The two checks of the server stay two; here "Pick a repo" goes into the row
// "Connect GitHub": that row draws the approval until it is done, then the choice of the repo.
// A row that waits for "Pick a repo" waits for "Connect GitHub".
export function oneGithubStep(rows: SetupRow[]): SetupRow[] {
  const gh = rows.find((r) => r.id === "github");
  const repo = rows.find((r) => r.id === "repo");
  if (!gh || !repo) return rows;
  let one: SetupRow;
  if (gh.state === "done" && repo.state === "done") one = { ...gh, text: `${gh.text} · ${repo.text}`, app: true };
  else if (gh.state === "done") {
    const { error: _gone, ...ghBase } = gh;
    one = { ...ghBase, state: repo.state === "checking" ? "checking" : "turn", text: repo.text, ...(repo.error ? { error: repo.error } : {}), app: true, part: "repo" };
  } else one = { ...gh, app: true, part: "github" };
  const waitRepo = `First: ${repo.title}.`;
  return rows.filter((r) => r.id !== "repo").map((r) => {
    if (r.id === "github") return one;
    return r.state === "waits" && r.text === waitRepo ? { ...r, text: `First: ${gh.title}.` } : r;
  });
}

// The required steps: how many are done.
export function progress(rows: SetupRow[]): { done: number; total: number } {
  const main = rows.filter((r) => !r.optional);
  return { done: main.filter((r) => r.state === "done").length, total: main.length };
}

// The step to do now: the first required step that is the user's turn.
export function firstTurn(rows: SetupRow[]): SetupRow | null {
  return rows.find((r) => r.state === "turn") ?? null;
}

// The words at the right of a row.
export function stateWord(row: SetupRow): string {
  if (row.state === "done") return "Done";
  if (row.state === "turn") return "Your turn";
  if (row.state === "waits") return "Waits";
  if (row.state === "optional") return "Optional";
  return "Checking…";
}

// One line for the head of the page: "Step 5 of 8 · Connect GitHub". A tour row: "Step 8 of 9"
// only (its card has the title, and the title of a card can change with its state).
export function headline(rows: SetupRow[]): string {
  const { done, total } = progress(rows);
  if (rows.every((r) => r.state === "checking")) return "Checking the steps…";
  if (done === total) return "Set-up is done";
  const next = firstTurn(rows);
  if (!next) return `${done} of ${total} steps done`;
  const n = `Step ${rows.filter((r) => !r.optional).indexOf(next) + 1} of ${total}`;
  return next.tour ? n : `${n} · ${next.title}`;
}

// The status line of the Set-up row of Settings: a green dot only when every required step is
// done; open steps are a quiet hollow dot, never a warning.
export function setupStatus(done: number, total: number, known: boolean, failed: boolean): { tone: "ok" | "off" | "err" | "load"; text: string } {
  if (!known) return failed ? { tone: "err", text: "The console did not answer" } : { tone: "load", text: "Checking…" };
  return done === total ? { tone: "ok", text: "Set-up is done" } : { tone: "off", text: `${done} of ${total} steps done` };
}

const MISSION_STATES = new Set(["ask", "sent", "helper", "waits", "page", "stopped"]);
const isMission = (v: unknown): v is MissionView =>
  !!v && typeof v === "object" && MISSION_STATES.has((v as { state?: unknown }).state as string);

export async function fetchSetup(deps: { fetch?: typeof chiefFetch } = {}): Promise<SetupAnswer> {
  const res = await (deps.fetch ?? chiefFetch)("/api/setup/steps");
  if (!res.ok) throw new Error(`steps: ${res.status}`);
  const body = (await res.json()) as Partial<SetupAnswer>;
  if (!Array.isArray(body.steps)) throw new Error("steps: no list");
  return {
    steps: body.steps, checkedAt: typeof body.checkedAt === "number" ? body.checkedAt : 0, home: body.home === true,
    protection: body.protection === "strong" ? "strong" : "basic",
    ...(body.githubApp === true ? { githubApp: true } : {}),
    ...(body.tour === true ? { tour: true } : {}),
    ...(typeof body.commitName === "boolean" ? { commitName: body.commitName } : {}),
    ...(str(body.gitTooOld) ? { gitTooOld: body.gitTooOld } : {}),
    // The next line of the tour: an object, or null (no line, or anything else).
    ...("next" in body ? { next: body.next && typeof body.next === "object" ? body.next : null } : {}),
    // The first mission: an object with a state. The making state: an object, two yes/no.
    ...(isMission(body.mission) ? { mission: body.mission } : {}),
    ...(body.making && typeof body.making === "object" ? { making: { busy: body.making.busy === true, failed: body.making.failed === true } } : {}),
  };
}

// Is the Set-up page the home of this console? Null: no answer (keep what was known).
export async function fetchSetupHome(deps: { fetch?: typeof chiefFetch } = {}): Promise<boolean | null> {
  try {
    const res = await (deps.fetch ?? chiefFetch)("/api/setup/home");
    if (!res.ok) return res.status === 404 ? false : null; // an older server has no such page
    return ((await res.json()) as { home?: unknown }).home === true;
  } catch {
    return null;
  }
}

// The last answer of "home", kept in this browser: the next load opens on the right page in its
// first frame. Only a hint: the server is asked on every load.
export const SETUP_HOME_KEY = "choibot.setupHome";
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const browserStore = (): Store | null => {
  try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; }
};
export function readHomeHint(store: Store | null = browserStore()): boolean {
  try { return store?.getItem(SETUP_HOME_KEY) === "1"; } catch { return false; }
}
export function writeHomeHint(home: boolean, store: Store | null = browserStore()): void {
  try { if (home) store?.setItem(SETUP_HOME_KEY, "1"); else store?.removeItem(SETUP_HOME_KEY); } catch { /* storage blocked: no hint */ }
}

// What a user does today for the step "access" (its own action is a later part). The row of
// the list and the "Add a device" panel both say it. The command does the server side that
// needs no root, and shows the commands that only root can run (bin/lib/access.ts).
export const accessToday = (): string => `Run \`${USER_CLI} access\` on ${computerWord()}. It says how to install Tailscale and to sign in, and then it turns the private address on. Use the same Tailscale account on each device.`;
