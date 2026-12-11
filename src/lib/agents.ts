// src/lib/agents.ts
import type { RuntimeId } from "./runtimes";
import { modelWord as familyOf } from "../../server/agents/models";
import { modelName } from "../../server/cron/form";
import { accountWord } from "./accounts";
import { chiefFetch, refusalSentence } from "./chief";
import { agentMemory } from "./viewCache";
import type { BgTask } from "./bgWork";

export type AgentSession = {
  id: string; label: string; status: string; branch: string; baseBranch?: string; repo: string; worktree: string; head?: string | null; runtime?: RuntimeId; account?: string; closedAt?: number;
  // A limit in the way of the agent (server/agents/store.ts): its last turn was cut; it has no
  // session yet; it started on another login than the default one.
  stop?: { why: "limit" | "model" | "login"; text: string; at: number };
  // signin: the wait is for the Claude sign-in of the agents (signed out), not for room. one: the
  // one sign-in of the lead and the helpers is on.
  waitsLogin?: { until: number | null; signin?: true; one?: true };
  startedOn?: { from: string; until: number | null };
  // A local edition: the computer slept while the agent was at work (server/wake.ts).
  slept?: number;
  // Chief (spec §13): the agent id that spawned this one (a lead's workers carry the lead id).
  spawnedBy?: string;
  // The model of its last start (server/agents/store.ts runModel), and its own pick.
  runModel?: string; model?: string;
  // "headless": the worker runs with a message stream, not in a terminal (server/agents/store.ts).
  host?: "headless";
  // A headless worker that this console does not run (its flag is off here): no Interrupt.
  hostOff?: true;
  // A role lead's worker: it works in its area's folder, which has no git. Its files list
  // (agentChangedFiles) is each file of that folder.
  workFolder?: true;
  // The background work of the agent between turns (src/lib/bgWork.ts); absent = not known.
  bg?: BgTask[];
};
export type RepoInfo = { name: string; path: string; branch: string };
export type ChangedFile = {
  rel: string;
  path: string;
  status: "modified" | "added" | "deleted" | "renamed" | "untracked";
  state: "committed" | "uncommitted" | "untracked";
  add?: number;
  del?: number;
};
export type GitState = {
  head: string; detached: boolean; sha: string;
  trackedBranch: string; baseBranch: string; onTracked: boolean;
  ahead: number; behind: number;
  staged: number; unstaged: number; untracked: number;
  stashes: { ref: string; message: string }[];
  error: boolean;
};

export async function fetchAgents(): Promise<{ sessions: AgentSession[] }> {
  const r = await chiefFetch("/api/agents"); if (!r.ok) throw new Error("load agents"); return r.json();
}
export async function fetchAgent(id: string): Promise<AgentSession> {
  const r = await chiefFetch(`/api/agents/${id}`); if (!r.ok) throw new Error("load agent");
  return r.json();
}
// The Interrupt of a headless worker (server/agents/api.ts; a terminal agent gets Esc through the
// keys route): true when it was sent.
export async function interruptAgent(id: string): Promise<boolean> {
  try { return (await chiefFetch(`/api/agents/${encodeURIComponent(id)}/interrupt`, { method: "POST" })).ok; } catch { return false; }
}
export async function fetchRepos(): Promise<{ repos: RepoInfo[] }> {
  const r = await chiefFetch("/api/repos"); if (!r.ok) throw new Error("load repos"); return r.json();
}
export async function fetchBranches(repo: string): Promise<{ local: string[]; remote: string[]; current: string; defaultBranch: string | null }> {
  const r = await chiefFetch(`/api/repos/branches?repo=${encodeURIComponent(repo)}`);
  if (!r.ok) throw new Error("load branches"); return r.json();
}
// `reason` and `app`: why the copy of a GitHub address failed (server/agents/addrepo.ts), and
// whether the ChoiBot GitHub app gives the login (the page then adds the links to its repos).
export async function addRepo(input: { url?: string; name?: string }): Promise<{ ok: boolean; repo?: RepoInfo; error?: string; reason?: string; app?: boolean }> {
  const r = await chiefFetch("/api/repos", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const body = await r.json().catch(() => ({}));
  // With chief on, adding a repo is a USER action: an unpaired browser gets the pairing sentence.
  if (!r.ok) {
    const error = refusalSentence(r.status, body, "Adding a repo") ?? body.error ?? `failed (${r.status})`;
    return { ok: false, error, ...(typeof body.reason === "string" ? { reason: body.reason } : {}), ...(body.app === true ? { app: true } : {}) };
  }
  return { ok: true, repo: body.repo };
}
// Named fields rather than positionals: most launches set only some of these,
// and the runtime lives past four optionals that would otherwise be `undefined`
// padding at the call site.
export type SpawnInput = {
  repo: string;
  prompt?: string;
  baseBranch?: string;
  createFrom?: string;
  branch?: string;
  runtime?: RuntimeId;
  account?: string; // Claude login id (src/lib/accounts.ts); absent/"default" = the box's own
};
export async function spawnAgent({ repo, prompt = "", baseBranch, createFrom, branch, runtime, account }: SpawnInput): Promise<string> {
  const r = await chiefFetch("/api/agents", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ repo, prompt, baseBranch, createFrom, branch, runtime, account }),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error ?? "spawn failed");
  return body.id as string;
}
export async function stopAgent(id: string): Promise<void> {
  await chiefFetch(`/api/agents/${id}/stop`, { method: "POST" });
}
// The pane's Stop. Refused: the server's line (why nothing changed), else null. Fastify's own error
// body (a throw: `statusCode` and the status text as `error`) has no line for a person.
export async function stopFromPane(id: string): Promise<{ ok: true } | { ok: false; why: string | null }> {
  try {
    const r = await chiefFetch(`/api/agents/${encodeURIComponent(id)}/stop`, { method: "POST" });
    if (r.ok) return { ok: true };
    const body = await r.json().catch(() => null) as { error?: unknown; statusCode?: unknown } | null;
    const line = typeof body?.error === "string" && body.statusCode === undefined ? body.error : null;
    return { ok: false, why: refusalSentence(r.status, body as { error?: string } | null, "Stopping an agent") ?? line };
  } catch { return { ok: false, why: null }; }
}
export async function resumeAgent(id: string): Promise<void> {
  const r = await chiefFetch(`/api/agents/${id}/resume`, { method: "POST" });
  if (!r.ok) throw new Error("resume failed");
}
// A diff above the cap of strong protection (an agent's own copy): the server answers 413.
export const DIFF_TOO_LARGE = "The diff is too large to show.";
export async function agentDiff(id: string): Promise<string> {
  const r = await chiefFetch(`/api/agents/${id}/diff`);
  if (r.status === 413) throw new Error(DIFF_TOO_LARGE);
  if (!r.ok) throw new Error("diff failed");
  return (await r.json()).diff;
}
// The last list of changed files seen per agent: the pane header's count and the Changes rail
// show it on their first frame (lib/viewCache).
export const changedFilesMemory = agentMemory<ChangedFile[]>();

export async function agentChangedFiles(id: string): Promise<{ files: ChangedFile[] }> {
  const r = await chiefFetch(`/api/agents/${id}/changed`); if (!r.ok) throw new Error("changed failed"); return r.json();
}
export async function agentGitState(id: string): Promise<GitState> {
  const r = await chiefFetch(`/api/agents/${id}/git`); if (!r.ok) throw new Error("git state failed"); return (await r.json()).git;
}
export async function discardAgentFile(id: string, rel: string): Promise<boolean> {
  const r = await chiefFetch(`/api/agents/${id}/discard-file`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rel }),
  });
  return r.ok;
}
export async function mergeAgent(id: string): Promise<{ ok: boolean; conflict?: boolean; message?: string }> {
  const r = await chiefFetch(`/api/agents/${id}/merge`, { method: "POST" });
  if (r.status === 409) return { ok: false, message: "agent still live — stop it first" };
  if (r.status === 403 || r.status === 503) {
    const refusal = refusalSentence(r.status, await r.clone().json().catch(() => null));
    if (refusal) return { ok: false, message: refusal };
  }
  return r.json();
}
export async function discardAgent(id: string): Promise<boolean> {
  const r = await chiefFetch(`/api/agents/${id}/discard`, { method: "POST" }); return r.ok;
}
export async function deleteAgent(id: string): Promise<boolean> {
  const r = await chiefFetch(`/api/agents/${id}/delete`, { method: "POST" });
  return r.ok;
}
// Close moves the agent to the rail's Closed section (it keeps running); the
// server deletes it 7 days later. Reopen moves it back.
export async function closeAgent(id: string): Promise<boolean> {
  const r = await chiefFetch(`/api/agents/${id}/close`, { method: "POST" }); return r.ok;
}
// A new title for an agent (its label in the list). The answer: null, or the one line that
// says why not (the server's refusal, the pairing sentence, or "failed (500)").
export async function renameAgent(id: string, title: string): Promise<string | null> {
  const r = await chiefFetch(`/api/agents/${id}/rename`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
  if (r.ok) return null;
  const body = await r.json().catch(() => ({}));
  return refusalSentence(r.status, body, "Renaming an agent") ?? body.error ?? `failed (${r.status})`;
}
// The model of an agent (POST /api/agents/:id/model): null when the agent has it, now or at its
// next start; else the line for the user. Fastify's own error body (`statusCode`) is not a line.
export async function setAgentModel(id: string, model: string): Promise<string | null> {
  const r = await chiefFetch(`/api/agents/${id}/model`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model }),
  }).catch(() => null);
  if (r?.ok) return null;
  const body = await r?.json().catch(() => null) as { error?: string; userAuth?: string; statusCode?: number } | null | undefined;
  return refusalSentence(r?.status ?? 0, body, "Changing the model") ?? (body && !body.statusCode && body.error ? body.error : "The model did not change. Try again.");
}
// The model an agent runs on: the --model of its last start, else its own pick. A Codex worker with
// no pick runs on the default of its Codex sign-in: "default". When the console does not know it (an
// agent of before runModel that has no pick): none, no guess.
export function agentModel(a: { runModel?: string; model?: string; runtime?: string }): string | undefined {
  return a.runModel ?? a.model ?? (a.runtime === "codex" ? "default" : undefined);
}
// The model of a list row: a known model only. A Codex worker on the default of its sign-in has
// no model name ("default" is a choice of the menu, not a model): its row shows no model tag, as a
// Claude agent with no known model, and its Codex tag stays.
export function rowModel(a: { runModel?: string; model?: string; runtime?: string }): string | undefined {
  const m = agentModel(a);
  return a.runtime === "codex" && m === "default" ? undefined : m;
}
// The model in one form on each screen (the list row, the head of a chat, Recurring): a Claude
// model by its family with a capital ("Opus"), in each form that the server gives ("opus",
// "claude-opus-5-5"); another name as it is ("gpt-6.2-astra").
export function modelWord(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const family = familyOf(model);
  return family ? modelName(family) : model.replace(/^claude-/, "");
}
// The login of an agent when it is not the default one.
export function loginOf(account: string | undefined): string | undefined {
  return account && account !== "default" ? account : undefined;
}
// The quiet tag of a header: the model in short, then the account by the name of the Settings
// page: "Opus · Account 2". The row's tag is the model only (the title gets the room); its hover
// text keeps this `title`.
export function modelTag(model: string | undefined, account?: string): { text: string; title: string } | null {
  const login = loginOf(account);
  const name = login && accountWord(login);
  const text = [modelWord(model), name].filter(Boolean).join(" · ");
  if (!text) return null;
  return { text, title: [model && `Model: ${model}`, name && `Claude account: ${name}`].filter(Boolean).join(" · ") };
}
export async function reopenAgent(id: string): Promise<boolean> {
  const r = await chiefFetch(`/api/agents/${id}/reopen`, { method: "POST" }); return r.ok;
}
export const CLOSED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export async function reorderAgents(ids: string[]): Promise<boolean> {
  const r = await chiefFetch("/api/agents/order", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }),
  });
  return r.ok;
}
