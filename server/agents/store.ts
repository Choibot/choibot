// server/agents/store.ts
import type { AgentModel } from "./model.js";
import { chmod, mkdir, readFile, writeFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { isAgentId } from "../ids.js";
import { onChain } from "../chief/files.js";
import type { BgTask } from "../../src/lib/bgWork.js";

export type AgentRuntimeId = "claude" | "codex";

export type AgentRecord = {
  id: string; label: string; repo: string; worktree: string;
  branch: string; baseBranch: string;
  // The runtime's own session id (Claude session, Codex rollout). Persisted
  // under this name; records written before the Codex runtime landed carry it
  // as `claudeSessionId` and are mapped on read.
  sessionId: string | null; hookToken: string;
  status: "running" | "idle" | "done" | "error"; createdAt: number;
  prUrl?: string; prNumber?: number;
  // ms: when the console recorded this prUrl (its pull request route, gh/pr.ts prRecord). Absent on
  // a record from before this field and on a PR the console found by itself (issues/relay.ts).
  prAt?: number;
  kind?: "issue" | "fleet-master" | "lead" | "coordinator"; // absent = normal worker agent; "issue" = started from the Issues subsystem
  issueId?: string;        // kind "issue" only: the Issue (server/issues/store.ts) this agent works on
  cwd?: string;           // explicit spawn/resume dir; falls back to repo?worktree:workspaceDir
  runtime?: AgentRuntimeId; // absent = "claude"
  // Absolute path of the runtime's session transcript, captured from the hook
  // payload's `transcript_path`. Codex uses it to resume and to read its plan;
  // Claude ignores it (it derives the path from cwd + session id instead).
  transcriptPath?: string;
  // Strong protection (design B, agentclone.ts): the agent works in its own clone (worktree =
  // AGENT_HOME_ROOT/clones/<id>). Set at spawn only.
  clone?: true;
  // Claude login the agent runs under (see accounts.ts). Absent = the box's
  // default login. Codex agents ignore it.
  account?: string;
  // The model the agent starts and resumes on (`--model`, model.ts): set at spawn, and by the pick
  // of the user in its chat (POST /api/agents/:id/model). Absent = the console's setting
  // (startModel). Codex agents never have one.
  model?: AgentModel;
  // The model the agent runs on, which the page shows: the --model of its last start (spawn.ts,
  // recovery.ts), then the pick of the user (the same route), and for an agent with no terminal
  // the model that its program says at a turn (headless/wiring.ts).
  // A start with no --model (a lead or the fleet master that resumes its session) keeps it: the
  // session goes on on the model it was saved on. Absent = not known (a start from before this
  // field, a Codex agent): the page then shows no model.
  runModel?: string;
  // The user picked the model while the agent worked in its terminal: its program has the old one
  // until the relaunch that waits. Gone at the start that read it. The wait is in the memory of the console,
  // so a boot sets it again from here (chief/relaunch.ts bootRelaunch).
  modelWaits?: true;
  // Rail position set by drag-to-reorder. Absent = after every ordered agent,
  // by createdAt.
  order?: number;
  // When the user closed the agent from the rail. Close stops its session (and
  // every process it started) but keeps the record, worktree, branch and
  // sessionId; only an explicit Reopen/Resume or a new prompt starts it again,
  // and the closed-agent purge (closed.ts) deletes it after CLOSED_TTL_MS.
  closedAt?: number;
  // Set when the user removes a lead (Settings → Leads). A record with it never starts again.
  removedAt?: number;
  // The CHIEF_PROMPT_REV (server/chief/paths.ts) the agent was last launched
  // with while chiefActive(). Absent = launched with the flag off; a flag-off
  // launch clears it (spec §5.2).
  chiefRev?: number;
  // The account of that launch (chief/chiefaccount.ts sessionAccount), written with chiefRev and
  // cleared with it. Another value than today's makes the record stale (chiefCurrent).
  chiefAs?: "chief" | "agent" | "console";
  // kind "lead" only: the area the lead owns (spec §13).
  area?: string;
  // The agent id that spawned this one, set by the server from the caller's
  // identity while chief is on. Absent otherwise.
  spawnedBy?: string;
  // The last turn was cut by an error of the Claude program: the plan (or one model of it) is
  // at its limit, or the model does not work for the login (stopwhy.ts). Set when the agent
  // stops; gone when it works again.
  stop?: { why: "limit" | "model" | "login"; text: string; at: number };
  // A local edition only (wake.ts): the computer slept while the agent was at work. The time of
  // the wake. Gone at its next turn start.
  slept?: number;
  // Strong protection stopped or refused this agent (a lead with a role or a role worker,
  // recovery.ts refuseRoleAgent): the reason. Gone at its next start.
  refused?: { text: string; at: number };
  // The user moved the agent to another login while `stop` was set: at the next start of its
  // session the console tells it to go on, one time. `to`: the name of the new login.
  goOn?: { to: string; at: number; signedOut?: true };
  // The time of the last move of the agent to another login. A stop line of the session file
  // that is older is of the old login: it does not mark the agent as stopped again.
  movedAt?: number;
  // The default login had no room when the agent started, so it started on another login.
  // `from`: the name of the default login; `until`: when that login comes back, if known.
  startedOn?: { from: string; until: number | null };
  // No login had room when the agent was made: it has no session yet. It starts when a login
  // comes back or when the user moves it. `prompt`: its first message, kept until then (it
  // never goes to a page). `signin`: the wait is for the Claude sign-in of the agents (it is
  // known to be signed out), not for room: the agent starts when the user logs in again.
  waitsLogin?: { until: number | null; prompt: string; signin?: true };
  // The first message of a Claude agent, kept until Claude takes it in (the UserPromptSubmit
  // hook; the Stop hook too, as two hooks at the same time can save it back). A start with no
  // session to resume before that (a move to another login, a restart, a relaunch) sends it
  // again: else the agent starts with no task. It never goes to a page. A Codex agent has none:
  // its hooks can fail, and it would get its first task again at each start. A headless worker
  // has none either: its first message is a message of its stream (headless/wiring.ts).
  firstPrompt?: string;
  // When a start last sent firstPrompt (the set-up counts its 90 s from it, not from the press:
  // an agent can wait for a login first).
  firstPromptAt?: number;
  // ms of the last UserPromptSubmit: the start of the agent's last turn.
  turnAt?: number;
  // "headless": the agent runs as `claude -p` with stream-json (agents/headless/), not in a
  // terminal. A worker: set at spawn only, while a switch of headless/wiring.ts is on. A lead,
  // the fleet master and the Coordinator: set at each start, from their switch
  // (AGENT_HEADLESS_LEADS, AGENT_HEADLESS_CHIEF) and the `terminal` choice (recovery.ts
  // wantedHost). Absent = a terminal.
  host?: "headless";
  // A persistent agent with no terminal: the error ends in a row that each came less than 60 s
  // after its start (a launch that threw counts as one; headless/wiring.ts quickEnd). An error end
  // after a longer run, a Stop hook (a turn that ended well) or a start in a terminal drops it.
  // The page reads 2 or more as "it stopped twice" (stoppedOf). Absent = none.
  quickEnds?: number;
  // The agent keeps its terminal (the user's choice): never a headless start (headless/wiring.ts
  // eligible). Absent = no choice.
  terminal?: true;
  // The background work of a Claude agent that waits for the user (sub-agents, workflows, commands
  // that run), kept from its hooks (bghook.ts). Absent = not known (an agent from before this
  // field, another runtime); [] = none. A write that ends the agent sets it to [].
  bg?: BgTask[];
};

// The fleet master is an agent record but not a worker: no repo, no disposable
// worktree, no Telegram pings, its own system prompt. (The cron master was
// the second master; it is retired: server/cron/retire.ts.)
export function isMasterKind(kind?: string): boolean {
  return kind === "fleet-master";
}

// Agents that live as long as the console: the fleet master, a lead (spec §13) and the
// Coordinator (server/coordinator). The Coordinator is not a master: isMasterKind is false for it.
export function isPersistentKind(kind?: string): boolean {
  return isMasterKind(kind) || kind === "lead" || kind === "coordinator";
}

// The "dead chat" of a persistent agent with no terminal, as the page shows it (GET
// /api/master/status, GET /api/coordinator, each row of GET /api/leads): its status is "error"
// and it ran with no terminal (host "headless"), or its last start was a try with no terminal that
// threw (quickEnds). twice: it stopped twice in a row soon after its start. null: not stopped.
export type Stopped = { twice: boolean } | null;
export function stoppedOf(rec: AgentRecord | null | undefined): Stopped {
  if (!rec || !isPersistentKind(rec.kind) || rec.status !== "error") return null;
  const quick = rec.quickEnds ?? 0;
  if (rec.host !== "headless" && quick < 1) return null;
  return { twice: quick >= 2 };
}

// The host of the record's last start, in the word of the page.
export function hostWord(rec: AgentRecord | null | undefined): "headless" | "terminal" {
  return rec?.host === "headless" ? "headless" : "terminal";
}

// A record file that is not valid JSON: one warn line per file and boot.
const warnedBad = new Set<string>();

// The id is the file name, and Fastify decodes %2F in a route param
// (`x%2F..%2Ffleet-master` arrives as `x/../fleet-master`). So an id that is
// not an agent id never reaches the file system: load gives null, save throws,
// delete and patch do nothing. list() reads the names readdir gives, unchanged.
// The writes of one record go one after the other (one chain per file), and
// each writes the whole file or nothing (a temp file, then a rename).
export class SessionStore {
  constructor(private dir: string) {}
  private file(id: string) { return join(this.dir, `${id}.json`); }
  private async ensure() { await mkdir(this.dir, { recursive: true }); }

  async save(rec: AgentRecord): Promise<void> {
    if (!isAgentId(rec.id)) throw new Error(`invalid agent id: ${String(rec.id).slice(0, 64)}`);
    const path = this.file(rec.id);
    await onChain(path, () => this.write(path, rec));
  }
  // The temp file is in the same folder and its name does not end in ".json", so list()
  // never reads it. It takes the mode of the file it replaces; a new file gets the mode
  // of a plain write. The caller holds onChain(path).
  private async write(path: string, rec: AgentRecord): Promise<void> {
    await this.ensure();
    const data = JSON.stringify(rec, null, 2);
    let mode: number | undefined;
    try { mode = (await stat(path)).mode & 0o777; } catch { /* a new record */ }
    const tmp = join(this.dir, `.${basename(path)}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    try {
      await writeFile(tmp, data, { flag: "wx", ...(mode !== undefined ? { mode } : {}) });
      if (mode !== undefined) await chmod(tmp, mode); // the umask can narrow it
      await rename(tmp, path);
    } catch (err) {
      await unlink(tmp).catch(() => { /* not made */ });
      throw err;
    }
  }
  async load(id: string): Promise<AgentRecord | null> {
    if (!isAgentId(id)) return null;
    return this.read(this.file(id));
  }
  // Whether the record file is there, for "agent gone" decisions (queue
  // Deliverer and scanner, plan decision 37): load() reads a record file that
  // is not valid JSON as null. False only on ENOENT (or an id that is not an
  // agent id); any other stat error counts as present.
  async exists(id: string): Promise<boolean> {
    if (!isAgentId(id)) return false;
    try {
      await stat(this.file(id));
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT";
    }
  }
  private async read(path: string): Promise<AgentRecord | null> {
    let text: string;
    try { text = await readFile(path, "utf8"); } catch { return null; }
    try {
      const raw = JSON.parse(text) as
        AgentRecord & { claudeSessionId?: string | null };
      // Records predating the runtime split store the session id under the old
      // key and carry no runtime. Normalize both on read, so nothing downstream
      // has to know the legacy shape.
      const { claudeSessionId, ...rest } = raw;
      return {
        ...rest,
        sessionId: rest.sessionId ?? claudeSessionId ?? null,
        runtime: rest.runtime ?? "claude",
      };
    } catch {
      // The id only: the text holds a token, and a parse error quotes a part of it.
      if (!warnedBad.has(path)) {
        warnedBad.add(path);
        console.warn(`[agents] the record ${basename(path, ".json")} is not valid JSON: it reads as no record`);
      }
      return null;
    }
  }
  async list(): Promise<AgentRecord[]> {
    await this.ensure();
    const names = (await readdir(this.dir)).filter((n) => n.endsWith(".json"));
    const recs = await Promise.all(names.map((n) => this.read(join(this.dir, n))));
    return recs.filter((r): r is AgentRecord => r !== null).sort((a, b) => a.createdAt - b.createdAt);
  }
  // The load and the save are in the record's chain: two patches at one time keep both.
  async patch(id: string, fields: Partial<AgentRecord>): Promise<void> {
    await this.update(id, () => fields);
  }
  // Like patch, but `fn` gets the fresh record inside the same chain and gives the fields to
  // set. Gives the saved record (null: no record). No fields: nothing is written.
  async update(id: string, fn: (rec: AgentRecord) => Partial<AgentRecord>): Promise<AgentRecord | null> {
    if (!isAgentId(id)) return null;
    const path = this.file(id);
    return onChain(path, async () => {
      const rec = await this.read(path);
      if (!rec) return null;
      const fields = fn(rec);
      if (!Object.keys(fields).length) return rec;
      // An agent that ended has no background work.
      const ends = (fields.status === "done" || fields.status === "error") && rec.bg?.length;
      const saved = { ...rec, ...fields, ...(ends ? { bg: [] } : {}) };
      await this.write(path, saved);
      return saved;
    });
  }
  async delete(id: string): Promise<void> {
    if (!isAgentId(id)) return;
    const path = this.file(id);
    await onChain(path, async () => {
      try { await unlink(path); } catch { /* already gone */ }
    });
  }
}
