// src/lib/leadRemoval.ts — the words of "Remove a lead" in Settings → Leads: the confirm lines
// and the lines of a row in the Removed group. The server keeps a removed lead 7 days.
import type { LeadActionResult, RemovalInfo, RemovedLeadRow } from "./leads";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 7;

export const DELETE_FAILED_LINE = "The delete did not finish. The console tries again each hour.";
export const FOLDER_LEFT_LINE = "The folder of this lead stays on the server until the next server image.";

// The lines of the confirm panel. `idle`: the idle workers that close with the lead. `job`: a lead
// with a role (no repos), whose work folder stays.
export function confirmLines(idle: number, job: boolean): string[] {
  const first = idle > 0
    ? `The lead stops. Its ${idle} idle ${idle === 1 ? "worker closes" : "workers close"} with it.`
    : "The lead stops.";
  return [
    first,
    "You can bring it back for 7 days. After that the console deletes it.",
    job ? "Its work folder stays." : "Its repos, branches and pull requests stay. Another lead can take the repos.",
  ];
}

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

// "Removed 3 days ago · deleted in 4 days": whole days of 24 h since the removal.
export function removedLine(removedAt: number, now: number): string {
  const gone = Math.max(0, Math.floor((now - removedAt) / DAY_MS));
  const left = Math.max(0, KEEP_DAYS - gone);
  const age = gone === 0 ? "today" : `${days(gone)} ago`;
  return `Removed ${age} · deleted ${left === 0 ? "today" : `in ${days(left)}`}`;
}

// The lines of a row in the Removed group, and whether "Bring back" is possible. When the folder
// is left (the records are gone), there is nothing to bring back.
export function removedRowLines(
  row: Pick<RemovedLeadRow, "removedAt" | "deleteFailed" | "folderLeft">, now: number,
): { lines: string[]; canBringBack: boolean } {
  if (row.folderLeft) return { lines: [row.deleteFailed ? DELETE_FAILED_LINE : FOLDER_LEFT_LINE], canBringBack: false };
  const lines = [removedLine(row.removedAt, now)];
  if (row.deleteFailed) lines.push(DELETE_FAILED_LINE);
  return { lines, canBringBack: true };
}

// The line after a removal when workers did not close with the lead (a lead in a turn started
// them meanwhile). Null: all closed.
export function workersLeftLine(left: readonly string[] | undefined): string | null {
  if (!left || left.length === 0) return null;
  return left.length === 1
    ? `The lead is removed. The worker ${left[0]} did not close. Close it in the agent list.`
    : `The lead is removed. The workers ${left.join(", ")} did not close. Close them in the agent list.`;
}

// The Remove panel after a removal that did not finish. A refusal of the server (409, e.g. a
// worker started meanwhile) turns the panel into the refusal: its line and only Cancel. Another
// failure keeps the confirm, with the error line under it.
export type RemovePanelState = { info: RemovalInfo | null; error: string; busy: boolean };
export function afterRemoveFailed<P extends RemovePanelState>(p: P, r: Extract<LeadActionResult, { ok: false }>): P {
  if (!r.refused) return { ...p, busy: false, error: r.error };
  return { ...p, busy: false, error: "", info: { idle: 0, running: 0, openItems: 0, ...p.info, refusal: r.error } };
}
