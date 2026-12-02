// The claude argv builder moved into the runtime adapter (runtimes/claude.ts);
// re-exported here so existing imports keep working.
export { buildClaudeArgs } from "./runtimes/claude.js";
import { NO_MERGE_RULE, NO_OUTWARD_RULE, brainPrompt } from "../chief/brain/prompt.js";
import type { Role } from "../chief/leads/roles.js";
import { msgPrompt, workerMsgLineFor } from "../chief/messages/prompt.js";
import { queueAgentPrompt, queueRolePrompt } from "../chief/queue/prompt.js";
import { remindAgentPrompt } from "../chief/remind/prompt.js";
import { join } from "node:path";
import { envKey, names } from "../names.mjs";
import { buildMethodWorker } from "./method.js";

// Standing instruction appended to every worktree (repo) agent's system
// prompt: how to surface docs/artifacts in the console's Docs view. Workspace
// agents and the fleet master have no worktree, hence no Docs view — skip them.
// Shared by every runtime, so it lives outside the adapters.
export const SHARED_DOCS_PROMPT =
  `Console docs sharing: to show the user a document or UI, list it in \`${names().repoFolder}/docs.json\` at the repo root — ` +
  'a JSON array of entries like {"path":"docs/plan.md","title":"Plan"} (path repo-relative, title optional). ' +
  "Markdown (.md) renders as a doc; .html renders as a live sandboxed artifact — it must be a single " +
  "self-contained file (inline CSS/JS, no build step, no external/CDN references). Shared files render live " +
  `from disk, so keep editing them in place; copy files from outside the repo into \`${names().repoFolder}/docs/\` first. ` +
  "Share a spec/plan/report this way whenever the user asks to see one, or when a visual would help.";

// Appended after SHARED_DOCS_PROMPT for agents started from an issue
// (kind "issue"). Their text replies are relayed to the user's phone, so a
// question must be plain text that ends the turn — AskUserQuestion draws a
// TUI menu nobody on Telegram can answer.
export const ISSUE_AGENT_PROMPT =
  "If the issue is unclear, ask one short question in plain text and end your turn. " +
  "Never use the AskUserQuestion tool. Your text replies are relayed to the user over Telegram.";

// The system prompt of a repo (worktree) agent. A constant chosen by kind, so
// nothing is stored on the record and create + resume always agree.
export function repoAgentPrompt(kind?: string): string {
  return kind === "issue" ? `${SHARED_DOCS_PROMPT}\n\n${ISSUE_AGENT_PROMPT}` : SHARED_DOCS_PROMPT;
}

// Standing instruction for every non-master agent: how to put live widgets in
// the strip above its terminal (spec 2026-10-22-agent-widgets-design.md). It
// names the agent's own absolute widget folder, so it is built per agent.
// The pin ticket (server/pages/pin.ts): an agent asks the person to keep one of its widgets as a
// page in the sidebar; only the person answers. It needs the queue, so only a prompt with the chief
// has it (opts.pin).
export const PIN_TICKET_LINE =
  'To keep a widget as a page in the sidebar, ask with a pin ticket. Only the user pins. The form: `{"kind":"question","title":"…","body":"…","pin":{"widget":"<widget id>"}}`.';

export function widgetsPrompt(dir: string, opts?: { pin?: boolean }): string {
  return [
    "Console widgets: you can show the user small live UIs in a strip above your terminal. Your widget folder is " +
      dir + "/ — one subfolder per widget, named like `rate-x` (lowercase letters, digits, - and _, starting with a letter or digit, max 48 chars; the same rule fits action names).",
    "Files in a widget folder:",
    "- widget.html (required, max 1 MB): free HTML/CSS/JS; CDN scripts are fine. It runs in a sandboxed iframe with no access to the console. The frame is sandboxed: localStorage and popups do not work; use choibot.setState for state.",
    '- meta.json (optional): {"title":"…","width":260 (px 160-1200, or "wide"),"height":180 (px 80-800),"chrome":true (false = no console header; draw your own),"autoRefresh":60 (seconds, min 30, only with a refresh script),"order":1,"historyMax":500}.',
    `- refresh (optional, executable: chmod +x): prints the fresh data as JSON on stdout (exit 0; stdout must be only the JSON, max 256 KB for refresh, 1 MB for actions; log to stderr). On failure the old data stays and the box shows a red dot. The console runs it when the user refreshes and writes data.json and history.jsonl. It gets the widget's args as JSON on stdin, runs in your cwd, has 30 s, and gets a minimal env (PATH, HOME, USER, LANG, TZ, ${envKey("WIDGET_DIR")}, ${envKey("AGENT_ID")}): read keys from files, not from env.`,
    "- actions/<name> (optional, executable): same contract; its JSON goes back to the calling widget only.",
    "- data.json: the latest data (max 256 KB). Do not write history.jsonl, state.json, ui.json or status.json: the console owns them.",
    'In widget.html use the global `choibot`: choibot.data, choibot.history ([{at,data}]), choibot.state, choibot.theme ("light"|"dark"), choibot.size ("box"|"large"), choibot.widgetId; choibot.refresh(args?), choibot.action(name, args?), choibot.ask(text), choibot.setState(obj), choibot.resize({width, height}) and choibot.setAutoRefresh(seconds|null; min 30) return Promises. choibot.data is null until the first window event "choibot:data" (detail {data, history}): render on that event. "choibot:theme" fires when the theme changes.',
    "choibot:data fires on every new data.json (script-written or agent-written), and the console appends each one to choibot.history as {at: epoch ms, data}. Draw time series from choibot.history; write only the current value to data.json.",
    'choibot.refresh(args?) resolves {mode, data?}. With no refresh script it resolves {mode:"agent"} with no data; the fresh data arrives later as a choibot:data event. choibot.ask(text) and an agent-mode choibot.refresh() first show the user a confirm bar; on Cancel the promise rejects with "cancelled". For agent-mode widgets prefer the console\'s ⟳ button over an in-widget refresh button.',
    "Prefer a refresh script when the data can be fetched by CLI or HTTP API. When the data needs an MCP tool, leave out the script and answer `[widget <id>] Refresh` messages by writing data.json.",
    "Make a widget when the user asks to watch or track a number or a state over time.",
    ...(opts?.pin ? [PIN_TICKET_LINE] : []),
  ].join("\n");
}

// Standing rules on token use (owner's order of 2026-11-26): every answer reads the whole
// context again, so each line that enters it is paid again in each later answer.
export const TOKEN_RULES = [
  "## Token use",
  "- Print only the last lines and the counts of a test run or a long command.",
  "- Send no message that needs no action, and do not answer a plain notice.",
  "- Send one message per step, not one per sub-step.",
  '- A helper sub-agent for search, measuring or a mechanical check gets the model "haiku" or "sonnet".',
].join("\n");

// The whole system prompt of a non-master agent. spawn.ts (create) and
// recovery.ts (relaunch) both call it, so they always agree. Without the chief of
// staff, repo agents keep the Docs text (plus the issue text for kind "issue") in front of it.
export type ChiefPromptOpts = { brain: string; cli: string };

// An agent with its own copy of the repo (strong protection, design B): no GitHub login there.
export function clonePushPrompt(cli: string, base: string): string {
  return `Your repo folder is your own copy of the repo. It has no GitHub login: \`git push\` and \`gh\` do not work here. ` +
    `Commit your work, then run \`${cli} agents pr\` to push your branch and open its pull request (JSON on stdin, optional: ` +
    `{"title":"…","body":"…","draft":true}); run it again later to push new commits to the same pull request. ` +
    `For the newest ${base} from GitHub: \`${cli} agents fetch-base\`, then \`git fetch console && git merge console/${base}\`.`;
}

// A clone of a repo with no remote: no push and no pull request; the console takes the branch.
export function cloneLocalPrompt(cli: string, base: string): string {
  return `Your repo folder is your own copy of the repo. The repo has no remote: there is no \`git push\` and no pull request. ` +
    `Commit your work on your branch, then run \`${cli} agents pr --ticket | ${cli} queue add\`: the console takes your branch and adds its \`pr\` ticket. ` +
    `For a title and a body: \`echo '{"title":"…","body":"…"}' | ${cli} agents pr --ticket | ${cli} queue add\`. ` +
    `For new commits later, run \`${cli} agents pr\` again (the ticket stays). ` +
    `For the newest ${base}: \`git fetch console ${base}\`, then \`git merge FETCH_HEAD\`.`;
}

// A worktree agent of a repo with no remote (with the chief).
export function localRepoPrompt(cli: string, base: string): string {
  return `The repo has no remote: there is no \`git push\` and no pull request. ` +
    `Commit your work on your branch, then run \`${cli} agents pr --ticket | ${cli} queue add\`: it adds the \`pr\` ticket of your branch. ` +
    `For a title and a body: \`echo '{"title":"…","body":"…"}' | ${cli} agents pr --ticket | ${cli} queue add\`. ` +
    `For the newest ${base}: \`git merge ${base}\`.`;
}

export function agentPrompt(
  rec: { kind?: string; repo?: string; id: string; clone?: boolean; baseBranch?: string; spawnedBy?: string },
  widgetsRoot: string,
  chief?: ChiefPromptOpts,
  // The role of the worker's lead (leads with a role): used only with the chief, for a worker with no repo.
  role?: Pick<Role, "workerRules">,
  // The build method (method.ts): only `true` adds it, for an agent with a repo. The callers pass
  // specFirst(); absent or false, the prompt is today's, byte for byte.
  method?: boolean,
  // The repo has no remote (`noRemote: true`): the push and pull request texts change. Absent or
  // not `true`: today's prompt, byte for byte.
  repo?: { noRemote?: boolean },
): string {
  const noRemote = repo?.noRemote === true && !!rec.repo;
  const widgets = widgetsPrompt(join(widgetsRoot, rec.id), { pin: !!chief });
  const withMethod = method === true && !!rec.repo;
  // With the chief of staff a page for the user goes in a ticket (queue paragraph): no Docs text.
  const withDocs = rec.repo && !chief ? `${repoAgentPrompt(rec.kind)}\n\n${widgets}` : widgets;
  const baseBranch = rec.baseBranch || "main";
  const base = rec.repo && rec.clone === true && chief
    ? `${withDocs}\n\n${noRemote ? cloneLocalPrompt(chief.cli, baseBranch) : clonePushPrompt(chief.cli, baseBranch)}`
    : noRemote && chief && rec.repo ? `${withDocs}\n\n${localRepoPrompt(chief.cli, baseBranch)}` : withDocs;
  // Chief of staff: base -> token rules -> merge rule -> queue paragraph -> reminders -> messages
  // -> build method -> brain. The queue paragraph replaces ISSUE_AGENT_PROMPT for issue agents.
  // Without the chief the build method comes last, and there are no messages (they need the core).
  if (!chief) return withMethod ? `${base}\n\n${buildMethodWorker({ chief: false, noRemote })}` : base;
  // The report line only for a starter that the worker may write to (the master or its lead).
  const report = workerMsgLineFor(chief.cli, rec.spawnedBy);
  const messages = `## Messages\n${msgPrompt(chief.cli)}${report ? `\n${report}` : ""}`;
  // A role lead's worker: the rule against outward acts in the merge rule's slot, the role's
  // rules, and the role queue text (the doc item form, no word of code work). It has no repo,
  // so no build method.
  const withQueue = role && !rec.repo
    ? `${base}\n\n${TOKEN_RULES}\n\n${NO_OUTWARD_RULE}\n\n${role.workerRules}\n\n${queueRolePrompt(chief.cli)}\n\n${remindAgentPrompt(chief.cli)}\n\n${messages}`
    : `${base}\n\n${TOKEN_RULES}\n\n${NO_MERGE_RULE}\n\n${queueAgentPrompt(chief.cli)}\n\n${remindAgentPrompt(chief.cli)}\n\n${messages}` +
      (withMethod ? `\n\n${buildMethodWorker({ chief: true, noRemote })}` : "");
  return chief.brain !== "" ? `${withQueue}\n\n${brainPrompt(chief.brain)}` : withQueue;
}
