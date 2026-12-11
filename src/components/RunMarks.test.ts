// src/components/RunMarks.test.ts — one meaning for one colour: each mark of a running thing (the
// sidebar, the chat head, the lead's badge, the Work page, the chat's live and sub-agent lines, the
// Work tab) is the green of the Work page (--ok), never gray (gray means idle only). A done mark is
// a green ring, so that it differs from a running one.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = (f: string) => readFileSync(new URL(`./${f}`, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rule = (text: string, sel: string): string => {
  // A rule at the start of a line: not the same class inside another selector.
  const at = text.indexOf(`\n${sel} {`);
  expect(at, sel).toBeGreaterThan(-1);
  return text.slice(at, text.indexOf("}", at) + 1);
};

describe("running marks are green", () => {
  const RUN: [string, string][] = [
    ["AgentSidebar.module.css", ".d_run"],
    ["AgentPane.module.css", '.dot[data-tone="run"]'],
    ["LeadAvatar.module.css", ".d_run"],
    ["WorkAll.module.css", '.dot[data-tone="run"]'],
    ["WorkAll.module.css", '.dot[data-tone="run"]::after'],
    ["ThreadView.module.css", ".liveDot"],
    ["ThreadView.module.css", ".runDot"],
  ];
  for (const [f, sel] of RUN) {
    it(`${f} ${sel}: --ok, no --run`, () => {
      const r = rule(css(f), sel);
      expect(r).toContain("background: var(--ok)");
      expect(r).not.toContain("var(--run)");
    });
  }
  it("done marks are green rings in the sidebar, the chat head and the lead's badge", () => {
    expect(rule(css("AgentSidebar.module.css"), ".d_ok")).toContain("border: 1.5px solid var(--ok)");
    expect(rule(css("AgentPane.module.css"), '.dot[data-tone="done"]')).toContain("border: 1.5px solid var(--ok)");
    expect(rule(css("LeadAvatar.module.css"), ".d_ok")).toContain("border: 1.5px solid var(--ok)");
  });
  it("no new colour value: the rules use the console's variables only", () => {
    for (const f of ["AgentSidebar.module.css", "AgentPane.module.css", "LeadAvatar.module.css", "WorkAll.module.css", "ThreadView.module.css"]) {
      for (const sel of RUN.filter(([g]) => g === f).map(([, s]) => s)) expect(rule(css(f), sel), sel).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
    }
  });
});
