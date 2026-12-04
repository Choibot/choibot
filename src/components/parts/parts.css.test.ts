// src/components/parts/parts.css.test.ts — static checks of the parts look and of the rule "every agent
// value is a text node": the fold, the layers of a page, the strip box, the number fit and the top line.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const here = new URL("./", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, here), "utf8");
const css = read("parts.module.css").replace(/\/\*[\s\S]*?\*\//g, "");

const NARROW = "@container parts (max-width: 559px)";
const narrowStart = css.indexOf(NARROW);
const wideCss = css.slice(0, narrowStart);
const narrowCss = css.slice(narrowStart);

// Every block of the file: its selector list and its declarations.
const blocks = (from: string = css): { sel: string; body: string }[] => [...from.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), body: m[2] }));
// The declarations of every block whose selector list has this selector, joined. Each block ends with
// ";", so the last declaration of a block (which can have no ";") does not run into the next block.
function rule(sel: string, from: string = css): string {
  return blocks(from).filter((b) => b.sel.split(",").some((x) => x.trim() === sel)).map((b) => `${b.body};`).join("\n");
}
// The value of a declaration. It ends at ";" or at the end of its block.
const decl = (block: string, prop: string): string | undefined => new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+?)\\s*(?:;|$)`).exec(block)?.[1];
const px = (v: string | undefined): number => Number(/^(-?[\d.]+)px$/.exec(v ?? "")?.[1] ?? Number.NaN);

describe("parts code: every agent value is a text node", () => {
  it("has no raw HTML call", () => {
    const files = [
      ...readdirSync(here).filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".test.ts")).map((f) => read(f)),
      read("../../lib/parts.ts"),
      read("../../../server/widgets/parts.ts"),
    ];
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const src of files) {
      expect(src).not.toContain("innerHTML");
      expect(src).not.toContain("dangerouslySetInnerHTML");
    }
  });
});

describe("parts code: every class is in the CSS file", () => {
  // The test run names any class of a CSS module; the app build gives undefined for a class the file
  // does not have. So the names are read from the code here.
  it("uses only classes that parts.module.css has", () => {
    const code = ["PartsView.tsx", "Parts.tsx", "Line.tsx", "Robot.tsx", "Actions.tsx"].map((f) => read(f)).join("\n");
    const used = new Set([...code.matchAll(/\bs\.([A-Za-z_]\w*)/g)].map((m) => m[1]));
    expect(code).toContain("s[`t_${tone}`]");
    for (const tone of ["ok", "warn", "err", "run", "idle"]) used.add(`t_${tone}`);
    expect(used.size).toBeGreaterThan(30);
    const missing = [...used].filter((name) => !new RegExp(`\\.${name}(?![\\w-])`).test(css));
    expect(missing).toEqual([]);
  });
});

// The code of a file with no comments, so a name in a comment is not a tag.
const code = (path: string): string => read(path).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
// Each <inner> element, and whether an <outer> element is around it: the open tag of outer comes
// before it (not "<outer ... />"), the close tag </outer> comes after it, and no </outer> and no
// other <outer is between them.
function enclosed(src: string, outer: string, inner: string): boolean[] {
  const open = `<${outer}[\\s>]`;
  const close = `</${outer}>`;
  return [...src.matchAll(new RegExp(`<${inner}[\\s/>]`, "g"))].map((m) => {
    const at = m.index ?? 0;
    const opens = [...src.slice(0, at).matchAll(new RegExp(open, "g"))];
    const from = opens.at(-1)?.index;
    if (from === undefined) return false;
    const tag = src.slice(from, src.indexOf(">", from) + 1);
    const to = src.indexOf(close, at);
    return !tag.endsWith("/>") && to > at && !src.slice(from, at).includes(close) && !new RegExp(open).test(src.slice(at + 1, to));
  });
}

describe("parts code: an error stays inside its boundary", () => {
  // The repo has no DOM test library, so a test cannot throw inside a real render. The boundary class
  // tests prove what a boundary does; this test proves the code puts each one in place.
  it("PartsView draws each part body inside a PartBoundary", () => {
    const found = enclosed(code("PartsView.tsx"), "PartBoundary", "PartBody");
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.every(Boolean)).toBe(true);
  });
  it("WidgetFrame draws PartsView inside a PartsBoundary, so the other widgets in the strip still draw", () => {
    const found = enclosed(code("../WidgetFrame.tsx"), "PartsBoundary", "PartsView");
    expect(found.length).toBeGreaterThanOrEqual(1);
    expect(found.every(Boolean)).toBe(true);
  });
  it("enclosed says no when the wrapper is not around the element", () => {
    expect(enclosed("<A x={1}>\n  <B y />\n</A>", "A", "B")).toEqual([true]);
    expect(enclosed("<B y />", "A", "B")).toEqual([false]);
    expect(enclosed("<A></A>\n<B />", "A", "B")).toEqual([false]);
    expect(enclosed("<B />\n<A></A>", "A", "B")).toEqual([false]);
    expect(enclosed("<A />\n<B />\n</A>", "A", "B")).toEqual([false]);
    expect(enclosed("<A>\n  <B />\n</A>\n<B />", "A", "B")).toEqual([true, false]);
    expect(enclosed("<A>\n  <A></A>\n  <B />", "A", "B")).toEqual([false]);
    expect(enclosed("<A>\n  <B />\n  <A>\n</A>", "A", "B")).toEqual([false]);
    expect(enclosed("<AB>\n  <B />\n</AB>", "A", "B")).toEqual([false]);
    expect(enclosed("<A>\n  <BC />\n</A>", "A", "B")).toEqual([]);
  });
});

describe("parts look: the grid and the fold", () => {
  it("reads the width of its own container", () => {
    expect(decl(rule(".root"), "container")).toBe("parts / inline-size");
  });

  it("the wide grid: equal columns from the file, a span per cell, no moved part, 1200 px at most", () => {
    const grid = rule(".grid", wideCss);
    expect(decl(grid, "grid-template-columns")).toBe("repeat(var(--cols), minmax(0, 1fr))");
    expect(decl(grid, "align-items")).toBe("stretch");
    expect(decl(grid, "max-width")).toBe("1200px");
    expect(decl(grid, "gap")).toBe("12px");
    expect(decl(rule(".cell", wideCss), "grid-column")).toBe("span var(--span)");
    expect(css).not.toContain("dense");
  });

  it("the fold is at 559 px of the container: two halves, the narrow span", () => {
    expect(css).toContain(NARROW);
    expect(css.split("@container").length - 1).toBe(1);
    expect(decl(rule(".grid", narrowCss), "grid-template-columns")).toBe("repeat(2, minmax(0, 1fr))");
    expect(decl(rule(".cell", narrowCss), "grid-column")).toBe("span var(--nspan)");
  });
});

describe("parts look: the layers of a page and the strip box", () => {
  it("a part has no box: only the stage and the sheet have a fill", () => {
    for (const { sel, body } of blocks().filter((b) => /\.(cell|stats|stat|grid)(?![\w-])/.test(b.sel) && !/\.(label|num|robot)/.test(b.sel))) {
      expect(body, sel).not.toMatch(/(^|[;\s])(background|border|border-radius|box-shadow|outline):/);
    }
    // The room of a part: 16 px and the 1 px line that a card had, so a control keeps its place.
    expect(decl(rule(".page .cell"), "padding")).toBe("17px");
  });

  it("the stage is the page's floor with its light; one sheet stands over it with a round top", () => {
    expect(decl(rule(".page"), "background")).toBe("var(--stage)");
    expect(decl(rule(".page"), "grid-template-rows")).toBe("auto 1fr");
    expect(decl(rule(".stage", wideCss), "background")).toBe("var(--stage-light)");
    const sheet = rule(".sheet", wideCss);
    expect(decl(sheet, "background")).toBe("var(--sheet)");
    expect(decl(sheet, "border-radius")).toBe("var(--round) var(--round) 0 0");
    expect(decl(sheet, "box-shadow")).toBe("var(--sheet-edge)");
    // The stage goes on under the round corners, and gives that room back.
    expect(decl(rule(".stage", wideCss), "margin-bottom")).toBe("calc(var(--round) * -1)");
    expect(decl(rule(".stage", wideCss), "padding")).toMatch(/ var\(--round\)$/);
    // Dark and light have each value of the layers.
    const globals = read("../../app/globals.css");
    for (const name of ["stage", "stage-light", "sheet", "sheet-flat", "sheet-edge", "digits", "line-light", "fill-light", "well", "well-edge"]) {
      expect(globals.match(new RegExp(`--${name}:`, "g")), name).toHaveLength(2);
    }
  });

  it("a page with controls: the same room over the sheet as between two rows, so no control moves", () => {
    expect(decl(rule(".sheet", wideCss), "padding")?.split(" ")[0]).toBe(decl(rule(".grid", wideCss), "gap"));
    expect(decl(rule(".sheet:only-child", wideCss), "padding-top")).toBe("var(--page-parts-top, 0)");
    for (const { sel, body } of blocks().filter((b) => /\.still(?![\w-])/.test(b.sel) && !/robot|snore/.test(b.sel))) {
      expect(body, sel).not.toMatch(/padding|margin|gap|height|width/);
    }
  });

  it("the robot: whole pixels, no pointer, one hop under 1 second, none with reduced motion", () => {
    expect(decl(rule(".robot"), "pointer-events")).toBe("none");
    expect(decl(rule(".robot"), "width")).toBe("calc(var(--px) * 12)");
    for (const sel of [".still .robot", ".roomy .robot"]) expect(decl(rule(sel, wideCss), "--px")).toMatch(/^\dpx$/);
    expect(decl(rule(".robot svg"), "shape-rendering")).toBe("crispEdges");
    expect(Number(/^partsHop (\d+)ms steps\(1\)$/.exec(decl(rule(".hop"), "animation") ?? "")?.[1])).toBeLessThan(1000);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{ \.hop \{ animation: none; \} \}/);
    // Nothing else moves but the dot of a running state.
    expect(css.match(/@keyframes \w+/g)).toEqual(["@keyframes partsHop", "@keyframes partsPulse"]);
    expect(css).not.toMatch(/transition/);
  });

  it("the strip box: space divides the parts, 12 px around", () => {
    const bare = rule(".bare");
    expect(decl(bare, "padding")).toBe("12px");
    for (const prop of ["border", "border-radius"]) expect(decl(bare, prop)).toBeUndefined();
    const grid = rule(".bare .grid");
    expect(decl(grid, "row-gap")).toBe("16px");
    expect(decl(grid, "column-gap")).toBe("20px");
    // Only a page gives a part room of its own.
    const cell = rule(".cell");
    for (const prop of ["background", "border", "border-radius", "padding"]) expect(decl(cell, prop)).toBeUndefined();
  });

  it("lead point 2: a part is as tall as its row, with its content at the top, never centred or stretched", () => {
    const cell = rule(".cell");
    expect(decl(cell, "display")).toBe("flex");
    expect(decl(cell, "flex-direction")).toBe("column");
    expect(decl(cell, "justify-content")).toBe("flex-start");
    for (const sel of [".cell", ".page .cell", ".roomy .cell", ".grid", ".root", ".page", ".stage", ".sheet", ".bare"]) {
      const block = rule(sel);
      expect(block).not.toMatch(/align-items:\s*center/);
      expect(block).not.toMatch(/justify-content:\s*center/);
      expect(block).not.toMatch(/align-self:\s*center/);
      expect(block).not.toMatch(/place-(items|content|self):/);
    }
    // No child of a part grows to fill it.
    expect(css).not.toMatch(/flex-grow/);
    expect(css).not.toMatch(/flex:\s*1/);
    expect(css).not.toMatch(/align-self:\s*stretch/);
  });

  it("lead point 2: no block that names a cell (compound ones too) can change its height or move its content", () => {
    const named = blocks().filter((b) => /\.cell(?![\w-])/.test(b.sel));
    // .cell and .page .cell, wide; .cell and .roomy .cell, narrow.
    expect(named.length).toBeGreaterThanOrEqual(4);
    for (const { sel, body } of named) {
      for (const prop of ["align-self", "height", "min-height", "max-height", "block-size", "place-items", "place-content", "place-self", "align-content"]) {
        expect(decl(body, prop), `${sel} { ${prop} }`).toBeUndefined();
      }
      for (const prop of ["justify-content", "align-items"]) {
        const value = decl(body, prop);
        if (value !== undefined) expect(["flex-start", "stretch"], `${sel} { ${prop} }`).toContain(value);
      }
    }
    // An auto margin moves a box to the middle or to the end of its part.
    expect(css).not.toMatch(/margin[\w-]*:[^;{}]*\bauto\b/);
  });

  it("decl reads a declaration with no ';' at the end of its block, so a 'must not have' check cannot pass falsely", () => {
    expect(decl("color: red", "color")).toBe("red");
    expect(decl("color: red; height: 10px", "height")).toBe("10px");
    expect(decl("color: red;\n  height: 10px\n", "height")).toBe("10px");
    expect(decl("max-height: 10px", "height")).toBeUndefined();
    expect(decl("height: 10px", "max-height")).toBeUndefined();
  });
});

describe("parts look: the top line (lead point 3)", () => {
  it("the label line and the state line share a 20 px line", () => {
    const label = rule(".label");
    const state = rule(".state");
    expect(decl(label, "font-size")).toBe("13px");
    expect(decl(label, "line-height")).toBe("20px");
    expect(decl(label, "color")).toBe("var(--ink-1)");
    expect(decl(state, "font-size")).toBe("14px");
    expect(decl(state, "line-height")).toBe("20px");
    expect(decl(state, "color")).toBe("var(--ink-0)");
  });

  it("the dot is 8 px, in the middle of the 20 px line", () => {
    const dot = rule(".dot");
    expect(decl(dot, "width")).toBe("8px");
    expect(decl(dot, "height")).toBe("8px");
    expect(decl(rule(".stateDot"), "margin")).toBe("6px 0");
    expect(decl(rule(".state"), "align-items")).toBe("flex-start");
  });

  it("nothing moves the first line: only the cell has padding, for a state and for a stat", () => {
    for (const sel of [".label", ".state", ".stateText", ".stats", ".stat", ".single", ".sparked", ".multi"]) {
      const block = rule(sel);
      expect(block).not.toMatch(/padding/);
      expect(block).not.toMatch(/margin/);
      expect(block).not.toMatch(/(^|[;\s])(top|transform|position):/);
    }
  });
});

describe("parts look: the number fit (lead point 1)", () => {
  const num = rule(".num", wideCss);
  const fit = /^clamp\((\d+)px, calc\(100cqi \/ \(var\(--n\) \* ([\d.]+)\)\), var\(--size\)\)$/.exec(decl(num, "font-size") ?? "");

  it("each stat measures itself; the number shrinks to its width, then wraps; the unit wraps under it", () => {
    expect(decl(rule(".stat"), "container-type")).toBe("inline-size");
    const line = rule(".numline");
    expect(decl(line, "display")).toBe("flex");
    expect(decl(line, "flex-wrap")).toBe("wrap");
    expect(decl(line, "align-items")).toBe("baseline");
    expect(decl(line, "column-gap")).toBe("4px");
    expect(decl(num, "font-size")).toBe("clamp(13px, calc(100cqi / (var(--n) * 0.62)), var(--size))");
    expect(decl(num, "overflow-wrap")).toBe("anywhere");
    expect(decl(num, "min-width")).toBe("0");
    expect(decl(num, "font-weight")).toBe("600");
    expect(decl(num, "font-variant-numeric")).toBe("tabular-nums");
    expect(decl(num, "color")).toBe("var(--ink-0)");
    expect(decl(rule(".unit", wideCss), "color")).toBe("var(--ink-1)");
  });

  it("a number, a stat and a part are never cut", () => {
    for (const sel of [".num", ".digits", ".still .digits", ".unit", ".numline", ".stat", ".stats", ".single", ".sparked", ".multi", ".label", ".cell", ".page .cell", ".stage", ".sheet"]) {
      const block = rule(sel);
      expect(block).not.toMatch(/text-overflow/);
      expect(block).not.toMatch(/overflow(-x|-y)?:\s*(hidden|clip)/);
      expect(block).not.toMatch(/white-space:\s*nowrap/);
      expect(block).not.toMatch(/line-clamp/);
    }
    expect(css).not.toContain("text-overflow");
    expect(css).not.toMatch(/overflow(-x|-y)?:\s*(hidden|clip)/);
  });

  it("a label wraps, with no clamp", () => {
    const label = rule(".label");
    expect(decl(label, "overflow-wrap")).toBe("anywhere");
    expect(label).not.toContain("clamp");
  });

  it("the sizes: 28, 32 with a spark, 24 for 2 to 4; narrow 24, 28, 24", () => {
    expect(decl(rule(".multi", wideCss), "--size")).toBe("24px");
    expect(decl(rule(".stats", wideCss), "--size")).toBeUndefined();
    expect(decl(rule(".single", wideCss), "--size")).toBe("28px");
    expect(decl(rule(".sparked", wideCss), "--size")).toBe("32px");
    expect(decl(rule(".unit", wideCss), "font-size")).toBe("15px");
    expect(decl(rule(".single", narrowCss), "--size")).toBe("24px");
    expect(decl(rule(".sparked", narrowCss), "--size")).toBe("28px");
    expect(rule(".multi", narrowCss)).toBe("");
    expect(rule(".stats", narrowCss)).toBe("");
  });

  it("the digits: larger than their line on a still page, with the unit in the same line; one very large number on another page", () => {
    // line-height 0: the line of .num gives the height, so larger digits move nothing.
    const digits = rule(".digits", wideCss);
    expect(decl(digits, "line-height")).toBe("0");
    expect(decl(digits, "background")).toBe("var(--digits)");
    expect(decl(digits, "background-clip")).toBe("text");
    // The padding for the last digit takes no width.
    expect(decl(digits, "margin-right")).toBe(`-${decl(digits, "padding-right")}`);
    // High contrast colours: no gradient, so the number is there.
    expect(css).toMatch(/@media \(forced-colors: active\) \{ \.digits \{ background: none; color: inherit; \} \}/);
    // Never smaller than the line, and with the factor of the line.
    expect(decl(rule(".still .digits", wideCss), "font-size")).toBe(`max(1em, min(var(--big), calc((100cqi - var(--u) * 9.6px) / (var(--n) * ${perChar}))))`);
    for (const [sel, wide, narrow] of [[".single", 40, 34], [".sparked", 44, 40], [".multi", 34, undefined]] as const) {
      expect(px(decl(rule(sel, wideCss), "--big")), sel).toBe(wide);
      if (narrow) expect(px(decl(rule(sel, narrowCss), "--big")), sel).toBe(narrow);
    }
    expect(decl(rule(".roomy .hero .stat:first-child", wideCss), "--size")).toBe("104px");
    expect(decl(rule(".roomy .hero .stat:first-child", narrowCss), "--size")).toBe("76px");
    expect(decl(rule(".roomy .stats", wideCss), "--size")).toBe("36px");
    expect(decl(rule(".roomy .stats", narrowCss), "--size")).toBe("30px");
  });

  // The three tests below are model checks, not proof: they compute the rule with its own factor (one
  // character = 0.62 of the font size). The proof that no digit is cut is the measure in a browser.
  // The size the rule gives a number of n characters in a box of this width, and the width of that number.
  const floor = Number(fit?.[1]);
  const perChar = Number(fit?.[2]);
  const sizeAt = (width: number, n: number, max: number): number => Math.min(max, Math.max(floor, width / (n * perChar)));
  const N = "123,456,789,012".length;

  it("model: 12 digits in a half-row part at 390 px keep on one line, at 13 px or more", () => {
    expect(fit).not.toBeNull();
    // 390 px screen, 12 px each side, a 12 px gap, two parts; each has 17 px of room.
    const inner = (390 - 2 * 12 - px(decl(rule(".grid", wideCss), "gap"))) / 2 - 2 * px(decl(rule(".page .cell"), "padding"));
    expect(inner).toBe(143);
    const size = sizeAt(inner, N, px(decl(rule(".single", narrowCss), "--size")));
    expect(size).toBeGreaterThanOrEqual(13);
    expect(size).toBeLessThan(24);
    expect(N * perChar * size).toBeLessThanOrEqual(inner + 1e-9);
  });

  it("model: 4 stats in a span-1 part of 4 columns go 2 by 2, and 12 digits keep on one line", () => {
    const stats = rule(".stats", wideCss);
    expect(decl(stats, "display")).toBe("grid");
    // 112 px at least for a column, but never more than the part: a column wider than its part would
    // carry its number out of it.
    const cols = /^repeat\(auto-fit, minmax\(min\((\d+)px, 100%\), 1fr\)\)$/.exec(decl(stats, "grid-template-columns") ?? "");
    expect(cols?.[1]).toBe("112");
    const gap = px(decl(stats, "gap"));
    expect(gap).toBe(12);
    // 1200 px, 4 columns, 12 px gaps; 17 px of room.
    const inner = (1200 - 3 * 12) / 4 - 2 * 17;
    expect(inner).toBe(257);
    const perRow = Math.floor((inner + gap) / (112 + gap));
    expect(perRow).toBe(2);
    const item = (inner - gap * (perRow - 1)) / perRow;
    const size = sizeAt(item, N, 24);
    expect(size).toBeGreaterThanOrEqual(13);
    expect(N * perChar * size).toBeLessThanOrEqual(item + 1e-9);
    // No box per item: a stat has no fill and no border.
    for (const prop of ["background", "border", "border-radius"]) expect(decl(rule(".stat"), prop)).toBeUndefined();
  });

  it("model: a number too long for the 13 px floor stays at 13 px (it then wraps inside its box)", () => {
    expect(floor).toBe(13);
    expect(sizeAt(100, 80, 24)).toBe(13);
  });
});

describe("parts look: a narrow part (under 112 px inside) keeps its text inside", () => {
  it("the unit wraps: it can break anywhere and can be narrower than its text", () => {
    const unit = rule(".unit", wideCss);
    expect(decl(unit, "overflow-wrap")).toBe("anywhere");
    expect(decl(unit, "min-width")).toBe("0");
  });

  it("the scale of a line wraps: no nowrap, and its column takes half of the part at most", () => {
    const scale = rule(".scale", wideCss);
    expect(decl(scale, "white-space")).toBeUndefined();
    expect(decl(scale, "overflow-wrap")).toBe("anywhere");
    expect(decl(scale, "min-width")).toBe("0");
    expect(decl(rule(".line", wideCss), "grid-template-columns")).toBe("minmax(0, 1fr) fit-content(50%)");
  });

  it("the line holds the overflow of its scale: the padding of the line equals the negative margin of the scale", () => {
    for (const kind of ["spark", "chart"]) {
      const margin = decl(rule(`.${kind} .scale`, wideCss), "margin");
      const lift = px(margin?.split(/\s+/)[0]);
      expect(lift).toBeLessThan(0);
      expect(decl(rule(`.line.${kind}`, wideCss), "padding")).toBe(`${-lift}px 0`);
      expect(margin).toBe(`${lift}px 0`);
    }
    // The narrow block does not take the padding away.
    expect(decl(rule(".line.spark", narrowCss), "padding")).toBeUndefined();
    expect(decl(rule(".line.chart", narrowCss), "padding")).toBeUndefined();
  });

  it("the times under a chart wrap", () => {
    const times = rule(".times", wideCss);
    expect(decl(times, "flex-wrap")).toBe("wrap");
    expect(decl(times, "min-width")).toBe("0");
  });

  it("only table cells (right cells, short text cells and a sideways table) and Run · Cancel keep on one line, and a too-wide table scrolls in its part", () => {
    const nowrap = blocks().filter((b) => /white-space/.test(b.body)).map((b) => b.sel);
    expect(nowrap).toEqual([".table .right", ".table .keep", ".runCancel", ".wide th, .wide td"]);
    // A short text cell keeps its line and takes no extra width: the long text column has it.
    expect(decl(rule(".table .keep", wideCss), "white-space")).toBe("nowrap");
    expect(decl(rule(".table .keep", wideCss), "width")).toBeUndefined();
    expect(decl(rule(".tableWrap", wideCss), "overflow-x")).toBe("auto");
    // A right cell fits its values; the text columns take the extra width.
    expect(decl(rule(".table .right", wideCss), "width")).toBe("1%");
  });
});

describe("parts look: the owner's rules", () => {
  it("no text under 13 px", () => {
    // The digits of a still page are as large as their line or larger (the test above), and the line is checked here.
    const digits = decl(rule(".still .digits"), "font-size");
    expect(digits).toMatch(/^max\(1em, /);
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim()).filter((size) => size !== digits);
    expect(sizes.length).toBeGreaterThan(5);
    for (const size of sizes) {
      const first = /(\d+(?:\.\d+)?)px/.exec(size);
      expect(first, size).not.toBeNull();
      expect(Number(first?.[1]), size).toBeGreaterThanOrEqual(13);
      expect(size).not.toMatch(/\d(em|rem|%)/);
    }
    for (const m of css.matchAll(/--size:\s*(\d+)px/g)) expect(Number(m[1])).toBeGreaterThanOrEqual(13);
    expect(css).not.toMatch(/font:\s/);
  });

  it("numbers are tabular in every part", () => {
    expect(decl(rule(".root"), "font-variant-numeric")).toBe("tabular-nums");
  });

  it("only the console tokens colour a part; a tone colours a dot only", () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(|\bhsla?\(/);
    const allowed = new Set(["--bg-0", "--bg-1", "--bg-2", "--bg-3", "--line", "--line-2", "--ink-0", "--ink-1", "--ink-2", "--radius", "--radius-sm", "--ok", "--warn", "--err", "--run", "--idle", "--cols", "--span", "--nspan", "--n", "--size", "--part-bg",
      "--stage", "--stage-light", "--sheet", "--sheet-flat", "--sheet-edge", "--digits", "--line-light", "--fill-light", "--well", "--well-edge",
      "--page-parts-top", "--page-parts-side", "--page-parts-bottom", "--round", "--px", "--big", "--u", "--k"]);
    for (const m of css.matchAll(/var\((--[a-z0-9-]+)/g)) expect(allowed.has(m[1]), m[1]).toBe(true);
    for (const tone of ["ok", "warn", "err", "run", "idle"]) {
      const uses = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => m[2].includes(`var(--${tone})`));
      expect(uses.map((m) => m[1].trim())).toEqual([`.t_${tone}`]);
      expect(decl(uses[0][2], "background")).toBe(`var(--${tone})`);
    }
  });

  it("the line: 2 px in the ink colour, with its light and its area; 48 and 140 px high, 40 and 110 narrow", () => {
    const path = rule(".plot path");
    expect(decl(path, "stroke")).toBe("var(--ink-0)");
    expect(decl(path, "stroke-width")).toBe("2px");
    expect(decl(path, "fill")).toBe("none");
    expect(decl(rule(".plot .fill path"), "fill")).toBe("var(--ink-0)");
    expect(decl(rule(".plot .fill path"), "stroke")).toBe("none");
    expect(decl(rule(".plot .fill"), "opacity")).toBe("var(--fill-light)");
    expect(decl(rule(".plot .glow"), "opacity")).toBe("var(--line-light)");
    // The area is FOOT (Line.tsx) higher than the plot: one scale for the line and its area.
    const foot = Number(/const FOOT = (\d+);/.exec(read("Line.tsx"))?.[1]);
    expect(decl(rule(".plot .fill"), "height")).toBe(`calc(${100 + foot}% + 28px)`);
    // A page with no controls has room for a higher chart.
    expect(decl(rule(".roomy .chart .plot", wideCss), "height")).toBe("180px");
    expect(decl(rule(".roomy .stage .chart .plot", wideCss), "height")).toBe("260px");
    expect(decl(rule(".roomy .chart .plot", narrowCss), "height")).toBe("160px");
    expect(decl(rule(".roomy .stage .chart .plot", narrowCss), "height")).toBe("200px");
    expect(decl(rule(".spark .plot", wideCss), "height")).toBe("48px");
    expect(decl(rule(".chart .plot", wideCss), "height")).toBe("140px");
    expect(decl(rule(".spark .plot", narrowCss), "height")).toBe("40px");
    expect(decl(rule(".chart .plot", narrowCss), "height")).toBe("110px");
    const scale = rule(".scale");
    expect(decl(scale, "font-size")).toBe("13px");
    expect(decl(scale, "color")).toBe("var(--ink-1)");
  });

  it("bars: the last one has the full light; the bar of a table cell lies in its groove", () => {
    expect(decl(rule(".bar"), "background")).toBe("color-mix(in srgb, var(--ink-0) 30%, transparent)");
    expect(decl(rule(".bar.now"), "background")).toBe("var(--ink-0)");
    expect(decl(rule(".groove"), "background")).toBe("var(--well)");
    for (const part of [wideCss, narrowCss]) {
      const [height, pad] = ["height", "padding"].map((p) => px(decl(rule(".groove", part), p)));
      expect(px(decl(rule(".groove i", part), "height"))).toBe(height - 2 * pad);
    }
    // Narrow: one column, the bar under its number.
    expect(decl(rule(".barValue", narrowCss), "grid-template-columns")).toBe("minmax(40px, 1fr)");
    expect(decl(rule(".groove", narrowCss), "order")).toBe("1");
  });

  it("a table: 38 px rows with a hairline; narrow with over 3 columns it scrolls, the first column stays", () => {
    const td = rule(".table td", wideCss);
    expect(decl(td, "height")).toBe("38px");
    expect(decl(td, "border-bottom")).toBe("1px solid var(--line)");
    const th = rule(".table th", wideCss);
    expect(decl(th, "font-size")).toBe("13px");
    expect(decl(th, "color")).toBe("var(--ink-2)");
    expect(decl(rule(".table .right"), "text-align")).toBe("right");
    expect(rule(".wide", wideCss)).toBe("");
    expect(decl(rule(".wide", narrowCss), "overflow-x")).toBe("auto");
    const first = rule(".wide td:first-child", narrowCss);
    expect(decl(first, "position")).toBe("sticky");
    expect(decl(first, "left")).toBe("0");
    expect(decl(first, "background")).toBe("var(--part-bg)");
    // --part-bg is the one plain colour behind the part: the sheet has no gradient when it is narrow.
    expect(decl(rule(".sheet", wideCss), "--part-bg")).toBe("var(--sheet-flat)");
    expect(decl(rule(".sheet", narrowCss), "background")).toBe("var(--sheet-flat)");
    expect(decl(rule(".page"), "--part-bg")).toBe("var(--stage)");
    expect(decl(rule(".bare"), "--part-bg")).toBe("var(--bg-0)");
  });

  it("text: a title is 16 px / 500, a body 14 px; the fixed lines are 13 px in the quiet ink", () => {
    expect(decl(rule(".textTitle"), "font-size")).toBe("16px");
    expect(decl(rule(".textTitle"), "font-weight")).toBe("500");
    expect(decl(rule(".textBody"), "font-size")).toBe("14px");
    expect(decl(rule(".note"), "font-size")).toBe("13px");
    expect(decl(rule(".note"), "color")).toBe("var(--ink-2)");
    expect(decl(rule(".addr"), "color")).toBe("var(--ink-2)");
  });
});

describe("parts look: the action controls", () => {
  it("an agent button has the console's secondary look, never the inverted primary", () => {
    const btn = rule(".btn");
    expect(decl(btn, "padding")).toBe("4px 10px");
    expect(decl(btn, "border-radius")).toBe("var(--radius-sm)");
    expect(decl(btn, "border")).toBe("1px solid var(--line-2)");
    expect(decl(btn, "background")).toBe("var(--bg-2)");
    expect(decl(btn, "color")).toBe("var(--ink-0)");
    expect(decl(btn, "font-size")).toBe("13px");
  });

  it("acts, Run and Cancel are quiet links: no fill, no border, underlined", () => {
    const act = rule(".act");
    expect(decl(act, "background")).toBe("none");
    expect(decl(act, "border")).toBe("0");
    expect(decl(act, "text-decoration")).toBe("underline");
    expect(decl(act, "color")).toBe("var(--ink-1)");
    expect(decl(rule(".go"), "color")).toBe("var(--ink-0)");
  });

  it("the result line: a tone dot and the text in the second ink, 13 px", () => {
    const result = rule(".result");
    expect(decl(result, "color")).toBe("var(--ink-1)");
    expect(decl(result, "font-size")).toBe("13px");
    expect(decl(result, "margin")).toBe("0");
  });

  it("the status element of the result line is always there: empty it takes no space, with a line it is 8 px under the row", () => {
    const box = rule(".ctlBox");
    expect(decl(box, "flex-direction")).toBe("column");
    expect(box).not.toMatch(/gap/);
    expect(decl(rule(".result:not(:empty)"), "margin-top")).toBe("8px");
    for (const prop of ["padding", "border", "min-height", "height"]) expect(decl(rule(".result"), prop)).toBeUndefined();
  });

  it("a control row starts on the left edge and wraps", () => {
    const row = rule(".ctlRow");
    expect(decl(row, "flex-wrap")).toBe("wrap");
    expect(decl(row, "justify-content")).toBeUndefined();
  });

  it("the confirm: the question is its own line and can wrap; Run · Cancel is always the line under it, on the left edge", () => {
    const ask = rule(".ask");
    // The full width of the wrapping row: nothing fits after it at any width, so Run · Cancel goes under it.
    expect(decl(ask, "flex")).toBe("0 0 100%");
    expect(decl(ask, "min-width")).toBe("0");
    expect(decl(ask, "overflow-wrap")).toBe("anywhere");
    expect(ask).not.toMatch(/white-space/);
    for (const prop of ["width", "max-width", "flex-basis", "flex-grow", "flex-shrink"]) expect(decl(ask, prop)).toBeUndefined();
    expect(decl(rule(".ctlRow"), "flex-wrap")).toBe("wrap");
    const group = rule(".runCancel");
    expect(decl(group, "white-space")).toBe("nowrap");
    expect(decl(group, "flex")).toBe("none");
    expect(decl(group, "display")).toBe("flex");
    // On the left edge: no push to the right.
    expect(group).not.toMatch(/flex-wrap|margin|justify-content|order/);
    expect(decl(group, "column-gap")).toBe(decl(rule(".acts"), "column-gap"));
    // No dot after the question.
    expect(rule(".askSep")).toBe("");
  });

  it("a switch field is a checkbox in the console look: no browser look, a hairline box, tokens only", () => {
    const box = rule(".check input");
    expect(decl(box, "appearance")).toBe("none");
    expect(decl(box, "-webkit-appearance")).toBe("none");
    expect(decl(box, "width")).toBe("16px");
    expect(decl(box, "height")).toBe("16px");
    expect(decl(box, "box-sizing")).toBe("border-box");
    expect(decl(box, "border")).toBe("1px solid var(--line-2)");
    expect(decl(box, "background")).toBe("var(--bg-2)");
    // A square box with small corners: --radius-sm (7 px) makes a 16 px box round, the look of a radio.
    expect(decl(box, "border-radius")).toBe("4px");
    expect(px(decl(box, "border-radius")) * 4).toBeLessThanOrEqual(px(decl(box, "width")));
    // (20 - 16) / 2: in the middle of the 20 px first line.
    expect(decl(box, "margin")).toBe("2px 0");
    expect(decl(rule(".check"), "line-height")).toBe("20px");
    expect(css).not.toMatch(/accent-color/);
    const on = rule(".check input:checked");
    expect(decl(on, "background")).toBe("var(--ink-0)");
    expect(decl(on, "border-color")).toBe("var(--ink-0)");
    const mark = rule(".check input:checked::after");
    expect(decl(mark, "content")).toBe('""');
    expect(decl(mark, "border")).toBe("solid var(--bg-1)");
    // Every colour of the switch is a console token; no image.
    const all = blocks().filter((b) => b.sel.split(",").some((x) => x.trim().startsWith(".check input"))).map((b) => b.body).join(";");
    expect(all).not.toMatch(/url\(|#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(|\b(white|black|currentColor)\b/);
    for (const prop of ["border", "border-color", "background", "color", "outline"]) {
      for (const m of all.matchAll(new RegExp(`(?:^|[;\\s])${prop}:\\s*([^;]+)`, "g"))) expect(m[1], prop).toMatch(/var\(--/);
    }
  });

  it("a switch field: off has the console's 0.45 (as the switch of Settings); the focus ring of the other controls", () => {
    const settings = read("../settings/Settings.module.css").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(decl(rule(".switch:disabled", settings), "opacity")).toBe("0.45");
    expect(decl(rule(".check input:disabled"), "opacity")).toBe("0.45");
    expect(decl(rule(".check input:disabled"), "cursor")).toBe("default");
    const ring = rule(".check input:focus-visible");
    expect(decl(ring, "outline")).toBe("1.5px solid var(--ink-2)");
    expect(decl(ring, "outline-offset")).toBe("2px");
    expect(ring).toBe(rule(".btn:focus-visible"));
  });
});
