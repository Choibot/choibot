// server/agents/method.ts — the build method (owner's order of 2026-11-29, re-worded 2026-12-09): a code
// worker says what "done" means, writes a spec only for a product decision or a change over more than one
// part, a plan only when the order matters, uses a sub-agent only for a large independent part, and makes
// one pull request. Text in the prompts of code workers and code leads only; nothing in the server checks it.
// On unless the .env key AGENT_SPEC_FIRST is "0" (Settings > Build method). The callers read the switch
// (specFirst) at each start; the prompt builders add the text only when they get `true`.
// The review caps and the reading rules (owner's order of 2026-12-01) are part of this text, so
// with the key "0" an agent gets none of them and its prompt stays as before.
import { names } from "../names.mjs";

export const SPEC_FIRST_KEY = "AGENT_SPEC_FIRST";

export function specFirst(env: Record<string, string | undefined> = process.env): boolean {
  return env[SPEC_FIRST_KEY] !== "0";
}

// `chief`: who approves the spec. With the chief, the lead that gave the task, else the user
// through a blocking doc ticket; without it, the user in the agent's own conversation.
export function buildMethodWorker(o: { chief: boolean; noRemote?: boolean }): string {
  const f = names().repoFolder;
  const approve = o.chief
    ? "The one who gave you the task approves it; with no lead, add a blocking `doc` item with the spec file."
    : "The user approves it in this conversation.";
  return [
    "## Build method",
    'A small repair of one known fault goes direct. For other work, say first what you build and what "done" means.',
    `Spec: a task with a product decision, or one that changes more than one part of the product, starts with a spec: what and why, goals and non-goals, the approaches and your pick, what the user sees. ${approve}`,
    "Plan: write a plan (ordered tasks, each with its test) when the order of the steps matters.",
    "Sub-agents: use one for a part that is independent and large enough to repay its start-up reading (a sub-agent reads the code again from zero). Do the other parts yourself.",
    o.noRemote === true
      ? o.chief ? "One branch and one `pr` item per repo for the whole task: none per part." : "One branch per repo for the whole task: none per part."
      : "One pull request per repo for the whole task: none per part, none on another PR's branch.",
    `Keep spec and plan in \`${f}/specs/\` and \`${f}/plans/\`; do not commit them. With the skills superpowers:brainstorming and superpowers:writing-plans installed, use them for the spec and the plan.`,
    `Review the whole branch one time ${o.noRemote === true ? "before you hand over the branch" : "before the pull request"}, in one sub-agent (spec and quality together). Safety code (root parts, secrets and tokens, access walls, money) gets this review on the default model; other work gets it on "sonnet". Review again only after a blocking finding: one time, on the fix only. Fix a minor finding with no new review.`,
    "Run the full tests one time on the last head, and give the head sha and the counts in your report.",
    'Read several files in one turn. After a sub-agent, read its report and its diff one time; do not read the code again. Give a search of more than 5 reads to a helper sub-agent on "haiku" or "sonnet".',
  ].join("\n");
}

// "send you the spec text": with strong protection a lead runs as another account and cannot
// read a worker's folder (chief/chiefaccount.ts workerFoldersRule).
export const BUILD_METHOD_LEAD =
  "## Build method\n" +
  "Brief a worker on code or a feature with the goal, the reason and what \"done\" means. The worker follows its build method and sends you the spec text when it writes a spec. " +
  "Approve the spec yourself; only a spec with a product decision goes to the user, as a blocking `doc` item that the worker adds. " +
  "One feature gets one `pr` item.\n" +
  "Read the code of each pull request yourself. Start an independent reviewer only for safety code (root parts, secrets and tokens, access walls, money): one read, and a second read only after a blocking finding. " +
  "Ask in each brief for one full test run on the last head, with the head sha and the counts in the report. " +
  "When the worker ran the full tests on the head that you read, do not run them again, also for safety code. Run only what it did not run, or run again when the head changed after its run. " +
  "Put no extra review rounds in a brief.";

// The set-up's first task (setup/firstagent.ts) is small by design: it goes direct.
export const FIRST_TASK_DIRECT = "This task is small: do it direct, with no spec and no plan.";
