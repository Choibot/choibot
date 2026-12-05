import { describe, expect, it } from "vitest";
import {
  ABOUT_HOLDS_LINE, ABOUT_MAX, ABOUT_READING, ABOUT_SAVED, JOB_WORDS, LEAD_KINDS, ROLE_CHOICES, STRONG_LINE, aboutEditView, aboutTextError, jobFormView, jobStart,
  jobSubmitError, leadRowView, missingRepoShown, readLeadAbout, saveLeadAbout, startJobLead, type JobForm,
} from "./leadJob";
import { ABOUT_MAX as SERVER_ABOUT_MAX, aboutError } from "../../server/chief/leads/charter";
import { ROLES } from "../../server/chief/leads/roles";

// The words of the job form never name code work (leads with a role).
const DEV_WORDS = /\b(repos?|branch(es)?|pull requests?|PRs?|merge[sd]?|merge-pr|commit|code)\b/i;

const form = (o: Partial<JobForm> = {}): JobForm =>
  ({ strong: false, role: "research", name: "research", about: "", existing: [], busy: false, ...o });

type Call = { url: string; init?: RequestInit };
function fakeFetch(status: number, body: unknown): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

describe("the job form's constants follow the server", () => {
  it("ABOUT_MAX is the server's, and the roles are the server's ids and names", () => {
    expect(ABOUT_MAX).toBe(SERVER_ABOUT_MAX);
    expect(ROLE_CHOICES).toEqual(ROLES.map((r) => ({ id: r.id, name: r.name })));
  });
  it("aboutTextError refuses what the server refuses", () => {
    for (const t of ["", "plain text", "tab\there\nand a new line", "x".repeat(ABOUT_MAX), "x".repeat(ABOUT_MAX + 1), "bell\u0007", "del\u007f", "c1\u0085", "cr\r"]) {
      expect(aboutTextError(t) === null, JSON.stringify(t.slice(0, 12))).toBe(aboutError(t) === null);
    }
  });
});

describe("jobStart", () => {
  it("names the lead after its role, and after the next free name when that is taken", () => {
    expect(jobStart([])).toEqual({ role: "research", name: "research" });
    expect(jobStart(["research"])).toEqual({ role: "research", name: "research-2" });
    expect(jobStart(["research", "research-2"])).toEqual({ role: "research", name: "research-3" });
  });
});

describe("jobFormView: the states of the job form", () => {
  it("with strong protection: one line, no fields, no start", () => {
    expect(jobFormView(form({ strong: true }))).toEqual({ fields: false, line: STRONG_LINE, canStart: false, aboutError: null });
    expect(STRONG_LINE).toBe("Not available with strong protection yet.");
  });
  it("filled in: the fields and a start", () => {
    expect(jobFormView(form())).toEqual({ fields: true, line: null, canStart: true, aboutError: null });
  });
  it("no name, or busy: no start", () => {
    expect(jobFormView(form({ name: "  " })).canStart).toBe(false);
    expect(jobFormView(form({ busy: true })).canStart).toBe(false);
  });
  it("an about text the server refuses: its reason at once, and no start", () => {
    const v = jobFormView(form({ about: "x".repeat(ABOUT_MAX + 1) }));
    expect(v.canStart).toBe(false);
    expect(v.aboutError).toBe(`Use at most ${ABOUT_MAX} characters`);
    expect(jobFormView(form({ about: "a\u0000b" })).aboutError).toBe("Remove the control character");
  });
});

describe("jobSubmitError", () => {
  it("checks the name, the role and the about text before the start", () => {
    expect(jobSubmitError(form())).toBeNull();
    expect(jobSubmitError(form({ name: "" }))).toBe("Type a name for the lead");
    expect(jobSubmitError(form({ name: "Research" }))).toBe("Use lowercase letters, digits and -, max 32, starting with a letter or digit");
    expect(jobSubmitError(form({ existing: ["research"] }))).toBe("That name is in use: pick another name");
    expect(jobSubmitError(form({ role: "nope" }))).toBe("Pick a role");
    expect(jobSubmitError(form({ about: "a\u0001" }))).toBe("Remove the control character");
    expect(jobSubmitError(form({ strong: true }))).toBe(STRONG_LINE);
  });
});

describe("aboutEditView", () => {
  const view = (o: Partial<Parameters<typeof aboutEditView>[0]> = {}) =>
    aboutEditView({ loaded: true, saved: "old", draft: "new", busy: false, ...o });
  it("saves only a loaded, changed and good text", () => {
    expect(view().canSave).toBe(true);
    expect(view({ loaded: false }).canSave).toBe(false);
    expect(view({ draft: "old" }).canSave).toBe(false);
    expect(view({ busy: true }).canSave).toBe(false);
    expect(view({ draft: "x".repeat(ABOUT_MAX + 1) })).toEqual({ canSave: false, error: `Use at most ${ABOUT_MAX} characters`, reading: false });
  });
  it("says it reads the text only while the read runs: a failed read has no reading words and no save", () => {
    expect(view({ loaded: false, saved: "", draft: "" }).reading).toBe(true);
    expect(view({ loaded: false, failed: true, saved: "", draft: "" })).toEqual({ canSave: false, error: null, reading: false });
    expect(view().reading).toBe(false);
    expect(ABOUT_READING).toBe("Reading the text…");
  });
  it("the line after a save", () => {
    expect(ABOUT_HOLDS_LINE).toBe("It holds from the lead's next start.");
    expect(ABOUT_SAVED).toBe("Saved. It holds from the lead's next start.");
  });
});

describe("leadRowView: a lead's row", () => {
  it("a lead with a role: its role's name where a code lead shows its repos, and \"About your work\"", () => {
    expect(leadRowView({ area: "research", repos: [], role: { id: "research", name: "Research" } }))
      .toEqual({ meta: "Research", action: "about", actionLabel: "About your work" });
  });
  it("a code lead: its repos and \"Edit repos\", as today", () => {
    expect(leadRowView({ area: "app", repos: ["app", "web"] })).toEqual({ meta: "app, web", action: "repos", actionLabel: "Edit repos" });
    expect(leadRowView({ area: "app", repos: [] })).toEqual({ meta: "no repos", action: "repos", actionLabel: "Edit repos" });
  });
});

describe("missingRepoShown: the line \"Missing a repo?\" of the leads page", () => {
  const code = { role: null }, job = { role: "research" };
  it("with a lead for code in the list, or with no lead", () => {
    expect(missingRepoShown([code, job], null)).toBe(true);
    expect(missingRepoShown([], null)).toBe(true);
  });
  it("not when each lead has a job", () => {
    expect(missingRepoShown([job], null)).toBe(false);
  });
  it("not while the leads are not read (null): each of them can have a job", () => {
    expect(missingRepoShown(null, null)).toBe(false);
  });
  it("with the new lead form: only for code", () => {
    expect(missingRepoShown([job], "code")).toBe(true);
    expect(missingRepoShown([code], "job")).toBe(false);
    expect(missingRepoShown([], "job")).toBe(false);
  });
  it("not with the \"About your work\" form of a job lead", () => {
    expect(missingRepoShown([code, job], "about")).toBe(false);
  });
});

describe("the job form's words", () => {
  it("have no word of code work", () => {
    for (const w of [...Object.values(JOB_WORDS), LEAD_KINDS.job, STRONG_LINE, ABOUT_HOLDS_LINE, ABOUT_SAVED, ...ROLE_CHOICES.map((r) => r.name)]) {
      expect(w, w).not.toMatch(DEV_WORDS);
    }
    for (const f of [form({ name: "" }), form({ name: "X" }), form({ existing: ["research"] }), form({ role: "x" }), form({ about: "\u0001" })]) {
      expect(jobSubmitError(f)).not.toMatch(DEV_WORDS);
    }
  });
});

describe("the job routes", () => {
  it("startJobLead posts the area, no repos, the role and the about text", async () => {
    const f = fakeFetch(200, { id: "lead-research" });
    expect(await startJobLead("research", "research", "Find prices.", { fetch: f.fetch, storage: null })).toEqual({ ok: true });
    expect(f.calls[0].url).toBe("/api/leads");
    expect(f.calls[0].init?.method).toBe("POST");
    expect(JSON.parse(String(f.calls[0].init?.body))).toEqual({ area: "research", repos: [], role: "research", about: "Find prices." });
  });
  it("startJobLead gives the server's refusal", async () => {
    const f = fakeFetch(409, { error: "a lead with a role needs basic protection on this version" });
    expect(await startJobLead("research", "research", "", { fetch: f.fetch, storage: null }))
      .toEqual({ ok: false, error: "a lead with a role needs basic protection on this version" });
  });
  it("readLeadAbout and saveLeadAbout use the about route of the area", async () => {
    const r = fakeFetch(200, { about: "Find prices." });
    expect(await readLeadAbout("research", { fetch: r.fetch, storage: null })).toEqual({ ok: true, about: "Find prices." });
    expect(r.calls[0].url).toBe("/api/leads/research/about");
    const w = fakeFetch(200, { about: "Compare." });
    expect(await saveLeadAbout("research", "Compare.", { fetch: w.fetch, storage: null })).toEqual({ ok: true });
    expect(w.calls[0].init?.method).toBe("PUT");
    expect(JSON.parse(String(w.calls[0].init?.body))).toEqual({ about: "Compare." });
    const gone = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect(await readLeadAbout("research", { fetch: gone, storage: null })).toEqual({ ok: false, error: "The console did not answer" });
  });
});
