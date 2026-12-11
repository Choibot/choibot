// server/chief/work/text.ts — the words the console says to a lead: the list for its session (start,
// after a compaction, `work list`) and the one-line notices. Only text that the lead or the user
// wrote, ids, counts, dates and console words go in: never a ticket title, an answer or a worker label.
// A goal name is the user's text.
import { oneLine } from "../../text.js";
import { WORK_KINDS, type Goal, type KindRef, type WorkRow, type WorkView } from "./types.js";

export const DAY_MS = 86_400_000;
export const CONTEXT_ROWS_MAX = 40;
export const CONTEXT_BYTES_MAX = 4096;
// The goals line takes at most this much of the 4096 bytes; the rest is for the rows.
export const GOALS_LINE_MAX = 1024;

const line = (s: string): string => oneLine(s);
const goalText = (g: Pick<Goal, "id" | "name">): string => `${g.id} "${line(g.name)}"`;

// The labels go after the id only when the row has one: a list with no labels stays as it was.
function rowText(r: WorkRow): string {
  const labels = [...(r.kind ? [r.kind] : []), ...(r.goal ? [r.goal] : [])];
  const tag = labels.length ? ` [${labels.join(", ")}]` : "";
  const note = r.note ? ` — ${line(r.note)}` : "";
  const facts = r.facts ? ` · ${r.facts}` : "";
  return `- ${r.id}${tag} ${line(r.title)}${note}${facts}`;
}

// One line with the goals of the user, cut inside GOALS_LINE_MAX; "" with no goal.
function goalsLine(goals: Goal[], cli: string): string {
  if (goals.length === 0) return "";
  const names = goals.map(goalText);
  for (let n = names.length; n > 0; n--) {
    const more = names.length - n;
    const t = `Goals of the user: ${names.slice(0, n).join(", ")}${more > 0 ? ` \u2026 ${more} more: ${cli} work goals` : ""}`;
    if (Buffer.byteLength(t, "utf8") <= GOALS_LINE_MAX) return t;
  }
  return `Goals of the user: \u2026 ${names.length} more: ${cli} work goals`;
}

// o.goals: the goals of the user (one line at the end); none with no goals store.
export function contextText(view: WorkView, o: { cli: string; goals?: Goal[] }): string {
  const head = `Your work list (the console keeps it; \`${o.cli} work list\` shows it again):`;
  type Part = { head: string; rows: string[] };
  const parts: Part[] = [
    { head: "Waits for you:", rows: view.waits.map(rowText) },
    { head: "In work:", rows: view.work.map(rowText) },
    { head: "Next:", rows: view.next.map(rowText) },
    { head: "To sort (answered tickets with no item):", rows: view.sort.map((s) => `- ${s.ticket}`) },
  ];
  const out: string[] = [head];
  const total = parts.reduce((n, p) => n + p.rows.length, 0);
  const doneLine = view.done.length > 0 ? `Done this week: ${view.done.length}` : "";
  const goalLine = goalsLine(o.goals ?? [], o.cli);
  const reserve = (left: number): string => `\u2026 ${left} more: ${o.cli} work list`;
  let used = 0;
  let cut = false;
  // Every trailing line is inside the budget: a row goes in only if the text, with the lines that
  // must follow it, stays inside the limit.
  const size = (lines: string[]): number => Buffer.byteLength(lines.join("\n"), "utf8");
  const trailing = (left: number): string[] =>
    [...(left > 0 ? [reserve(left)] : []), ...(doneLine ? [doneLine] : []), ...(goalLine ? [goalLine] : [])];
  for (const p of parts) {
    if (p.rows.length === 0 || cut) continue;
    for (let k = 0; k < p.rows.length; k++) {
      const r = p.rows[k]!;
      const lead = k === 0 ? [p.head] : [];
      const left = total - used - 1;
      if (used >= CONTEXT_ROWS_MAX || size([...out, ...lead, r, ...trailing(left)]) > CONTEXT_BYTES_MAX) { cut = true; break; }
      out.push(...lead, r);
      used++;
    }
  }
  if (cut) out.push(reserve(total - used));
  if (total === 0) out.push("Nothing is open.");
  if (doneLine) out.push(doneLine);
  if (goalLine) out.push(goalLine);
  return out.join("\n");
}

const days = (n: number): string => `${n} day${n === 1 ? "" : "s"}`;

// A label change of the user: undefined = not changed, null = cleared.
export type LabelChange = { kind?: KindRef | null; goal?: Pick<Goal, "id" | "name"> | null };

export const lines = {
  userAdded: (id: string, title: string): string => `[work] The user added ${id}: "${line(title)}". It is an order.`,
  userChanged: (id: string, title: string): string => `[work] The user changed ${id}: "${line(title)}".`,
  userDropped: (id: string, workers: number): string =>
    `[work] The user dropped ${id}.${workers > 0 ? ` Stop its ${workers === 1 ? "1 worker" : `${workers} workers`}.` : ""}`,
  userBack: (id: string): string => `[work] The user brought back ${id}.`,
  userMadeItem: (id: string, ticket: string): string => `[work] The user made ${id} from ticket ${ticket}.`,
  userLabels: (id: string, c: LabelChange): string => {
    const parts: string[] = [];
    if (c.kind !== undefined) parts.push(c.kind === null ? "no kind" : `kind ${c.kind}`);
    if (c.goal !== undefined) parts.push(c.goal === null ? "no goal" : `goal ${goalText(c.goal)}`);
    return `[work] The user set ${id}: ${parts.join(", ")}.`;
  },
  userOrder: (cli: string): string => `[work] The user changed the order of your list: \`${cli} work list\` shows it.`,
  userTop: (id: string): string => `[work] The user moved ${id} to the top of your list.`,
  labelAsk: (n: number, cli: string): string =>
    `[work] ${n === 1 ? "1 open item has" : `${n} open items have`} no kind. Give each one a kind, and a goal where one fits: `
    + `\`${cli} work set <id>\` with {"kind": "bug", "goal": "g2"} on stdin (kinds: ${WORK_KINDS.join(", ")}; \`${cli} work kinds\` lists the rest; \`${cli} work goals\` lists the goals).`,
  merged: (id: string, pr: number): string => `[work] ${id} is done: pull request #${pr} merged. If work is left, add an item.`,
  late: (itemIds: string[], ticketIds: string[], cli: string): string => {
    const parts: string[] = [];
    if (itemIds.length) parts.push(`No step for ${days(1)}: ${itemIds.join(", ")}.`);
    if (ticketIds.length) parts.push(`To sort for ${days(1)}: ${ticketIds.join(", ")}.`);
    return `[work] ${parts.join(" ")} Move them, or write a note (${cli} work set).`;
  },
};
