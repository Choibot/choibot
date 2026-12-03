// src/components/parts/Actions.test.ts — the action controls of a parts widget drawn in the console
// look (spec widget-parts §4): buttons in the secondary look, state acts as quiet links, the form, the
// inline confirm in place of the control row, and the result line under it. A static draw, no DOM.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { checkParts, type Part } from "../../../server/widgets/parts";
import { AGENT_GONE } from "../../lib/pages";
import type { ActCtx, ActView, Call } from "../../lib/partsActions";
import { backFocus, ButtonsBody, FormBody, NO_UI, type ActUi } from "./Actions";
import { StatePart } from "./Parts";
import { PartsView } from "./PartsView";
import styles from "./parts.module.css";

// Vitest names a class of the CSS module "_<name>_<hash of the file>". The tests read the plain names.
const hash = (styles as Record<string, string>).root.replace(/^_root/, "");
const plain = (html: string): string => (hash === "" || hash === "root" ? html : html.replace(new RegExp(`_([A-Za-z]\\w*?)${hash}\\b`, "g"), "$1"));
const render = (el: React.ReactElement): string => plain((toMarkup as (el: React.ReactElement) => string)(el));
(globalThis as { React?: unknown }).React = React;

const NOW = Date.UTC(2026, 11, 1, 14, 15, 0);
const count = (html: string, piece: string): number => html.split(piece).length - 1;

const ACT: ActCtx = { agentName: "sync-watch", agentGone: false, send: async () => undefined, after: async () => {} };

// The parts, checked by the server rules.
function checked(parts: unknown[]): Part[] {
  const c = checkParts({ parts });
  if (!c.ok) throw new Error(c.problem);
  return c.parts.map((slot) => {
    if (!slot.ok) throw new Error(slot.problem);
    return slot.part;
  });
}
function draw(parts: unknown[], act?: ActCtx): string {
  return render(createElement(PartsView, { parts: checkParts({ parts }), data: {}, history: [], cards: true, now: NOW, act }));
}
// A ui with a given view: the hook is not run.
function ui(view: Partial<ActView> = {}): ActUi {
  return { ...NO_UI, can: true, agentName: "sync-watch", view: { ...NO_UI.view, ...view } };
}

const BUTTONS = { type: "buttons", title: "Service", items: [{ label: "Restart", action: "restart" }, { label: "Deploy", action: "deploy", args: { env: "staging" } }] };
const FORM = {
  type: "form", title: "Deploy", action: "deploy", submit: "Deploy now", fields: [
    { name: "note", label: "Note", kind: "text" },
    { name: "n", label: "Count", kind: "number", min: 1, max: 5 },
    { name: "env", label: "Environment", kind: "choice", options: ["staging", "prod"] },
    { name: "dry", label: "Dry run", kind: "switch" },
  ],
};
const [buttonsPart] = checked([BUTTONS]);
const [formPart] = checked([FORM]);
if (buttonsPart.type !== "buttons" || formPart.type !== "form") throw new Error("fixture");
// The open tags of the buttons of a markup.
const buttons = (html: string): string[] => html.match(/<button[^>]*>/g) ?? [];

describe("Actions: buttons", () => {
  it("draws each item as a secondary button, never the primary look", () => {
    const html = draw([BUTTONS], ACT);
    const tags = buttons(html);
    expect(tags).toHaveLength(2);
    for (const tag of tags) {
      expect(tag).toContain('type="button"');
      expect(tag).toContain('class="btn"');
      expect(tag).not.toContain("disabled");
      expect(tag).not.toMatch(/primary/);
    }
    expect(html).toContain(">Restart</button>");
    expect(html).toContain(">Deploy</button>");
    expect(html).toContain('<div class="label">Service</div>');
  });

  it("with no act, every button is off", () => {
    for (const tag of buttons(draw([BUTTONS]))) expect(tag).toContain("disabled");
  });

  it("with a deleted agent, every button is off and says why in its title; no extra line", () => {
    const html = draw([BUTTONS], { ...ACT, agentGone: true });
    const tags = buttons(html);
    expect(tags).toHaveLength(2);
    for (const tag of tags) {
      expect(tag).toContain("disabled");
      expect(tag).toContain(`title="${AGENT_GONE}"`);
    }
    expect(count(html, AGENT_GONE)).toBe(2);
  });

  it("while a run is in flight, every button is off", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ busy: true }), slot: 0 }));
    for (const tag of buttons(html)) expect(tag).toContain("disabled");
  });

  it("draws an agent label clean: no control or bidi mark", () => {
    const html = draw([{ type: "buttons", items: [{ label: "Re\u200Estart", action: "restart" }] }], ACT);
    expect(html).toContain(">Restart</button>");
  });
});

describe("Actions: state acts", () => {
  it("draws the acts as quiet links in a row under the state line, a dot between them, and no button look", () => {
    const html = draw([{ type: "state", title: "Sync", value: "running", acts: [{ label: "Restart", action: "restart" }, { label: "Stop", action: "stop" }] }], ACT);
    const state = html.indexOf('class="state"');
    const row = html.indexOf('class="ctlRow acts"');
    expect(state).toBeGreaterThan(-1);
    expect(row).toBeGreaterThan(state);
    expect(html).not.toContain('class="btn"');
    expect(html).toContain('<button type="button" class="act">Restart</button><span class="sep" aria-hidden="true">·</span><button type="button" class="act">Stop</button>');
  });

  it("a state with no acts draws no row", () => {
    expect(draw([{ type: "state", value: "ok" }], ACT)).not.toContain("ctlRow");
  });

  it("the acts are off with no act", () => {
    const html = draw([{ type: "state", value: "running", acts: [{ label: "Restart", action: "restart" }] }]);
    expect(html).toContain('<button type="button" class="act" disabled="">Restart</button>');
  });
});

describe("Actions: the form", () => {
  const html = render(createElement(FormBody, { part: formPart, ui: ui(), slot: 3 }));

  it("draws a text field of 200 characters at most, a number with min and max, a choice and a switch", () => {
    expect(html).toMatch(/<input class="input" type="text" maxLength="200"|<input[^>]*type="text"[^>]*maxlength="200"/i);
    const num = /<input[^>]*type="number"[^>]*>/.exec(html)?.[0] ?? "";
    expect(num).toContain('min="1"');
    expect(num).toContain('max="5"');
    expect(html).toMatch(/<select[^>]*>.*<option value="0" selected="">staging<\/option><option value="1">prod<\/option><\/select>/);
    expect(html).toMatch(/<input[^>]*type="checkbox"/);
    expect(html).toContain(">Note</span>");
    expect(html).toContain(">Count</span>");
    expect(html).toContain(">Environment</span>");
    expect(html).toContain("Dry run</label>");
  });

  it("the submit button has the submit label, in the secondary look", () => {
    expect(html).toContain('<button type="submit" class="btn">Deploy now</button>');
  });

  it("the defaults: text empty, number empty, the first option, the switch off", () => {
    expect(html).toMatch(/type="text"[^>]*value=""/);
    expect(html).toMatch(/type="number"[^>]*value=""/);
    expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
  });

  it("every field and the submit are off with no act", () => {
    const off = draw([FORM]);
    for (const tag of off.match(/<(input|select|button)[^>]*>/g) ?? []) expect(tag).toContain("disabled");
  });
});

describe("Actions: the inline confirm", () => {
  const confirm: Call = { key: "0", name: "restart", args: {} };

  it("takes the place of the buttons row: the question, then Run (off before 600 ms) and Cancel", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ confirm, armed: false }), slot: 0 }));
    expect(html).not.toContain('class="btn"');
    expect(html).toContain("Run &quot;restart&quot; by &quot;sync-watch&quot;?");
    const ask = html.indexOf("Run &quot;restart&quot;");
    const run = html.indexOf(">Run</button>");
    const cancel = html.indexOf(">Cancel</button>");
    expect(ask).toBeGreaterThan(-1);
    expect(run).toBeGreaterThan(ask);
    expect(cancel).toBeGreaterThan(run);
    expect(html).toMatch(/<button type="button" class="act go" disabled="">Run<\/button>/);
    expect(html).toMatch(/<button type="button" class="act">Cancel<\/button>/);
  });

  it("every confirm (buttons, state acts, form): the question alone, with no dot after it, then Run · Cancel as one unit", () => {
    const [state] = checked([{ type: "state", value: "up", acts: [{ label: "Restart", action: "restart" }] }]);
    if (state.type !== "state") throw new Error("fixture");
    const formCall: Call = { key: "3", name: "deploy", args: { note: "", n: 2, env: "staging", dry: false } };
    const drawn = [
      render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ confirm, armed: true }), slot: 0 })),
      render(createElement(StatePart, { part: state, ctx: { data: {}, history: [], now: NOW, act: ui({ confirm, armed: true }) }, slot: 0 })),
      render(createElement(FormBody, { part: formPart, ui: ui({ confirm: formCall, armed: true }), slot: 3 })),
    ];
    for (const html of drawn) {
      expect(html).toContain(
        '<span class="runCancel"><button type="button" class="act go">Run</button><span class="sep" aria-hidden="true">·</span><button type="button" class="act">Cancel</button></span>',
      );
      // The question span ends with its "?" and Run · Cancel comes right after it.
      expect(html).toMatch(/<span tabindex="-1" class="ask">Run &quot;[a-z]+&quot; by &quot;sync-watch&quot;[^<]*\?<\/span><span class="runCancel">/);
      expect(html).not.toContain("askSep");
      expect(html).not.toContain("\u2060");
      expect(count(html, "·")).toBe(1);
    }
  });

  it("Run is on when armed", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ confirm, armed: true }), slot: 0 }));
    expect(html).toContain('<button type="button" class="act go">Run</button>');
  });

  it("an open confirm of another part leaves this part's row in place", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ confirm: { ...confirm, key: "4" } }), slot: 0 }));
    expect(count(html, 'class="btn"')).toBe(2);
    expect(html).not.toContain("Cancel");
  });

  it("shows the args, and takes the place of the acts row of a state part, under the state line", () => {
    const [state] = checked([{ type: "state", value: "up", acts: [{ label: "Deploy", action: "deploy", args: { env: "staging", n: 2 } }] }]);
    if (state.type !== "state") throw new Error("fixture");
    const call: Call = { key: "0", name: "deploy", args: { env: "staging", n: 2 } };
    const html = render(createElement(StatePart, { part: state, ctx: { data: {}, history: [], now: NOW, act: ui({ confirm: call }) }, slot: 0 }));
    expect(html).not.toContain(">Deploy</button>");
    expect(html).toContain("Run &quot;deploy&quot; by &quot;sync-watch&quot; with env=staging, n=2?");
    expect(html.indexOf("Run &quot;deploy&quot;")).toBeGreaterThan(html.indexOf('class="state"'));
  });

  it("in a form: the fields are off while it is open, and the confirm takes the place of the submit row", () => {
    const call: Call = { key: "3", name: "deploy", args: { note: "", n: 2, env: "staging", dry: false } };
    const html = render(createElement(FormBody, { part: formPart, ui: ui({ confirm: call }), slot: 3 }));
    for (const tag of html.match(/<(input|select)[^>]*>/g) ?? []) expect(tag).toContain("disabled");
    expect(html).not.toContain("Deploy now");
    expect(html).toContain("Run &quot;deploy&quot; by &quot;sync-watch&quot; with note=&quot;&quot;, n=2, env=staging, dry=false?");
    expect(html).toContain(">Cancel</button>");
    expect(html.indexOf(">Cancel</button>")).toBeLessThan(html.indexOf("</form>"));
  });
});

describe("Actions: the result line", () => {
  it("sits under the control row of its own part: a tone dot and the text", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ results: { "0": { text: "Restarted", tone: "ok" } } }), slot: 0 }));
    const row = html.indexOf('class="ctlRow"');
    const line = html.indexOf('class="result"');
    expect(row).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(row);
    expect(html).toContain('<p class="result" role="status"><i class="dot t_ok resultDot" aria-hidden="true"></i>Restarted</p>');
  });

  it("is not drawn in another part: this part's status element stays empty", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ results: { "1": { text: "Restarted", tone: "ok" } } }), slot: 0 }));
    expect(html).not.toContain("Restarted");
    expect(html).toContain('<p class="result" role="status"></p>');
  });

  it("an action part with no result still has its status element, empty: buttons, state acts and a form", () => {
    const [state] = checked([{ type: "state", value: "up", acts: [{ label: "Restart", action: "restart" }] }]);
    if (state.type !== "state") throw new Error("fixture");
    const all = [
      render(createElement(ButtonsBody, { part: buttonsPart, ui: ui(), slot: 0 })),
      render(createElement(StatePart, { part: state, ctx: { data: {}, history: [], now: NOW, act: ui() }, slot: 1 })),
      render(createElement(FormBody, { part: formPart, ui: ui(), slot: 2 })),
    ];
    for (const html of all) {
      expect(count(html, 'role="status"')).toBe(1);
      expect(html).toContain('<p class="result" role="status"></p>');
    }
    // One per action part in a view, and none in a part with no action.
    expect(count(draw([BUTTONS, FORM, { type: "state", value: "up" }], ACT), 'role="status"')).toBe(2);
  });

  it("the line of a state act sits under the state line of its own part", () => {
    const [state] = checked([{ type: "state", value: "up", acts: [{ label: "Restart", action: "restart" }] }]);
    if (state.type !== "state") throw new Error("fixture");
    const html = render(createElement(StatePart, { part: state, ctx: { data: {}, history: [], now: NOW, act: ui({ results: { "0": { text: "Restarted", tone: "ok" } } }) }, slot: 0 }));
    const line = html.indexOf('class="result"');
    expect(html.indexOf('class="state"')).toBeGreaterThan(-1);
    expect(line).toBeGreaterThan(html.indexOf('class="state"'));
    expect(line).toBeGreaterThan(html.indexOf('class="ctlRow acts"'));
    expect(html).toContain('<p class="result" role="status"><i class="dot t_ok resultDot" aria-hidden="true"></i>Restarted</p>');
  });

  it("sits under the submit row of a form, after the form", () => {
    const html = render(createElement(FormBody, { part: formPart, ui: ui({ results: { "3": { text: "Count: not a number", tone: "err" } } }), slot: 3 }));
    expect(html.indexOf('class="result"')).toBeGreaterThan(html.indexOf("</form>"));
    expect(html).toContain('<i class="dot t_err resultDot" aria-hidden="true"></i>Count: not a number</p>');
  });

  it("Running… while in flight, with the run tone", () => {
    const html = render(createElement(ButtonsBody, { part: buttonsPart, ui: ui({ busy: true, results: { "0": { text: "Running…", tone: "run" } } }), slot: 0 }));
    expect(html).toContain('<i class="dot t_run resultDot" aria-hidden="true"></i>Running…</p>');
  });
});

describe("Actions: the focus after Cancel", () => {
  // A fake element: it counts its focus calls.
  const el = () => {
    const calls: unknown[] = [];
    return { calls, focus: (o?: FocusOptions) => { calls.push(o); } };
  };

  it("goes back to the control that was pressed, once, with no scroll", () => {
    const back = backFocus();
    const [a, b] = [el(), el()];
    let closed = 0;
    back.press(1);
    back.cancel(() => { closed++; });
    expect(closed).toBe(1);
    // The row is drawn again: each control gets its ref.
    back.ref(0)(a);
    back.ref(1)(b);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toEqual([{ preventScroll: true }]);
    // A later draw moves no focus.
    back.ref(1)(b);
    expect(b.calls).toHaveLength(1);
  });

  it("moves no focus with no Cancel (a Run), and a ref of null does nothing", () => {
    const back = backFocus();
    const a = el();
    back.press(0);
    back.ref(0)(null);
    back.ref(0)(a);
    expect(a.calls).toHaveLength(0);
  });

  it("a new press after a Cancel that drew nothing yet takes the place of the old one", () => {
    const back = backFocus();
    const [a, b] = [el(), el()];
    back.press(0);
    back.cancel(() => {});
    back.press(1);
    back.ref(0)(a);
    back.ref(1)(b);
    expect(a.calls).toHaveLength(0);
    expect(b.calls).toHaveLength(0);
  });
});
