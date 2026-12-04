// server/widgets/kit.test.ts — kit 1 (kit/1/kit.css and kit.js): no part acts or loads, each value
// goes in as text, odd data gives a whole drawing, and only a new value moves. Each test runs the
// real file in the stand-in frame of kit.fixtures.ts; how it looks is for a browser.
import { describe, expect, it } from "vitest";
import { KIT_NAMES } from "./kit.js";
import { FakeNode, kitCss, kitFrame, kitJs, type Frame } from "./kit.fixtures.js";

const points = (...values: unknown[]) => values.map((value, i) => ({ label: `Day ${i + 1}`, value }));
// Draws one page. `body` is the code of the page function, so the part gets real frame values.
function show(body: string, data: unknown = {}, opts: Parameters<typeof kitFrame>[0] & { size?: "box" | "large"; page?: string } = {}): Frame {
  const f = kitFrame(opts);
  f.run(`kit.page(({ data, history, state, size, theme, view }) => { ${body} }${opts.page ? `, ${opts.page}` : ""});`);
  f.send({ data, size: opts.size ?? "large" });
  return f;
}
const texts = (f: Frame, sel: string) => f.body.querySelectorAll(sel).map((n) => n.textContent);
const paths = (f: Frame) => f.body.querySelectorAll("path").map((n) => n.getAttribute("d") ?? "");

describe("the source of the kit", () => {
  it("KIT_NAMES holds the names of the kit, all of them", () => {
    expect(Object.keys(kitFrame().kit).sort()).toEqual([...KIT_NAMES].sort());
  });
  const code = kitJs.replace(/^\s*\/\/.*$/gm, "");
  it("no part acts, asks or saves: the kit names none of those calls", () => {
    expect(code.match(/choibot\s*(?:\.|\[)\s*["'\w]+/g)!.map((s) => s.replace(/\W*\.\W*/, ".")).filter((s, i, a) => a.indexOf(s) === i).sort())
      .toEqual(["choibot.data", "choibot.history", "choibot.size", "choibot.state", "choibot.theme"]);
    expect(code).not.toMatch(/\b(?:action|refresh|ask|setState|resize|setAutoRefresh|postMessage|parent)\s*\(/);
    expect(code).not.toMatch(/\bparent\b|\bopener\b|\bnonce\b/i);
  });
  it("it loads nothing, runs no text as code and writes no html", () => {
    expect(code).not.toMatch(/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|import|eval|Function|Worker|Image|localStorage|location|open)\b\s*[(.]/);
    expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|srcdoc|createContextualFragment/i);
    expect(code.match(/https?:\/\/[^"'\s]+/g)).toEqual(["http://www.w3.org/2000/svg"]);
    expect(kitCss).not.toMatch(/https?:|@import|url\(/i);
  });
  it("both files can stand inside their tags", () => {
    for (const s of [kitJs, kitCss]) expect(s).not.toMatch(/<\/(?:script|style)|<!--/i);
  });
  it("what a page can use", () => {
    expect(Object.keys(kitFrame().kit).sort()).toEqual([
      "area", "bars", "columns", "curve", "draw", "el", "empty", "hero", "list", "number", "page", "percent", "river", "robot", "sheet", "stats", "tabs", "version",
    ]);
  });
});

describe("the style", () => {
  const bare = kitCss.replace(/\/\*[\s\S]*?\*\//g, "");
  it("no selector has weight, so any rule of the page wins", () => {
    const rules = bare.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
    const selectors = [...rules.matchAll(/([^{}]+)\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith("@"));
    expect(selectors.length).toBeGreaterThan(80);
    expect(selectors.filter((s) => !/^:where\([^()]*(?:\([^()]*\)[^()]*)*\)(?:::(?:before|after))?$/.test(s))).toEqual(["*, *::before, *::after"]);
  });
  it("no small print: the text is 13 px or more", () => {
    const sizes = [...bare.matchAll(/font(?:-size)?:[^;]*?(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(8);
    expect(Math.min(...sizes)).toBe(13);
  });
  it("one width for the phone, and no motion for a person who wants none", () => {
    expect(new Set(bare.match(/\((?:max|min)-width: [^)]+\)/g))).toEqual(new Set(["(max-width: 760px)"]));
    expect(bare).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ animation: none !important; transition: none !important; \}/);
  });
});

describe("each value goes in as text", () => {
  const BAD = `<img src=x onerror=alert(1)>"'&</script>`;
  it.each([
    ["hero", `return [kit.hero({ label: data, value: 1, note: data, change: { value: 2, label: data } })]`],
    ["hero with its own format", `return [kit.hero({ label: "a", value: 1, format: () => data })]`],
    ["stats", `return [kit.stats([{ label: data, value: 1, note: data, format: () => data }])]`],
    ["tabs", `return [kit.tabs({ name: data, label: data, options: [{ value: data, label: data }] })]`],
    ["area", `return [kit.area({ name: data, second: data, format: () => data, points: [{ label: data, value: 1, second: 1 }, { label: data, value: 3, second: 2 }, { label: data, value: 2, second: 1 }] })]`],
    ["bars", `return [kit.bars({ name: data, format: () => data, points: [{ label: data, value: 1 }, { label: data, value: 2 }] })]`],
    ["river", `return [kit.sheet(kit.river({ label: data, steps: [{ label: data, value: 2 }, { label: data, value: 1 }], format: () => data }))]`],
    ["list", `return [kit.sheet(kit.list({ title: data, rows: [{ label: data, value: 1 }], format: () => data }))]`],
    ["empty", `return kit.empty({ label: data, say: data })`],
    ["draw", `return [kit.draw({ height: 100, label: data }, ({ add }) => add("text", { x: 1 }, data))]`],
    ["el", `return [kit.el("p", { title: data, onclick: data, onerror: () => 1 }, data, [data])]`],
    ["sheet and columns", `return [data, kit.sheet(data, kit.columns(data, [data]))]`],
    ["an error", `throw new Error(data)`],
  ])("%s", (_name, body) => {
    const f = show(body, BAD);
    for (const n of f.body.querySelectorAll(".k-chart")) n.fire("keydown", { key: "ArrowLeft" }); // the tooltip too
    f.settle();
    const html = f.body.html();
    expect(html).toContain("&lt;img");
    expect(f.body.querySelectorAll("img")).toEqual([]);
    expect(f.body.all().flatMap((n) => [...n.attrs.keys()]).filter((k) => /^on/i.test(k))).toEqual([]);
    expect(f.body.querySelectorAll(".k-error")).toHaveLength(_name === "an error" ? 1 : 0);
  });
});

describe("numbers", () => {
  const { number, percent } = kitFrame().kit as unknown as { number(v: unknown, o?: object): string; percent(a: unknown, b?: unknown): string };
  it("12,345; short only when asked", () => {
    expect([0, 999, 12345, -5, 2.345, 12.34, 1234.5].map((v) => number(v))).toEqual(["0", "999", "12,345", "-5", "2.35", "12.3", "1,235"]);
    expect([0.5, 0.256, 0.0042, -0.00123, 1e-20, -1e-20].map((v) => number(v))).toEqual(["0.5", "0.26", "0.0042", "-0.0012", "0", "0"]);
    expect(number(-0.001, { digits: 2 })).toBe("0");
    expect([999999, 1234567, -2e9].map((v) => number(v, { short: 1e6 }))).toEqual(["999,999", "1.2M", "-2B"]);
    expect(number(2.5, { digits: 0 })).toBe("3");
  });
  it("no number in the data is a dash, not 0 and not NaN", () => {
    for (const v of [null, undefined, "", " ", "n/a", NaN, Infinity, true, {}, []]) expect(number(v), String(v)).toBe("–");
    expect(number("42")).toBe("42");
  });
  it("percent: a share, or a part of a whole; a whole of 0 has none", () => {
    expect([percent(0.256), percent(1, 4), percent(1, 0), percent(null, 4)]).toEqual(["26%", "25%", "–", "–"]);
  });
  it("the box shows a large number short; the page shows all of it", () => {
    const body = `return [kit.hero({ label: "Events", value: data })]`;
    const box = show(body, 1234567890, { size: "box" }), page = show(body, 1234567890);
    box.settle();
    page.settle();
    expect(texts(box, ".k-number")).toEqual(["1.2B"]);
    expect(texts(page, ".k-number")).toEqual(["1,234,567,890"]);
  });
});

describe("odd data gives a whole drawing", () => {
  const CASES: [string, unknown[]][] = [
    ["no points", []], ["one point", points(7)], ["one point of zero", points(0)], ["all zeros", points(0, 0, 0)], ["gaps", points(null, 3, "x", 6, undefined)],
    ["no number at all", points(null, "x")], ["below zero", points(3, -2, 4, -5)], ["only below zero", points(-3, -2)], ["the same value", points(4, 4, 4)],
    ["very large", points(1e15, 2e15)], ["very small", points(1e-9, 2e-9)], ["many", points(...Array.from({ length: 400 }, (_v, i) => i % 9))], ["texts", points("3", "4")],
  ];
  for (const kind of ["area", "bars"]) for (const size of ["large", "box"] as const) {
    it.each(CASES)(`${kind} (${size}): %s`, (_name, p) => {
      const f = show(`return [kit.hero({ label: "a", value: 1 }), kit.${kind}({ name: "a", points: data, lit: 2 })]`, p, { size });
      f.settle();
      expect(f.body.querySelectorAll(".k-error")).toEqual([]);
      expect(f.body.html()).not.toMatch(/NaN|Infinity|undefined/);
      expect(f.body.querySelectorAll("svg").length).toBeGreaterThan(0);
    });
  }
  it("numbers only in the second value", () => {
    const f = show(`return [kit.area({ name: "a", second: "b", points: data })]`, [{ label: "a", value: null, second: 3 }, { label: "b", value: null, second: 4 }]);
    expect(f.body.querySelectorAll(".k-error")).toEqual([]);
    expect(f.body.querySelector(".k-chart")!.getAttribute("aria-label")).toBe("a: no data yet.");
  });
  it.each(["area", "bars"])("%s under zero: the colour is full at the lowest value too, not only over zero", (kind) => {
    const stops = (p: unknown) => {
      const g = show(`return [kit.${kind}({ name: "a", points: data })]`, p).body.querySelectorAll("linearGradient")[0];
      return { to: Number(g.getAttribute("y2")), stops: g.children.map((s) => [Number(s.getAttribute("offset")), s.getAttribute("stop-color")]) };
    };
    const over = stops(points(3, 9)), mixed = stops(points(6, -3)), under = stops(points(-3, -9));
    const full = over.stops[0][1], weak = over.stops[1][1];
    expect(over.stops).toEqual([[0, full], [1, weak]]);
    expect(mixed.stops).toEqual([[0, full], [expect.closeTo(2 / 3, 2), weak], [1, full]]);
    expect(under.stops[2]).toEqual([1, full]);
    expect(under.to).toBeGreaterThan(Number(show(`return [kit.${kind}({ name: "a", points: data })]`, points(-3, -9)).body.querySelectorAll("linearGradient")[0].getAttribute("y1")) + 50);
  });
  it("the river, the list, the stats and the switch", () => {
    for (const rows of [[], points(null), points(0, 0), points(5, null, 0, 9, -3, "x")]) {
      const f = show(`return [kit.tabs({ name: "t", options: [] }), kit.sheet(kit.river({ steps: data }), kit.list({ title: "a", rows: data }), kit.stats(data))]`, rows);
      f.settle();
      expect(f.body.querySelectorAll(".k-error")).toEqual([]);
      expect(f.body.html()).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
  it("a hero with no number shows a dash and does not count", () => {
    const f = show(`return [kit.hero({ label: "a", value: null })]`);
    expect(f.moving()).toBe(0);
    expect(texts(f, ".k-number")).toEqual(["–"]);
  });
  it("a number wider than its place gets smaller letters", () => {
    const f = show(`return [kit.stats([{ label: "a", value: 1, format: () => "9".repeat(60) }, { label: "b", value: 2 }])]`);
    expect(f.body.querySelectorAll("strong").map((n) => n.vars.get("fontSize"))).toEqual(["74px", ""]);
  });
  it.each([["in the body", false], ["in the head, with no body yet", true]])("an error in the page's script %s is one line, not a blank page", (_name, head) => {
    const f = kitFrame({ head });
    f.fail(new Error("no such name"));
    f.fail(new Error("a second one"));
    if (head) f.parsed();
    expect(texts(f, ".k-error")).toEqual(["This page has an error: no such name"]);
  });
  it("an error with no text is a line too", () => {
    const f = kitFrame();
    f.run(`kit.page(() => { throw Object.create(null); })`);
    f.send({ data: {} });
    expect(texts(f, ".k-error")).toEqual(["This page has an error: unknown"]);
  });
  it("the line of an early error goes when the page draws", () => {
    const f = kitFrame();
    f.run(`kit.page(({ data }) => [kit.hero({ value: data.n })])`);
    f.fail(new Error("after the page"));
    expect(texts(f, ".k-error")).toHaveLength(1);
    f.send({ data: { n: 4 } });
    f.settle();
    expect(texts(f, ".k-error")).toEqual([]);
    expect(texts(f, ".k-number")).toEqual(["4"]);
  });
  it("a page function given in the head draws when the body is there", () => {
    const f = kitFrame({ head: true });
    f.run(`kit.page(({ data }) => [kit.hero({ value: data.n })])`);
    f.send({ data: { n: 4 } });
    f.parsed();
    f.settle();
    expect(texts(f, ".k-number")).toEqual(["4"]);
  });
  it("a part that fails is one line; the others stay", () => {
    const f = show(`return [kit.hero({ label: "a", value: 3 }), kit.draw({ label: "b" }, () => { throw new Error("no scale"); })]`);
    expect(texts(f, ".k-error")).toEqual(["This page has an error: no scale"]);
    expect(f.body.querySelectorAll(".k-hero")).toHaveLength(1);
  });
});

describe("the forms", () => {
  it("the line goes through each point and never over the highest or under the lowest", () => {
    const { curve } = kitFrame().kit as unknown as { curve(p: number[][]): string };
    const p = [[0, 10], [10, 80], [20, 12], [30, 12], [40, 5], [50, 60]], d = curve(p);
    const nums = d.slice(1).split(/[C ,]/).map(Number), ys = nums.filter((_n, i) => i % 2 === 1);
    expect(Math.min(...ys)).toBe(5);
    expect(Math.max(...ys)).toBe(80);
    for (const [x, y] of p) expect(d).toContain(`${x},${y}`);
    expect(curve([])).toBe("");
    expect(curve([[3, 4]])).toBe("M3,4");
  });
  it("a list shows 8 rows and says how many more; a bar is the share of the largest", () => {
    const f = show(`return [kit.sheet(kit.list({ title: "a", rows: data }))]`, points(10, 5, 0, 1, 1, 1, 1, 1, 1, 1));
    expect(f.body.querySelectorAll(".k-row")).toHaveLength(8);
    expect(texts(f, ".k-more")).toEqual(["2 more"]);
    expect(f.body.querySelectorAll(".k-groove").slice(0, 3).map((g) => g.children[0].vars.get("--w"))).toEqual(["100.0%", "50.0%", "0%"]);
  });
  it("the river: each step has its share of the step before", () => {
    const f = show(`return [kit.sheet(kit.river({ steps: data }))]`, points(693, 150, null, 20));
    expect(f.body.querySelectorAll(".k-step").map((s) => s.children.map((c) => c.textContent))).toEqual([["Day 1", "693", ""], ["Day 2", "150", "22%"], ["Day 3", "–", ""], ["Day 4", "20", ""]]);
  });
  it("a chart says its form in words and gives each value to the arrow keys", () => {
    const f = show(`return [kit.area({ name: "Visits", points: data })]`, points(3, 9, 4)), chart = f.body.querySelector(".k-chart")!;
    expect(chart.tabIndex).toBe(0);
    expect(chart.getAttribute("aria-label")).toBe("Visits. Most: 9, Day 2. Last: 4, Day 3. Use the arrow keys to read each value.");
    const read = (key: string) => { chart.fire("keydown", { key }); return f.body.querySelector(".k-tip")!.textContent; };
    chart.fire("focus");
    expect(f.body.querySelector(".k-tip")!.textContent).toBe("Day 3Visits4");
    expect([read("ArrowLeft"), read("ArrowLeft"), read("ArrowLeft"), read("ArrowRight")]).toEqual(["Day 2Visits9", "Day 1Visits3", "Day 1Visits3", "Day 2Visits9"]);
    read("Escape");
    expect(chart.classes).not.toContain("k-on");
  });
  it("the switch changes the view of the page, and calls nothing", () => {
    const f = show(`return [kit.hero({ label: view.range, value: data[view.range] }), kit.tabs({ name: "range", options: [{ value: "day", label: "Day" }, { value: "week", label: "Week" }] })]`, { day: 1, week: 7 }, { page: `{ view: { range: "week" } }` });
    f.settle();
    expect(f.body.querySelectorAll("button").map((b) => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
    f.body.querySelectorAll("button")[0].fire("click");
    f.settle();
    expect([texts(f, ".k-label"), texts(f, ".k-number")]).toEqual([["day"], ["1"]]);
    expect(f.calls).toEqual([]);
  });
  it("the page's own drawing gets its size, two scales and the colours", () => {
    const f = show(`return [kit.draw({ height: 120, label: "Own" }, ({ add, width, height, x, y, color }) => { add("path", { d: ["M", width, height, x(0, 3), x(2, 3), y(0, 10), y(10, 10)].join(" "), stroke: color.accent }); })]`);
    expect(paths(f)).toContain("M 800 300 8 792 292 8");
    expect(f.body.querySelector(".k-draw")!.vars.get("--k-height")).toBe("120px");
    expect(f.body.html()).toContain(`stroke="var(--k-accent)"`);
  });
});

describe("a press of any element", () => {
  const PARTS = `[kit.hero({ label: "a", value: 5, change: 3, note: "b" }), kit.tabs({ name: "t", options: [{ value: 1, label: "a" }, { value: 2, label: "b" }] }),
    kit.area({ name: "a", points: data, second: "b", lit: 2 }), kit.bars({ name: "b", points: data }), kit.stats([{ label: "a", value: 5, change: -2 }]),
    kit.sheet(kit.river({ label: "a", steps: data }), kit.columns(kit.list({ title: "a", rows: data }), [kit.draw({ label: "a", height: 50 }, ({ add }) => add("circle", { r: 4 })), kit.robot()]))]`;
  it.each([["all parts", `return ${PARTS}`], ["no data", `return kit.empty({ say: "a" })`]])("%s: nothing runs and nothing opens", (_name, body) => {
    const f = show(body, points(3, 9, 4));
    for (const kind of ["hero", "tabs", "area", "bars", "stats", "river", "list", "draw"]) if (_name === "all parts") expect(f.body.querySelectorAll(`.k-${kind}`), kind).toHaveLength(1);
    for (const n of f.body.all()) for (const type of n.on.keys()) n.fire(type, { key: "Enter", clientX: 5 });
    for (const n of f.body.all()) for (const type of ["click", "keydown", "pointerdown", "submit"]) n.fire(type, { key: "Enter", clientX: 5 });
    expect(f.calls).toEqual([]);
    for (const tag of ["a", "form", "input", "iframe", "object", "embed", "script", "link", "meta", "img"]) expect(f.body.querySelectorAll(tag), tag).toEqual([]);
    expect(f.body.querySelectorAll("button").map((b) => b.parentNode!.classes[0])).toEqual(_name === "all parts" ? ["k-tabs", "k-tabs"] : []);
  });
});

describe("the robot and the motion", () => {
  const PAGE = `return [kit.hero({ label: "Visits", value: data.n }), kit.sheet(kit.list({ title: "a", rows: [{ label: "x", value: data.n }] }))]`;
  const hops = (f: Frame) => f.body.querySelectorAll(".k-hop").length;
  it("the first drawing: the number counts up one time and the robot stands still", () => {
    const f = show(PAGE, { n: 40 });
    expect([texts(f, ".k-number"), hops(f), f.moving()]).toEqual([["0"], 0, 1]);
    f.settle();
    expect(texts(f, ".k-number")).toEqual(["40"]);
    expect(f.body.querySelectorAll(".k-bot")).toHaveLength(1);
  });
  it("the count ends in less than 1 second, and its last step is the value", () => {
    const f = show(PAGE, { n: 4000 });
    f.step(0);
    f.step(500);
    expect([f.moving(), texts(f, ".k-number")[0] === "4,000"]).toEqual([1, false]);
    f.step(450);
    expect([f.moving(), texts(f, ".k-number")]).toEqual([0, ["4,000"]]);
  });
  it("a new width in the count: the count goes on, the last value does not show first", () => {
    const f = show(PAGE, { n: 4000 });
    f.step(0);
    f.step(200);
    const now = texts(f, ".k-number");
    f.resize(390);
    expect(texts(f, ".k-number")).toEqual(now);
    expect(now).not.toEqual(["4,000"]);
    f.settle();
    expect(texts(f, ".k-number")).toEqual(["4,000"]);
  });
  it("new data in the count: one count goes on, and the old parts are not watched", () => {
    const f = show(PAGE, { n: 40 }), watched = f.watched();
    f.send({ data: { n: 50 } });
    expect([f.moving(), f.watched()]).toEqual([1, watched]);
    f.theme("light");
    expect([f.moving(), f.watched()]).toEqual([0, watched]);
  });
  it("the class of a motion goes after 1 second, so nothing starts it again", () => {
    const f = show(PAGE.replace("kit.sheet", `kit.area({ name: "a", points: [{ label: "a", value: 1 }, { label: "b", value: 2 }] }), kit.sheet`), { n: 40 });
    expect(f.body.kids[0].classes).toContain("k-load");
    expect(f.timers()).toEqual([1000]);
    f.send({ data: { n: 50 } });
    expect([hops(f), f.body.querySelectorAll(".k-go").length]).toEqual([1, 1]);
    expect(f.timers()).toEqual([1000]);
    expect([hops(f), f.body.querySelectorAll(".k-go").length, f.body.kids[0].classes]).toEqual([0, 0, ["k-page", "k-full"]]);
  });
  it("the same data again draws nothing: the elements are the same ones", () => {
    const f = show(PAGE, { n: 40 });
    f.settle();
    const before = f.body.kids[0];
    f.send({ data: { n: 40 } });
    expect(f.body.kids[0]).toBe(before);
    expect(f.moving()).toBe(0);
  });
  it("a new value: the number counts from the old one and the robot hops one time", () => {
    const f = show(PAGE, { n: 40 });
    f.settle();
    f.send({ data: { n: 50 } });
    expect([texts(f, ".k-number"), hops(f), f.body.kids]).toEqual([["40"], 1, [expect.any(FakeNode)]]);
    f.settle();
    expect(texts(f, ".k-number")).toEqual(["50"]);
    f.send({ data: { n: 50, other: 1 } });
    expect([hops(f), f.moving()]).toEqual([0, 0]);
  });
  it("a new theme draws again with no motion", () => {
    const f = show(PAGE, { n: 40 });
    f.settle();
    f.theme("light");
    expect([f.root.dataset.theme, hops(f), f.moving(), texts(f, ".k-number")]).toEqual(["light", 0, 0, ["40"]]);
    expect(f.body.kids[0].classes).toEqual(["k-page", "k-full"]);
  });
  it("reduced motion: the last value at once", () => {
    const f = show(PAGE, { n: 40 }, { calm: true });
    expect([texts(f, ".k-number"), f.moving()]).toEqual([["40"], 0]);
  });
  it("no data: the robot sleeps; the first data wakes it with one hop", () => {
    const f = show(PAGE, null, { page: `{ empty: { label: "Visits", say: "The first visit wakes the robot." } }` });
    expect([texts(f, ".k-number"), texts(f, ".k-say"), f.body.querySelectorAll(".k-z").length]).toEqual([["0"], ["The first visit wakes the robot."], 2]);
    expect(f.body.html()).not.toMatch(/NaN/);
    f.send({ data: { n: 3 } });
    expect([f.body.querySelectorAll(".k-z").length, hops(f)]).toEqual([0, 1]);
  });
  it("robot: false leaves it out; the box has one robot too", () => {
    expect(show(`return [kit.hero({ label: "a", value: 1, robot: false })]`).body.querySelectorAll(".k-bot")).toHaveLength(0);
    expect(show(PAGE, { n: 1 }, { size: "box" }).body.querySelectorAll(".k-bot")).toHaveLength(1);
  });
});
