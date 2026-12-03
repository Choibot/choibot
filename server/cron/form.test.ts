// server/cron/form.test.ts — the form of a task: the name rule and the task definition.
// (The checks of readForm field by field are in api.test.ts, through the routes.)
import { describe, expect, it } from "vitest";
import { NAME_RE as ENGINE_NAME_RE, RESERVED_NAMES as ENGINE_RESERVED, validateSpec } from "../../bin/lib/cronspec.js";
import { DRAFT_SYSTEM, readDraft } from "./draft.js";
import { NAME_RE, RESERVED_NAMES, nameOfTitle, modelWords, nameProblem, readForm, specOfForm, type TaskForm } from "./form.js";

describe("the name of a task", () => {
  it("has the same rule as the engine", () => {
    expect(NAME_RE.source).toBe(ENGINE_NAME_RE.source);
    expect([...RESERVED_NAMES]).toEqual([...ENGINE_RESERVED]);
  });
  it.each([
    ["Morning error digest", "morning-error-digest"], ["  Coûts d'infra — hebdo!  ", "couts-d-infra-hebdo"], ["7 day sweep", "7-day-sweep"],
    ["../../etc/passwd", "etc-passwd"], ["a.timer --now", "a-timer-now"], ["日本語", ""], ["---", ""],
    ["x".repeat(80), "x".repeat(41)], [`${"ab-".repeat(13)}ab-cd`, `${"ab-".repeat(13)}ab`],
  ])("the title %j is the name %j", (title, name) => {
    expect(nameOfTitle(title)).toBe(name);
    if (name) expect(nameProblem(name)).toBeNull();
  });
  it("says why a name is not good", () => {
    expect(nameProblem("")).toBe("Give the task a name with letters or numbers.");
    expect(nameProblem("Bad Name")).not.toBeNull();
    expect(nameProblem("gate")).toBe("This name is taken by your server. Choose another name.");
  });
});

describe("specOfForm", () => {
  const form: TaskForm = { name: "digest", repo: "shop-api", what: "Read the errors.", when: { kind: "days", days: [0], times: ["09:00"] }, zone: "Europe/Paris", tell: "needs" };
  it("makes a definition that the engine takes", () => {
    const spec = specOfForm(form, "/srv/work/shop-api");
    expect(spec).toEqual({ model: null, name: "digest", schedule: "Mon *-*-* 09:00 Europe/Paris", prompt: "Read the errors.", workdir: "/srv/work/shop-api", notify: "on-failure", enabled: true });
    expect(validateSpec(spec, { workdirExists: () => true, now: 1 }).ok).toBe(true);
  });
  it("a form that the reader took always gives a definition that the engine takes", () => {
    const r = readForm({ name: "digest", repo: null, what: "  Do it.\n\nThen report.  ", when: { kind: "hours", every: 12, minute: 0 }, zone: null, tell: "always" }, "new");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const v = validateSpec(specOfForm(r.form, undefined), { workdirExists: () => true, now: 1 });
    expect(v.ok && [v.spec.schedule, v.spec.prompt, v.spec.notify, v.spec.workdir]).toEqual(["*-*-* 0/12:00", "Do it.\n\nThen report.", "always", undefined]);
  });
});

describe("the model of a task", () => {
  const form: TaskForm = { name: "digest", repo: null, what: "Read the errors.", when: { kind: "days", days: [0], times: ["09:00"] }, zone: "Europe/Paris", tell: "needs" };
  const old = { name: "digest", schedule: "Mon *-*-* 09:00 Europe/Paris", prompt: "x", model: "sonnet", effort: "high", account: "work", timeoutMinutes: 45, notify: "on-failure" as const, enabled: true, createdAt: 9 };
  const ok = (spec: ReturnType<typeof specOfForm>) => validateSpec(spec, { workdirExists: () => true, now: 1 }).ok;
  it("a model of the form is the model; the other fields of the old task stay", () => {
    const spec = specOfForm({ ...form, model: "haiku" }, undefined, old);
    expect([spec.model, spec.effort, spec.account, spec.timeoutMinutes]).toEqual(["haiku", "high", "work", 45]);
    expect(ok(spec)).toBe(true);
  });
  it("no model in the form keeps the model of the task (also one that is not in the list)", () => {
    const spec = specOfForm({ ...form, model: undefined }, undefined, { ...old, model: "claude-sonnet-4-5" });
    expect(spec.model).toBe("claude-sonnet-4-5");
    expect(ok(spec)).toBe(true);
  });
  it("null is the default model", () => {
    const spec = specOfForm({ ...form, model: null }, undefined, old);
    expect(spec.model).toBeNull();
    expect(ok(spec)).toBe(true);
  });
  it("reads the model field", () => {
    const read = (b: object, mode: "new" | "change") => readForm({ name: "digest", what: "Do it.", when: { kind: "hours", every: 6, minute: 0 }, tell: "needs", ...b }, mode, "digest");
    const model = (r: ReturnType<typeof readForm>) => (r.ok ? r.form.model : r);
    expect(model(read({}, "new"))).toBeNull();
    expect(model(read({}, "change"))).toBeUndefined();
    expect(model(read({ model: null }, "change"))).toBeNull();
    expect(model(read({ model: "haiku" }, "new"))).toBe("haiku");
    expect(model(read({ model: "Haiku" }, "new"))).toEqual({ ok: false, field: "model", error: "Choose a model of the list." });
  });
  it("says the model in words", () => {
    expect(modelWords(null, "opus")).toBe("Default (Opus)");
    expect(modelWords(undefined, null)).toBe("Default");
    expect(modelWords("haiku", "opus")).toBe("Haiku");
    expect(modelWords("claude-sonnet-4-5", "opus")).toBe("Other (claude-sonnet-4-5)");
  });
});

describe("readDraft", () => {
  it("reads the form of a model's answer, each field checked", () => {
    expect(readDraft('{"title":"# Costs\\u202e report","what":"Line one.\\nLine\\u0000 two.","when":{"kind":"month","day":1,"time":"09:00"},"repo":"web","tell":"always"}', ["web"])).toEqual({
      title: "Costs report", name: "costs-report", what: "Line one.\nLine two.", when: { kind: "month", day: 1, time: "09:00" }, repo: "web", tell: "always", model: null,
    });
  });
  it("reads the model of the answer when it is an alias of the list", () => {
    expect(readDraft('{"title":"Disk check","what":"Check the disk.","model":"haiku"}', [])!.model).toBe("haiku");
    expect(readDraft('{"title":"Disk check","what":"Check the disk.","model":"sonnet"}', [])!.model).toBe("sonnet");
  });
  it.each(["gpt-4", "--x", "HAIKU", 5])("%j is no model: the model is null", (model) => {
    expect(readDraft(JSON.stringify({ title: "Disk check", what: "Check the disk.", model }), [])!.model).toBeNull();
  });
  it("the system prompt tells the model to propose haiku for a simple check", () => {
    expect(DRAFT_SYSTEM).toContain('"model": "haiku"');
  });
  it("the form refuses each control character that validateSpec refuses (CR too), and takes LF and TAB", () => {
    const read = (what: string) => readForm({ name: "digest", what, when: { kind: "hours", every: 6, minute: 0 }, tell: "needs" }, "new");
    for (const what of ["a\rb", "a\r\nb", "x\x1b[0m", "x\x7f", "x\x00", "x\x0by", "x\x0cy"]) {
      expect(read(what), JSON.stringify(what)).toEqual({ ok: false, field: "what", error: "The text has a character that a task cannot have." });
      expect(validateSpec({ name: "digest", schedule: "*-*-* 08:00:00", prompt: what }, { workdirExists: () => true, now: 1 }).ok, JSON.stringify(what)).toBe(false);
    }
    expect(read("line one\n\tline two").ok).toBe(true);
  });
  it("an instruction text cannot start with a dash; a title has a length limit", () => {
    const d = readDraft(`{"title":"${"T".repeat(200)}","what":"--model x do it"}`, [])!;
    expect(d.what).toBe("model x do it");
    expect(d.title!.length).toBeLessThanOrEqual(60);
  });
  it.each(["", "no json", "[1,2]", "{broken", '{"other":1}', '{"title":7,"what":null,"when":"daily"}'])("%j is not the form", (text) => {
    expect(readDraft(text, [])).toBeNull();
  });
});
