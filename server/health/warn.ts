// server/health/warn.ts — what needs the user, in plain words: what is wrong, the cause when it
// is known, and what to do. Pure. The worst level is the dot of the Server row in the sidebar.
import { DISPLAY_NAME } from "../brand.js";
import type { HomesProblem } from "../chief/homeslayout.js";
import type { Disk, Memory } from "./sys.js";
import { diskName, percent, size, span } from "./words.js";

export type Level = "ok" | "warn" | "error";
export type Warning = { id: string; level: "warn" | "error"; title: string; text: string; todo: string };

export const DISK_WARN = 85;
export const DISK_ERROR = 95;
export const MEMORY_WARN = 90;
export const CPU_WARN = 95;
export const SWAP_WARN = 50;
// "For some minutes": a short peak (a build, a test run) is no warning.
export const MEMORY_HELD_MS = 3 * 60_000;
export const CPU_HELD_MS = 5 * 60_000;
export const SWAP_HELD_MS = 3 * 60_000;

// The biggest user of a thing, with its name ("agent Fix the login").
export type Top = { name: string; amount: string } | null;

// The set-up step of the homes folder (bin/lib/strong-root.ts --homes; deploy/RUNBOOK.md).
export const HOMES_TODO = "As root on your server, run the homes step of the set-up from a root copy: strong-root.ts --homes --user <console user> --app <its running code folder> (deploy/RUNBOOK.md, \"Close the agents' homes folder\").";

// The helper of strong protection is too old (no caps verb) or has no h-verbs while a switch of
// the agents with no terminal is on (agents/headless/wiring.ts setupHeadless): those agents start
// in a terminal. Never for a caps with no answer: that is HEADLESS_HELPER_NO_ANSWER.
export const HEADLESS_HELPER_OLD: Warning = {
  id: "headless-helper-old",
  level: "warn",
  title: "This server's helper is too old for agents with no terminal.",
  text: "Agents start in a terminal until it is updated.",
  todo: "Update your server's helper, then restart the console.",
};

// Strong protection: a switch of the agents with no terminal is on, and the helper of an account
// did not answer its caps at boot (two tries; agents/headless/wiring.ts hold "noAnswer"). New
// agents start in a terminal; an agent that runs with no terminal goes on. When HEADLESS_OLD_CLAUDE
// holds the starts, that one is shown instead.
export const HEADLESS_HELPER_NO_ANSWER: Warning = {
  id: "headless-helper-no-answer",
  level: "warn",
  title: "This server's helper did not answer.",
  text: "The console could not check the helper at the start of the console. New agents start in a terminal.",
  todo: "Restart the console to check again.",
};

// The same hold "noAnswer", when each helper that failed its caps at boot answered both tries in
// a form that this console cannot read (agents/terminal.ts CAPS_OTHER_FORM), and no helper was
// quiet by a time-out or another fault (then HEADLESS_HELPER_NO_ANSWER is shown instead). When
// HEADLESS_OLD_CLAUDE holds the starts, that one is shown instead.
export const HEADLESS_HELPER_OTHER_FORM: Warning = {
  id: "headless-helper-other-form",
  level: "warn",
  title: "This server's helper gave an answer that the console cannot read.",
  text: "The helper answered in a form that this console does not know. New agents start in a terminal.",
  todo: "Update your server's helper, then restart the console.",
};

// Basic protection: a switch of the agents with no terminal is on, and the console cannot start a
// systemd user scope (agents/headless/local.ts probeUserScope). Those agents start in a terminal.
// Never shown with HEADLESS_HELPER_OLD: that one is for strong protection only.
export const HEADLESS_NO_SCOPE: Warning = {
  id: "headless-no-scope",
  level: "warn",
  title: "This server cannot start agents with no terminal.",
  text: "The console cannot start a systemd user scope. Agents start in a terminal.",
  todo: "Run the console as a service of its user's systemd (the install does this), then restart the console. If the console is already a service, restart the console to check again.",
};

// A switch of the agents with no terminal is on, and the Claude of the launch is below the floor
// of the stream path (agents/launch.ts STREAM_MIN_CLAUDE). Both protections. New agents start in a
// terminal; an agent that runs with no terminal goes on. When HEADLESS_NO_SCOPE holds the starts,
// that one is shown instead.
export const HEADLESS_OLD_CLAUDE: Warning = {
  id: "headless-old-claude",
  level: "warn",
  title: "Claude on your server is too old for agents with no terminal.",
  text: "Agents start in a terminal.",
  todo: "Update Claude, then restart the console.",
};

// A crash of Claude can give its memory to the crash reporter: the helper is too old, or its sudoers
// file has no core limit of 1 byte (server/health/core.ts). A new helper with no such line starts no
// Claude: the text says it, because a start again of an agent shows no reason of its own. A repair by
// hand stops no agent, and the line goes when the helper passes: so the repair names the new start (an
// update with a root part stops every agent itself).
const START_AGAIN = "Then start each agent again: an agent that runs keeps its old limit.";
export const CORE_NOT_SAFE: Warning = {
  id: "core-limit",
  level: "warn",
  title: "A crash of Claude can leave its sign-in on your server.",
  text: "When a program crashes, your server gives its memory to the crash reporter. The helper of the agents does not prevent that for Claude. If an agent does not start, or a sign-in is not saved, this can be the reason.",
  todo: `${HOMES_TODO} ${START_AGAIN}`,
};
// The same on a server with one account for all agents (the homes step refuses it), and for a socket.
export const CORE_NOT_SAFE_ONE: Warning = { ...CORE_NOT_SAFE, todo: `As root on your server, add the core limit to the helper's sudoers file, then copy the new helper (deploy/RUNBOOK.md, "Strong protection on a new server"). ${START_AGAIN}` };
export const CORE_NOT_SAFE_SOCKET: Warning = { ...CORE_NOT_SAFE, todo: "As root on your server, change kernel.core_pattern: it starts with \"@\", and no limit of the helper stops that." };

export function warningsOf(s: {
  disks: Disk[];
  memory: Memory | null;
  // For how long the value was over its limit, up to now (history.heldMs).
  held: { cpuMs: number; memoryMs: number; swapMs: number };
  topCpu: Top;
  topMemory: Top;
  // The biggest known place on the disk of the work folder, when it is a real part of the used
  // space (the caller decides). Null: not known, or too small to be the cause.
  topPlace: Top;
  // Most of the used space of that disk is outside the places that the console knows.
  mostOutside?: boolean;
  // The first difference of the agents' homes folder from the layout of the set-up (chief/homes.ts
  // homesLayoutNow). Null or absent: none, or no second account.
  homes?: HomesProblem | null;
}): Warning[] {
  const out: Warning[] = [];
  if (s.homes) {
    out.push({
      id: "homes",
      level: "warn",
      title: "The agents' homes folder needs a set-up step",
      text: `The agents' homes folder is not in the layout of the set-up: ${s.homes.path} (${s.homes.why}).`,
      todo: HOMES_TODO,
    });
  }
  for (const d of s.disks) {
    if (d.percent < DISK_WARN) continue;
    const full = d.percent >= DISK_ERROR;
    const cause = !d.holdsWork ? ""
      : s.mostOutside ? ` Most of the used space is outside the places that ${DISPLAY_NAME} knows.`
      : s.topPlace ? ` The biggest place is ${s.topPlace.name} (${s.topPlace.amount}).` : "";
    out.push({
      id: `disk:${d.path}`,
      level: full ? "error" : "warn",
      title: `${diskName(d.path)} is ${full ? "almost full" : `${percent(d.percent)} full`}`,
      text: `${size(d.free)} of ${size(d.total)} is free.${full ? " When a disk is full, agents and builds fail." : ""}${cause}`,
      todo: d.holdsWork && s.mostOutside
        ? "\"What fills the disk\" shows the places that are known. The rest is from other programs and files on your server."
        : "Delete the agents that you do not need: each agent keeps its own copy of a repo. \"What fills the disk\" shows the biggest places.",
    });
  }
  if (s.memory && s.held.memoryMs >= MEMORY_HELD_MS) {
    out.push({
      id: "memory",
      level: "warn",
      title: `The memory is over ${MEMORY_WARN}% full`,
      text: `It has been so for ${span(s.held.memoryMs / 1000)}: ${size(s.memory.used)} of ${size(s.memory.total)} is in use.${s.topMemory ? ` ${cap(s.topMemory.name)} uses the most (${s.topMemory.amount}).` : ""}`,
      todo: "Stop an agent that you do not need. If this comes back often, your server needs more memory.",
    });
  }
  if (s.memory && s.memory.swapTotal > 0 && s.held.swapMs >= SWAP_HELD_MS) {
    out.push({
      id: "swap",
      level: "warn",
      title: "The server uses its swap heavily",
      text: `${size(s.memory.swapUsed)} of ${size(s.memory.swapTotal)} swap is in use. Swap is memory on the disk: it is slow, so everything on your server gets slower.`,
      todo: "Stop an agent that you do not need. If this comes back often, your server needs more memory.",
    });
  }
  if (s.held.cpuMs >= CPU_HELD_MS) {
    out.push({
      id: "cpu",
      level: "warn",
      title: "The processor is at its limit",
      text: `It has been at 100% for ${span(s.held.cpuMs / 1000)}.${s.topCpu ? ` ${cap(s.topCpu.name)} uses the most (${s.topCpu.amount}).` : ""}`,
      todo: "A build or a test run can do this for a time: then wait. If an agent does not stop, open its thread and stop it.",
    });
  }
  return out;
}

export function levelOf(warnings: Warning[]): Level {
  return warnings.some((w) => w.level === "error") ? "error" : warnings.length ? "warn" : "ok";
}

const cap = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);
