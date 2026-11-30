// src/components/settings/LeadsSettings.test.ts — the states of "New lead → For a job" and of
// "About your work" (leads with a role), drawn as static markup.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ABOUT_MAX, JOB_WORDS, LEAD_KINDS, ROLE_CHOICES, STRONG_LINE, type JobForm } from "../../lib/leadJob";
import { AboutEditForm, JobLeadFields, LeadKindChoice, RemovePanel } from "./LeadsSettings";
import { afterRemoveFailed } from "../../lib/leadRemoval";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const noop = () => {};
const job = (o: Partial<JobForm> = {}): JobForm =>
  ({ strong: false, role: "research", name: "research", about: "", existing: [], busy: false, ...o });
const drawJob = (o: Partial<JobForm> = {}) =>
  renderToStaticMarkup(createElement(JobLeadFields, { f: job(o), onChange: noop, onCancel: noop }));
const drawAbout = (o: Partial<{ loaded: boolean; failed: boolean; saved: string; draft: string; busy: boolean }> = {}) =>
  renderToStaticMarkup(createElement(AboutEditForm, {
    area: "research", v: { loaded: true, saved: "old", draft: "new", busy: false, ...o }, onDraft: noop, onSubmit: noop, onCancel: noop,
  }));
const startOff = (m: string) => new RegExp(`<button type="submit"[^>]*disabled=""[^>]*>(${JOB_WORDS.start}|${JOB_WORDS.starting})</button>`).test(m);
const saveOff = (m: string) => /<button type="submit"[^>]*disabled=""[^>]*>(Save|Saving…)<\/button>/.test(m);

describe("New lead: the first choice", () => {
  it("shows For code and For a job, and marks the picked one", () => {
    const code = renderToStaticMarkup(createElement(LeadKindChoice, { kind: "code", onPick: noop }));
    expect(code).toMatch(new RegExp(`aria-pressed="true"[^>]*>${LEAD_KINDS.code}<`));
    expect(code).toMatch(new RegExp(`aria-pressed="false"[^>]*>${LEAD_KINDS.job}<`));
    const jobKind = renderToStaticMarkup(createElement(LeadKindChoice, { kind: "job", onPick: noop }));
    expect(jobKind).toMatch(new RegExp(`aria-pressed="true"[^>]*>${LEAD_KINDS.job}<`));
  });
});

describe("New lead → For a job", () => {
  it("with strong protection: the one line, no field and no start", () => {
    const m = drawJob({ strong: true });
    expect(m).toContain(STRONG_LINE);
    expect(m).not.toContain("<select");
    expect(m).not.toContain("<textarea");
    expect(m).not.toContain(JOB_WORDS.start);
    expect(m).toContain("Cancel");
  });
  it("with basic protection: role, name, about, the note and Start, and no strong line", () => {
    const m = drawJob();
    expect(m).not.toContain(STRONG_LINE);
    expect(m).toContain("<select");
    for (const r of ROLE_CHOICES) expect(m).toContain(`<option value="${r.id}"`);
    expect(m).toContain('value="research"');
    expect(m).toContain("<textarea");
    for (const w of [JOB_WORDS.role, JOB_WORDS.name, JOB_WORDS.about, JOB_WORDS.aboutHint, JOB_WORDS.note]) expect(m).toContain(w.replace(/'/g, "&#x27;"));
    expect(startOff(m)).toBe(false);
  });
  it("Start is off with no name, or while it starts", () => {
    expect(startOff(drawJob({ name: " " }))).toBe(true);
    const busy = drawJob({ busy: true });
    expect(busy).toContain(JOB_WORDS.starting);
    expect(startOff(busy)).toBe(true);
  });
  it("an about text the server refuses: its reason at once, and Start is off", () => {
    const m = drawJob({ about: "x".repeat(ABOUT_MAX + 1) });
    expect(m).toContain(`Use at most ${ABOUT_MAX} characters`);
    expect(startOff(m)).toBe(true);
  });
});

describe("About your work: the edit of a lead with a role", () => {
  it("while the text loads: no save", () => {
    const m = drawAbout({ loaded: false, saved: "", draft: "" });
    expect(m).toContain("Reading the text…");
    expect(saveOff(m)).toBe(true);
  });
  it("after a failed read: no reading words and no save (the error line and Cancel stay)", () => {
    const m = drawAbout({ loaded: false, failed: true, saved: "", draft: "" });
    expect(m).not.toContain("Reading the text…");
    expect(saveOff(m)).toBe(true);
    expect(m).toContain("Cancel");
  });
  it("a changed text: Save; the same text: no save", () => {
    expect(saveOff(drawAbout())).toBe(false);
    expect(saveOff(drawAbout({ draft: "old" }))).toBe(true);
  });
  it("a refused text: its reason, and no save", () => {
    const m = drawAbout({ draft: "a\u0001b" });
    expect(m).toContain("Remove the control character");
    expect(saveOff(m)).toBe(true);
  });
});

describe("Remove: the panel of one lead", () => {
  const panel = { area: "a-very-long-area-name-for-the-phone", job: false, info: { idle: 0, running: 0, openItems: 0, refusal: null }, error: "", busy: false };
  const draw = (r: typeof panel) => renderToStaticMarkup(createElement(RemovePanel, { r, onConfirm: noop, onCancel: noop }));
  const removeButton = /<button type="submit"[^>]*>Remove the lead<\/button>/;
  it("the confirm: the whole name in a title that wraps, the lines, Remove the lead and Cancel", () => {
    const m = draw(panel);
    expect(m).toMatch(/class="[^"]*panelTitle[^"]*">Remove the lead &quot;a-very-long-area-name-for-the-phone&quot;\?<\/p>/);
    expect(m).not.toMatch(/class="[^"]*rowName/);
    expect(m).toMatch(removeButton);
    expect(m).toContain(">Cancel</button>");
  });
  it("a 409 on Remove the lead: the refusal line and only Cancel", () => {
    const line = "Not now. 1 worker runs. Stop the worker first.";
    const m = draw(afterRemoveFailed(panel, { ok: false, error: line, refused: true }));
    expect(m).toContain(line);
    expect(m).not.toMatch(removeButton);
    expect(m).not.toContain("Remove the lead &quot;");
    expect(m).not.toContain('role="alert"');
    expect(m).toContain(">Cancel</button>");
  });
});
