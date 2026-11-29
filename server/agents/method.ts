// server/agents/method.ts — the build method (owner's order of 2026-11-29): a code worker writes
// a spec, then a plan, does the plan with sub-agents, and makes one pull request. Text in the
// prompts of code workers and code leads only; nothing in the server checks it. On unless the
// .env key AGENT_SPEC_FIRST is "0" (Settings > Build method). The callers read the switch
// (specFirst) at each start; the prompt builders add the text only when they get `true`.
import { names } from "../names.mjs";

export const SPEC_FIRST_KEY = "AGENT_SPEC_FIRST";

export function specFirst(env: Record<string, string | undefined> = process.env): boolean {
  return env[SPEC_FIRST_KEY] !== "0";
}

// `chief`: who approves the spec. With the chief, the lead that gave the task, else the user
// through a blocking doc ticket; without it, the user in the agent's own conversation.
export function buildMethodWorker(o: { chief: boolean }): string {
  const f = names().repoFolder;
  const approve = o.chief
    ? "The one who gave you the task approves it; with no lead, add a blocking `doc` item with the spec file."
    : "The user approves it in this conversation.";
  return [
    "## Build method",
    "A small repair of one known fault goes direct. Anything larger goes in four steps:",
    `1. Spec: what and why, goals and non-goals, the approaches and your pick, what the user sees. ${approve}`,
    "2. Plan: ordered tasks, each with its test.",
    "3. Do the plan with sub-agents, one task each; check each result.",
    "4. One pull request per repo for the whole task: none per part, none on another PR's branch.",
    `Keep spec and plan in \`${f}/specs/\` and \`${f}/plans/\`; do not commit them. With the skills superpowers:brainstorming, superpowers:writing-plans and superpowers:subagent-driven-development installed, use them for steps 1-3.`,
  ].join("\n");
}

// "send you the spec text": with strong protection a lead runs as another account and cannot
// read a worker's folder (chief/chiefaccount.ts workerFoldersRule).
export const BUILD_METHOD_LEAD =
  "## Build method\n" +
  "Brief a worker on code or a feature to use its build method (spec, plan, sub-agents, one pull request) and to send you the spec text. " +
  "Approve the spec yourself; only a spec with a product decision goes to the user, as a blocking `doc` item that the worker adds. " +
  "One feature gets one `pr` item.";

// The set-up's first task (setup/firstagent.ts) is small by design: it goes direct.
export const FIRST_TASK_DIRECT = "This task is small: do it direct, with no spec and no plan.";
