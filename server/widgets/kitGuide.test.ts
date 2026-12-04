// server/widgets/kitGuide.test.ts — the guide of `widget html` stays true: its page draws in the real
// kit, and each name it gives is there (and each part of the kit is in it).
import { describe, expect, it } from "vitest";
import { kitCss, kitFrame, type Frame } from "./kit.fixtures.js";
import { KIT_EXAMPLE_DATA, KIT_EXAMPLE_PAGE, kitReference } from "./kitGuide.js";
import { htmlReference } from "./reference.js";

const guide = kitReference();
const script = /<script>([\s\S]*)<\/script>/.exec(KIT_EXAMPLE_PAGE)![1];
function example(data: unknown, size: "box" | "large"): Frame {
  const f = kitFrame();
  f.run(script);
  f.send({ data, size });
  f.settle();
  return f;
}
const short = JSON.parse(KIT_EXAMPLE_DATA) as { days: object[] };
const long = { ...short, days: Array.from({ length: 60 }, (_v, i) => ({ day: `Day ${i + 1}`, orders: i, paid: i - 1 })) };

describe("the example page", () => {
  it.each([["one day", short], ["60 days", long]])("%s: the box has the number and the chart, the page has all", (_name, data) => {
    const box = example(data, "box"), page = example(data, "large"), count = (f: Frame, sel: string) => f.body.querySelectorAll(sel).length;
    for (const f of [box, page]) {
      expect(f.body.querySelectorAll(".k-error").map((n) => n.textContent)).toEqual([]);
      expect(f.body.html()).not.toMatch(/NaN|undefined/);
      expect(f.calls).toEqual([]);
    }
    expect([".k-hero", ".k-area", ".k-sheet"].map((s) => count(box, s))).toEqual([1, 1, 0]);
    expect([".k-hero", ".k-area", ".k-tabs", ".k-sheet", ".k-river", ".k-list", ".k-draw"].map((s) => count(page, s))).toEqual([1, 1, 1, 1, 1, 1, 1]);
    expect(count(page, "circle")).toBeGreaterThanOrEqual(24);
  });
  it("no label says the title of the page again", () => {
    const labels = (f: Frame) => f.body.querySelectorAll(".k-label").map((n) => n.textContent);
    expect([labels(example(long, "box")), labels(example(long, "large")), labels(example(null, "large"))]).toEqual([["Last 7 days"], [], []]);
  });
  it("the number is the sum of the chosen days, with its change", () => {
    const f = example(long, "large");
    expect(f.body.querySelector(".k-number")!.textContent).toBe("392");
    expect(f.body.querySelector(".k-change")!.textContent).toBe("up14%on the week before");
    f.body.querySelectorAll("button")[1].fire("click");
    f.settle();
    expect(f.body.querySelector(".k-number")!.textContent).toBe("1,335");
  });
  it("with no data it shows the sentence of the page", () => {
    expect(example(null, "large").body.querySelector(".k-say")!.textContent).toBe("The first order wakes the robot.");
  });
});

describe("the words of the guide", () => {
  it("each kit name in it exists, and each part of the kit is in it", () => {
    const names = [...new Set([...guide.matchAll(/\bkit\.([a-z]\w*)/g)].map((m) => m[1]))].sort();
    expect(names).toEqual(Object.keys(kitFrame().kit).filter((n) => n !== "version").sort());
  });
  it("each variable and class in it is in the kit's style", () => {
    const vars = [...new Set(guide.match(/--k-[a-z]+/g))], classes = [...new Set(guide.match(/(?<![\w-])\.k-[a-z]+/g))];
    expect(vars.sort()).toEqual(["--k-accent", "--k-bg", "--k-font", "--k-ink", "--k-line", "--k-radius", "--k-sheet"]);
    for (const v of vars) expect(kitCss, v).toContain(`${v}:`);
    for (const c of classes) expect(kitCss, c).toContain(c);
  });
  it("`widget html` gives the frame's rules first, then the kit", () => {
    const all = htmlReference();
    expect(all.endsWith(guide)).toBe(true);
    expect(all.indexOf("choibot.setState")).toBeLessThan(all.indexOf("THE KIT"));
    expect(guide).toContain('"kit": 1');
    expect(guide).toContain("Open each picture, repair what you see, run it again, and only then\nsay that it is done.");
    expect(Math.max(...guide.slice(0, guide.indexOf("A whole page")).split("\n").map((l) => l.length))).toBeLessThanOrEqual(110);
  });
});
