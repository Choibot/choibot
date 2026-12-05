// src/lib/leadJob.ts — the pure parts of "Add a lead → For a job" (leads with a role) on the
// Settings page, and its three routes: POST /api/leads with a role, GET and PUT
// /api/leads/:area/about (USER only). The words of the job form name no code work.
import { chiefFetch } from "./chief";
import { actionError, AREA_RE, areaNameFrom, type ActionResult } from "./settings";
// roles.ts has no import: its list reaches the browser as it is (only the id and the name are used).
import { ROLES } from "../../server/chief/leads/roles";

type Deps = Parameters<typeof chiefFetch>[2];

// = server/chief/leads/charter.ts ABOUT_MAX (a node module).
export const ABOUT_MAX = 4000;
// = charter.ts BAD_CHAR: C0 controls other than tab and newline, DEL and the C1 controls.
const BAD_CHAR = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

export const ROLE_CHOICES: { id: string; name: string }[] = ROLES.map((r) => ({ id: r.id, name: r.name }));

// The one line of the job form with strong protection on: a lead with a role cannot run there yet.
export const STRONG_LINE = "Not available with strong protection yet.";
// The one line after a save of "About your work": the lead reads it at its start.
export const ABOUT_HOLDS_LINE = "It holds from the lead's next start.";
export const ABOUT_SAVED = `Saved. ${ABOUT_HOLDS_LINE}`;
// In the empty text box while the about text loads (never after a failed read).
export const ABOUT_READING = "Reading the text…";

// The first choice of "New lead": the code form of today, or the job form (the plan's words).
export const LEAD_KINDS = { code: "For code", job: "For a job" } as const;

// The line "Missing a repo? Add it in Repos." of the leads page: only for a person who gives a lead
// repos. `leads` null: not read (yet). `form`: the open form (a new lead for code or for a job, a
// job lead's "About your work").
export function missingRepoShown(leads: readonly { role?: unknown }[] | null, form: keyof typeof LEAD_KINDS | "about" | null): boolean {
  if (form) return form === "code";
  if (!leads) return false;
  return leads.length === 0 || leads.some((l) => !l.role);
}

// Every word of the job form, in one place (a test checks them).
export const JOB_WORDS = {
  role: "Role",
  name: "Name",
  about: "About your work",
  aboutHint: "What the lead must know: the goal, good sources, what to leave out.",
  note: "The lead starts at once. Its results come to the Queue as documents.",
  start: "Start lead",
  starting: "Starting…",
} as const;

export function aboutTextError(text: string): string | null {
  if (text.length > ABOUT_MAX) return `Use at most ${ABOUT_MAX} characters`;
  if (BAD_CHAR.test(text)) return "Remove the control character";
  return null;
}

// What the job form starts with: the first role, and a name made from its id.
export function jobStart(existing: string[], role: string = ROLE_CHOICES[0].id): { role: string; name: string } {
  return { role, name: areaNameFrom(role, existing) };
}

export type JobForm = { strong: boolean; role: string; name: string; about: string; existing: string[]; busy: boolean };

export function jobFormView(f: JobForm): { fields: boolean; line: string | null; canStart: boolean; aboutError: string | null } {
  if (f.strong) return { fields: false, line: STRONG_LINE, canStart: false, aboutError: null };
  const aboutError = aboutTextError(f.about);
  return { fields: true, line: null, canStart: !f.busy && f.name.trim() !== "" && aboutError === null, aboutError };
}

// Why the job form cannot start, or null (the server checks it all again).
export function jobSubmitError(f: JobForm): string | null {
  if (f.strong) return STRONG_LINE;
  const name = f.name.trim();
  if (!name) return "Type a name for the lead";
  if (!AREA_RE.test(name)) return "Use lowercase letters, digits and -, max 32, starting with a letter or digit";
  if (f.existing.includes(name)) return "That name is in use: pick another name";
  if (!ROLE_CHOICES.some((r) => r.id === f.role)) return "Pick a role";
  return aboutTextError(f.about);
}

// "About your work": Save only for a loaded, changed and good text. `reading` only while the read
// runs: after a failed read the error line and Cancel stay, and a new open reads again.
export function aboutEditView(v: { loaded: boolean; failed?: boolean; saved: string; draft: string; busy: boolean }):
  { canSave: boolean; error: string | null; reading: boolean } {
  const error = aboutTextError(v.draft);
  return { canSave: v.loaded && !v.busy && v.draft !== v.saved && error === null, error, reading: !v.loaded && !v.failed };
}

// A lead's row: a lead with a role shows its role's name where a code lead shows its repos,
// and "About your work" where a code lead has "Edit repos".
export function leadRowView(l: { area: string; repos: string[]; role?: { id: string; name: string } }):
  { meta: string; action: "about" | "repos"; actionLabel: string } {
  if (l.role) return { meta: l.role.name, action: "about", actionLabel: JOB_WORDS.about };
  return { meta: l.repos.length ? l.repos.join(", ") : "no repos", action: "repos", actionLabel: "Edit repos" };
}

const json = (body: unknown): RequestInit => ({ headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const NO_ANSWER = "The console did not answer";

// Start a lead with a role (POST /api/leads: an area with no repos, its role, its about text).
export async function startJobLead(area: string, role: string, about: string, deps?: Deps): Promise<ActionResult> {
  try {
    const res = await chiefFetch("/api/leads", { method: "POST", ...json({ area, repos: [], role, about }) }, deps);
    return res.ok ? { ok: true } : { ok: false, error: await actionError(res, "Starting a lead") };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

export async function readLeadAbout(area: string, deps?: Deps): Promise<{ ok: true; about: string } | { ok: false; error: string }> {
  try {
    const res = await chiefFetch(`/api/leads/${encodeURIComponent(area)}/about`, undefined, deps);
    if (!res.ok) return { ok: false, error: await actionError(res, "Reading the text") };
    const body = (await res.json()) as { about?: unknown };
    return typeof body.about === "string" ? { ok: true, about: body.about } : { ok: false, error: NO_ANSWER };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}

// It holds from the lead's next start: the route does not restart the lead.
export async function saveLeadAbout(area: string, about: string, deps?: Deps): Promise<ActionResult> {
  try {
    const res = await chiefFetch(`/api/leads/${encodeURIComponent(area)}/about`, { method: "PUT", ...json({ about }) }, deps);
    return res.ok ? { ok: true } : { ok: false, error: await actionError(res, "Saving the text") };
  } catch {
    return { ok: false, error: NO_ANSWER };
  }
}
