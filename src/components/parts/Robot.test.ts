// src/components/parts/Robot.test.ts — the robot of a parts page: the cells of the widget kit, one hop for a
// new value and none at the first draw, asleep with no data.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HEAD, OPEN, Robot, SHUT, SNORE } from "./Robot";

(globalThis as { React?: unknown }).React = React;
const render = toMarkup as (el: React.ReactElement) => string;
const kit = readFileSync(fileURLToPath(new URL("../../../server/widgets/kit/1/kit.js", import.meta.url)), "utf8");

// Draws the robot with one value and then with the next one. A static render keeps no state, so the value
// changes inside one render, as the second render of a page with a new value.
function after(first: string, next: string, asleep = false): string {
  function Twice() {
    const [watch, setWatch] = React.useState(first);
    if (watch !== next) setWatch(next);
    return Robot({ watch, asleep });
  }
  return render(createElement(Twice));
}

describe("Robot", () => {
  it("has the cells of the kit's robot, on a grid of 12 x 12", () => {
    for (const [name, cells] of Object.entries({ HEAD, OPEN, SHUT, SNORE })) expect(kit, name).toContain(`const ${name} = "${cells}";`);
    const svg = render(createElement(Robot, { watch: "1", asleep: false }));
    expect(svg).toContain(`<svg viewBox="0 0 12 12"><path d="${HEAD}${OPEN}"></path></svg>`);
    expect(svg).toContain('aria-hidden="true"');
  });

  it("hops for a new value; the first draw and the same value have no hop", () => {
    expect(render(createElement(Robot, { watch: "1", asleep: false }))).not.toMatch(/hop/);
    expect(after("1", "1")).not.toMatch(/hop/);
    expect(after("1", "2")).toMatch(/class="[^"]*hop/);
  });

  it("with no data it sleeps, and it does not hop in its sleep", () => {
    const html = render(createElement(Robot, { watch: "", asleep: true }));
    expect(html).toContain(HEAD + SHUT);
    expect(html.split(SNORE)).toHaveLength(3);
    expect(after("1", "", true)).not.toMatch(/hop/);
  });
});
