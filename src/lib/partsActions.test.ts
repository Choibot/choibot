// src/lib/partsActions.test.ts — the controller of the action controls of a parts widget (spec
// widget-parts §4): a press opens the confirm, Run arms after 600 ms, one call at a time, the result
// line, the form check before the confirm. A fake clock and a fake send; no React.
import { describe, expect, it } from "vitest";
import { checkParts, type Args, type FormPart } from "../../server/widgets/parts";
import { WIDGET_CHANGED } from "../../server/widgets/partsAction";
import { AGENT_GONE } from "./pages";
import {
  ARM_MS, BUSY_TEXT, confirmText, createActions, DONE_TEXT, errorLine, formArgs, formDefaults, resultOf, RUNNING_TEXT,
  type ActCtx, type Call,
} from "./partsActions";
import { WidgetApiError } from "./widgets";

type Sent = { name: string; args: Args; done: (v: unknown) => void; fail: (e: unknown) => void };

// A controller with a fake clock and a send that waits until the test ends it.
function setup(over: Partial<ActCtx> = {}) {
  let t = 1000;
  const sent: Sent[] = [];
  let afters = 0;
  let changes = 0;
  const ctx: ActCtx = {
    agentName: "sync-watch",
    agentGone: false,
    send: (name, args) => new Promise((done, fail) => { sent.push({ name, args, done, fail }); }),
    after: async () => { afters++; },
    ...over,
  };
  const a = createActions({ ctx, now: () => t, onChange: () => { changes++; } });
  return {
    a, sent, ctx,
    wait: (ms: number) => { t += ms; },
    afters: () => afters,
    changes: () => changes,
  };
}
const RESTART: Call = { key: "0", name: "restart", args: {} };
const DEPLOY: Call = { key: "1", name: "deploy", args: { env: "staging", n: 2 } };
// Lets the awaited send and after() finish.
const settle = () => new Promise((r) => setTimeout(r, 0));

describe("partsActions: a press opens the confirm", () => {
  it("a press sends nothing; the view has the call; the confirm text names the action, the agent and the args", () => {
    const { a, sent } = setup();
    a.press(DEPLOY);
    expect(sent).toHaveLength(0);
    expect(a.view().confirm).toEqual(DEPLOY);
    expect(a.view().armed).toBe(false);
    expect(confirmText(DEPLOY, "sync-watch")).toBe('Run "deploy" by "sync-watch" with env=staging, n=2?');
    expect(confirmText(RESTART, "sync-watch")).toBe('Run "restart" by "sync-watch"?');
  });

  it("each change calls onChange", () => {
    const { a, changes } = setup();
    a.press(RESTART);
    expect(changes()).toBe(1);
    a.cancel();
    expect(changes()).toBe(2);
  });
});

describe("partsActions: Run arms after 600 ms, one call at a time", () => {
  it("run at +599 ms sends nothing; at +600 ms one send with the name and the args; a second run during it sends nothing", async () => {
    expect(ARM_MS).toBe(600);
    const { a, sent, wait } = setup();
    a.press(DEPLOY);
    wait(599);
    expect(a.view().armed).toBe(false);
    await a.run();
    expect(sent).toHaveLength(0);
    expect(a.view().confirm).toEqual(DEPLOY);
    wait(1);
    expect(a.view().armed).toBe(true);
    const first = a.run();
    const second = a.run();
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe("deploy");
    expect(sent[0].args).toEqual({ env: "staging", n: 2 });
    sent[0].done({ text: "Deployed" });
    await Promise.all([first, second]);
    expect(sent).toHaveLength(1);
  });

  it("armMs can be set", async () => {
    let t = 0;
    const sent: string[] = [];
    const a = createActions({
      ctx: { agentName: "x", agentGone: false, send: async (n) => { sent.push(n); }, after: async () => {} },
      now: () => t, onChange: () => {}, armMs: 50,
    });
    a.press(RESTART);
    t = 49;
    await a.run();
    expect(sent).toEqual([]);
    t = 50;
    await a.run();
    expect(sent).toEqual(["restart"]);
  });

  it("armLeft is the time until Run is on, 0 when it is on or when no confirm is open", () => {
    const { a, wait } = setup();
    expect(a.armLeft()).toBe(0);
    a.press(RESTART);
    expect(a.armLeft()).toBe(600);
    wait(250);
    expect(a.armLeft()).toBe(350);
    wait(400);
    expect(a.armLeft()).toBe(0);
  });
});

describe("partsActions: busy", () => {
  it("during the send busy is true, the confirm is closed, the line says Running… and a press does nothing", async () => {
    const { a, sent, wait, afters } = setup();
    a.press(RESTART);
    wait(600);
    const run = a.run();
    expect(a.view().busy).toBe(true);
    expect(a.view().confirm).toBeNull();
    expect(a.view().results["0"]).toEqual({ text: RUNNING_TEXT, tone: "run" });
    expect(RUNNING_TEXT).toBe("Running…");
    a.press(DEPLOY);
    expect(a.view().confirm).toBeNull();
    expect(afters()).toBe(0);
    sent[0].done({ text: "Restarted", tone: "ok" });
    await run;
    expect(a.view().busy).toBe(false);
    expect(afters()).toBe(1);
    expect(a.view().results["0"]).toEqual({ text: "Restarted", tone: "ok" });
  });

  it("after() runs only after a run that worked", async () => {
    const { a, sent, wait, afters } = setup();
    a.press(RESTART);
    wait(600);
    const run = a.run();
    sent[0].fail(new WidgetApiError(500, "boom", {}));
    await run;
    expect(afters()).toBe(0);
    expect(a.view().results["0"]).toEqual({ text: "Failed: boom", tone: "err" });
  });

  it("an after() that fails changes nothing and is not thrown", async () => {
    const { a, sent, wait } = setup({ after: () => Promise.reject(new Error("refresh failed")) });
    a.press(RESTART);
    wait(600);
    const run = a.run();
    sent[0].done(null);
    await expect(run).resolves.toBeUndefined();
    expect(a.view().results["0"]).toEqual({ text: DONE_TEXT, tone: "ok" });
    expect(a.view().busy).toBe(false);
  });

  it("a send that throws at once still ends busy, with the failed line", async () => {
    const { a, wait } = setup({ send: () => { throw new Error("no network"); } });
    a.press(RESTART);
    wait(600);
    await a.run();
    expect(a.view().busy).toBe(false);
    expect(a.view().results["0"]).toEqual({ text: "Failed: no network", tone: "err" });
  });
});

describe("partsActions: the result line", () => {
  it("a result {text, tone} gives that line; the tone defaults to ok", () => {
    expect(resultOf({ text: "Restarted", tone: "ok" })).toEqual({ text: "Restarted", tone: "ok" });
    expect(resultOf({ text: "Queue full", tone: "warn" })).toEqual({ text: "Queue full", tone: "warn" });
    expect(resultOf({ text: "Restarted" })).toEqual({ text: "Restarted", tone: "ok" });
    expect(resultOf({ text: "Restarted", tone: "red" })).toEqual({ text: "Restarted", tone: "ok" });
  });

  it("cuts the text at 120 characters with …, and takes out control and bidi marks", () => {
    const line = resultOf({ text: "x".repeat(200) });
    expect(Array.from(line.text)).toHaveLength(120);
    expect(line.text.endsWith("…")).toBe(true);
    expect(resultOf({ text: "a\u202Eb\u0007c\nd" }).text).toBe("abc d");
  });

  it("no text gives Done", () => {
    for (const v of [undefined, null, 1, "plain", [], {}, { tone: "warn" }, { text: "" }, { text: "   " }, { text: 3 }]) {
      expect(resultOf(v), JSON.stringify(v)).toEqual({ text: DONE_TEXT, tone: "ok" });
    }
    expect(DONE_TEXT).toBe("Done");
  });

  it("429 gives Busy, try again; 409 the deleted-agent text; a failure its first line", () => {
    expect(errorLine(new WidgetApiError(429, "too many actions running", {}))).toEqual({ text: BUSY_TEXT, tone: "warn" });
    expect(BUSY_TEXT).toBe("Busy, try again");
    expect(errorLine(new WidgetApiError(409, AGENT_GONE, { error: AGENT_GONE }))).toEqual({ text: AGENT_GONE, tone: "err" });
    expect(AGENT_GONE).toBe("The agent of this page is deleted.");
    // A 409 of a widget that is no longer a parts widget says so.
    expect(errorLine(new WidgetApiError(409, WIDGET_CHANGED, { error: WIDGET_CHANGED }))).toEqual({ text: "Failed: the widget changed", tone: "err" });
    expect(errorLine(new WidgetApiError(500, "line one\nline two", {}))).toEqual({ text: "Failed: line one", tone: "err" });
    expect(errorLine(new WidgetApiError(400, "not declared", {}))).toEqual({ text: "Failed: not declared", tone: "err" });
    expect(errorLine(new Error("\n\nfirst real line\nmore"))).toEqual({ text: "Failed: first real line", tone: "err" });
    expect(errorLine(new Error(""))).toEqual({ text: "Failed", tone: "err" });
    expect(errorLine("odd")).toEqual({ text: "Failed: odd", tone: "err" });
    expect(errorLine({})).toEqual({ text: "Failed", tone: "err" });
    const long = errorLine(new Error("y".repeat(300)));
    expect(Array.from(long.text)).toHaveLength(120);
    expect(errorLine(new Error("bad\u202Etext")).text).toBe("Failed: badtext");
  });

  it("a run puts its line under its own part; it stays until the next press in that part", async () => {
    const { a, sent, wait } = setup();
    a.press(RESTART);
    wait(600);
    const run = a.run();
    sent[0].done({ text: "Restarted" });
    await run;
    // A press in another part keeps it.
    a.press(DEPLOY);
    expect(a.view().results["0"]).toEqual({ text: "Restarted", tone: "ok" });
    expect(a.view().results["1"]).toBeUndefined();
    a.cancel();
    expect(a.view().results["0"]).toEqual({ text: "Restarted", tone: "ok" });
    // A press in the same part clears it.
    a.press(RESTART);
    expect(a.view().results["0"]).toBeUndefined();
  });

  it("the run of a press gets the last line of its own part only", async () => {
    const { a, sent, wait } = setup();
    a.press(DEPLOY);
    wait(600);
    const run = a.run();
    sent[0].fail(new WidgetApiError(429, "too many actions running", {}));
    await run;
    expect(a.view().results).toEqual({ "1": { text: BUSY_TEXT, tone: "warn" } });
  });
});

describe("partsActions: cancel and a new press", () => {
  it("cancel closes the confirm and sends nothing", async () => {
    const { a, sent, wait } = setup();
    a.press(RESTART);
    wait(600);
    a.cancel();
    expect(a.view().confirm).toBeNull();
    await a.run();
    expect(sent).toHaveLength(0);
  });

  it("a new press replaces an open confirm and arms again", async () => {
    const { a, sent, wait } = setup();
    a.press(RESTART);
    wait(500);
    a.press(DEPLOY);
    expect(a.view().confirm).toEqual(DEPLOY);
    wait(300);
    // 800 ms after the first press, 300 ms after the second: Run is still off.
    expect(a.view().armed).toBe(false);
    await a.run();
    expect(sent).toHaveLength(0);
    wait(300);
    const run = a.run();
    expect(sent.map((s) => s.name)).toEqual(["deploy"]);
    sent[0].done(undefined);
    await run;
  });
});

describe("partsActions: a deleted agent", () => {
  it("agentGone: off is true and a press does nothing", async () => {
    const { a, sent, wait } = setup({ agentGone: true });
    expect(a.view().off).toBe(true);
    a.press(RESTART);
    expect(a.view().confirm).toBeNull();
    wait(600);
    await a.run();
    expect(sent).toHaveLength(0);
  });

  it("reads agentGone at each call: a confirm that is open when the agent goes cannot run", async () => {
    const ctx = { agentName: "x", agentGone: false, sent: 0 };
    let t = 0;
    const a = createActions({
      ctx: { get agentName() { return ctx.agentName; }, get agentGone() { return ctx.agentGone; }, send: async () => { ctx.sent++; }, after: async () => {} },
      now: () => t, onChange: () => {},
    });
    a.press(RESTART);
    ctx.agentGone = true;
    t = 600;
    expect(a.view().off).toBe(true);
    await a.run();
    expect(ctx.sent).toBe(0);
  });

  it("a send that fails with 409 turns every control off at once: the line is the deleted-agent text, a new press opens no confirm", async () => {
    const { a, sent, wait } = setup();
    expect(a.view().off).toBe(false);
    a.press(RESTART);
    wait(600);
    const run = a.run();
    sent[0].fail(new WidgetApiError(409, AGENT_GONE, { error: AGENT_GONE }));
    await run;
    expect(a.view().off).toBe(true);
    expect(a.view().results["0"]).toEqual({ text: AGENT_GONE, tone: "err" });
    a.press(RESTART);
    expect(a.view().confirm).toBeNull();
    a.press(DEPLOY);
    expect(a.view().confirm).toBeNull();
  });

  it("another failure does not turn the controls off", async () => {
    const { a, sent, wait } = setup();
    a.press(RESTART);
    wait(600);
    const run = a.run();
    sent[0].fail(new WidgetApiError(500, "boom", { error: "boom" }));
    await run;
    expect(a.view().off).toBe(false);
    a.press(RESTART);
    expect(a.view().confirm).toEqual(RESTART);
  });
});

describe("partsActions: a form press", () => {
  const checked = checkParts({
    parts: [{
      type: "form", action: "deploy", submit: "Deploy", fields: [
        { name: "env", label: "Environment", kind: "choice", options: ["staging", "prod"] },
        { name: "note", label: "Note", kind: "text" },
        { name: "n", label: "Count", kind: "number", min: 1, max: 5 },
        { name: "dry", label: "Dry run", kind: "switch" },
      ],
    }],
  });
  if (!checked.ok || !checked.parts[0].ok || checked.parts[0].part.type !== "form") throw new Error("fixture");
  const form: FormPart = checked.parts[0].part;

  it("defaults: text empty, choice its first option, switch off, number empty", () => {
    expect(formDefaults(form)).toEqual({ env: "staging", note: "", n: "", dry: false });
  });

  it("formArgs: a number from its text; an empty or bad number is NaN; a choice not in the options takes the first", () => {
    expect(formArgs(form, { env: "prod", note: "hi", n: "3", dry: true })).toEqual({ env: "prod", note: "hi", n: 3, dry: true });
    expect(formArgs(form, { env: "prod", note: "hi", n: "", dry: true }).n).toBeNaN();
    expect(formArgs(form, { env: "prod", note: "hi", n: "  ", dry: true }).n).toBeNaN();
    expect(formArgs(form, { env: "prod", note: "hi", n: "abc", dry: true }).n).toBeNaN();
    expect(formArgs(form, { env: "other", note: "hi", n: "1", dry: true }).env).toBe("staging");
    expect(formArgs(form, {})).toEqual({ env: "staging", note: "", n: Number.NaN, dry: false });
  });

  it("a press with an empty number: the problem is the result line (err), no confirm opens, nothing is sent", async () => {
    const { a, sent, wait } = setup();
    a.pressForm("2", form, formDefaults(form));
    expect(a.view().confirm).toBeNull();
    expect(a.view().results["2"]).toEqual({ text: "Count: not a number", tone: "err" });
    wait(600);
    await a.run();
    expect(sent).toHaveLength(0);
  });

  it("a number over max names the field by its label", () => {
    const { a } = setup();
    a.pressForm("2", form, { ...formDefaults(form), n: "9" });
    expect(a.view().results["2"]).toEqual({ text: "Count: over 5", tone: "err" });
  });

  it("a press with good values opens the confirm with the checked args; Run sends them", async () => {
    const { a, sent, wait } = setup();
    a.press(RESTART);
    a.pressForm("2", form, { env: "prod", note: "two words", n: "2", dry: true });
    const call = a.view().confirm;
    expect(call).toEqual({ key: "2", name: "deploy", args: { env: "prod", note: "two words", n: 2, dry: true } });
    expect(confirmText(call as Call, "sync-watch")).toBe('Run "deploy" by "sync-watch" with env=prod, note="two words", n=2, dry=true?');
    wait(600);
    const run = a.run();
    expect(sent[0].args).toEqual({ env: "prod", note: "two words", n: 2, dry: true });
    sent[0].done({ text: "ok" });
    await run;
  });

  it("the values typed in a form are the args of the call, exactly", async () => {
    const small = checkParts({
      parts: [{
        type: "form", action: "deploy", submit: "Deploy", fields: [
          { name: "env", label: "Environment", kind: "choice", options: ["staging", "prod"] },
          { name: "note", label: "Note", kind: "text" },
          { name: "dry", label: "Dry run", kind: "switch" },
        ],
      }],
    });
    if (!small.ok || !small.parts[0].ok || small.parts[0].part.type !== "form") throw new Error("fixture");
    const { a, sent, wait } = setup();
    a.pressForm("0", small.parts[0].part, { env: "staging", note: "x", dry: true });
    expect(a.view().confirm).toEqual({ key: "0", name: "deploy", args: { env: "staging", note: "x", dry: true } });
    wait(600);
    const run = a.run();
    expect(sent).toHaveLength(1);
    expect(sent[0].name).toBe("deploy");
    expect(sent[0].args).toEqual({ env: "staging", note: "x", dry: true });
    sent[0].done(undefined);
    await run;
  });

  it("a form press with a problem closes another part's open confirm; a later good press clears the problem", () => {
    const { a } = setup();
    a.press(RESTART);
    a.pressForm("2", form, formDefaults(form));
    expect(a.view().confirm).toBeNull();
    a.pressForm("2", form, { ...formDefaults(form), n: "1" });
    expect(a.view().results["2"]).toBeUndefined();
    expect(a.view().confirm?.key).toBe("2");
  });

  it("a form press does nothing while busy or when the agent is deleted", async () => {
    const gone = setup({ agentGone: true });
    gone.a.pressForm("2", form, formDefaults(form));
    expect(gone.a.view().results).toEqual({});
    const { a, sent, wait } = setup();
    a.press(RESTART);
    wait(600);
    const run = a.run();
    a.pressForm("2", form, formDefaults(form));
    expect(a.view().results["2"]).toBeUndefined();
    sent[0].done(null);
    await run;
  });

  it("a form problem with a control mark in a label is drawn clean", () => {
    const bad = { ...form, fields: [{ name: "n", label: "Co\u202Eunt", kind: "number" as const }] };
    const { a } = setup();
    a.pressForm("0", bad, {});
    expect(a.view().results["0"].text).toBe("Count: not a number");
  });
});

describe("partsActions: the confirm text", () => {
  it("a string arg that is not [\\w.-]{1,40} is JSON-quoted; numbers and true/false as they are", () => {
    const text = (args: Args) => confirmText({ key: "0", name: "go", args }, "a");
    expect(text({ env: "staging" })).toBe('Run "go" by "a" with env=staging?');
    expect(text({ v: "1.2.3-rc_1" })).toBe('Run "go" by "a" with v=1.2.3-rc_1?');
    expect(text({ s: "two words" })).toBe('Run "go" by "a" with s="two words"?');
    expect(text({ s: "" })).toBe('Run "go" by "a" with s=""?');
    expect(text({ s: "x".repeat(41) })).toBe(`Run "go" by "a" with s="${"x".repeat(41)}"?`);
    expect(text({ s: 'say "hi", n=1' })).toBe('Run "go" by "a" with s="say \\"hi\\", n=1"?');
    expect(text({ n: -1.5, b: false })).toBe('Run "go" by "a" with n=-1.5, b=false?');
  });

  it("shows a hidden mark in an arg as an escape, so the person sees that it is there", () => {
    const text = confirmText({ key: "0", name: "go", args: { s: "ab\u202Ecd\u200Bx\u0007" } }, "a");
    expect(text).toBe('Run "go" by "a" with s="ab\\u202ecd\\u200bx\\u0007"?');
  });

  it("the agent name is always in quotes, as a text arg: a plain word too", () => {
    expect(confirmText(DEPLOY, "sync-watch")).toBe('Run "deploy" by "sync-watch" with env=staging, n=2?');
    expect(confirmText(RESTART, "x")).toBe('Run "restart" by "x"?');
  });

  it("an agent name with a quote mark stays inside its quotes: the mark is escaped", () => {
    expect(confirmText(RESTART, 'team "blue"')).toBe('Run "restart" by "team \\"blue\\""?');
    expect(confirmText(RESTART, "a\\b")).toBe('Run "restart" by "a\\\\b"?');
  });

  it("the agent name shows hidden marks, odd spaces and quote look-alikes as escapes", () => {
    expect(confirmText(RESTART, "sync\u202E-watch\n")).toBe('Run "restart" by "sync\\u202e-watch\\n"?');
    expect(confirmText(RESTART, "sync\u00A0watch\u201D")).toBe('Run "restart" by "sync\\u00a0watch\\u201d"?');
  });

  it("the agent name keeps the 80-character cap", () => {
    expect(confirmText(RESTART, "n".repeat(80))).toBe(`Run "restart" by "${"n".repeat(80)}"?`);
    expect(confirmText(RESTART, "n".repeat(81))).toBe(`Run "restart" by "${"n".repeat(79)}\u2026"?`);
  });

  it("each bad character of an arg is an escape: odd spaces, quote look-alikes, a soft hyphen, tag characters", () => {
    const text = (s: string) => confirmText({ key: "0", name: "go", args: { s } }, "a");
    expect(text("a\u00A0b\u3000c")).toBe('Run "go" by "a" with s="a\\u00a0b\\u3000c"?');
    expect(text("say \u201Chi\u201D \uFF02x\u02BA")).toBe('Run "go" by "a" with s="say \\u201chi\\u201d \\uff02x\\u02ba"?');
    expect(text("ab\u00ADc\uFE0F")).toBe('Run "go" by "a" with s="ab\\u00adc\\ufe0f"?');
    // A tag character (above U+FFFF) is two escapes: no raw character stays.
    const tagged = text(`x${String.fromCodePoint(0xe0041)}y`);
    expect(tagged).toBe('Run "go" by "a" with s="x\\udb40\\udc41y"?');
    expect(tagged).toMatch(/^[\x20-\x7e]+$/);
    // Normal text stays as it is: the single quote and accents.
    expect(text("Don\u2019t café")).toBe('Run "go" by "a" with s="Don\u2019t café"?');
  });
});
