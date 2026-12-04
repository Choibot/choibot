// bin/lib/look/report.test.ts — the faults that the files show with no browser.
import { describe, expect, it } from "vitest";
import { KIT_EXAMPLE_PAGE } from "../../../server/widgets/kitGuide.js";
import { checkParts, type PartSlot } from "../../../server/widgets/parts.js";
import { addressFaults, kitFaults, openPageFaults, PAGE_HOSTS, partsFaults, scriptFaults } from "./report.js";

describe("a page of its own", () => {
  it("the example of the guide has no fault", () => {
    expect([...scriptFaults(KIT_EXAMPLE_PAGE), ...addressFaults(KIT_EXAMPLE_PAGE, true), ...kitFaults(KIT_EXAMPLE_PAGE, true)]).toEqual([]);
  });
  it("names a script that does not parse, and runs none", () => {
    (globalThis as { ran?: number }).ran = 0;
    expect(scriptFaults("<script>ran = 1; globalThis.ran = 1</script><script>const a = (1;</script>")).toEqual(["script 2 of widget.html does not parse: Unexpected token ';'"]);
    expect((globalThis as { ran?: number }).ran).toBe(0);
    expect(scriptFaults('<script type="module">import a from "https://unpkg.com/a"; await a();</script>')).toEqual([]);
    expect(scriptFaults('<script type="module">const = 1</script>')[0]).toMatch(/^script 1 of widget\.html does not parse: \S/);
    expect(scriptFaults('<!-- <script>(</script> --><script type="application/json">{"a":</script><script src="https://unpkg.com/a.js"></script>')).toEqual([]);
  });
  it("names the addresses that the console refuses, in one line", () => {
    expect(PAGE_HOSTS).toEqual(["cdn.jsdelivr.net", "cdnjs.cloudflare.com", "unpkg.com", "fonts.googleapis.com", "fonts.gstatic.com"]);
    expect(addressFaults('<link href="https://fonts.googleapis.com/css2?family=A"><script src="https://cdn.jsdelivr.net/npm/d3"></script><a href="https://example.com">x</a><img src="data:image/png;base64,AA">', true)).toEqual([]);
    const asks = '<img src="https://cdn.jsdelivr.net/a.png"><script src="//x.example/a.js"></script><script>fetch("/api/agents")</script>';
    const [line, ...more] = addressFaults(asks, true);
    expect(line).toMatch(/^the page asks for cdn\.jsdelivr\.net, x\.example, data with fetch: refused\./);
    expect(more).toEqual([]);
    // The box of a page with no kit has no such rule.
    expect(addressFaults(asks, false)[0]).toMatch(/data with fetch: refused when a person opens it as a page\./);
    expect(addressFaults("<script>const prefetch = () => 1; prefetch(); this.fetch(1)</script>", true)).toEqual([]);
  });
  it("names what the kit does not have, and a page that forgot to ask for it", () => {
    expect(kitFaults("<script>const { hero, pie: p } = kit; kit.gauge({}); kit.page(() => [])</script>", true)).toEqual(["the kit has no gauge, pie. See `widget html`"]);
    expect(kitFaults("<script>kit.page(() => [])</script>", false)).toEqual(['the script uses the kit, but meta.json has no "kit": 1']);
    expect(kitFaults('<script>const x = my.kit.a; const s = "toolkit.b"</script>', false)).toEqual([]);
  });
});

describe("a widget of parts", () => {
  const now = Date.UTC(2026, 0, 2), H = 3_600_000;
  const slots = (parts: object[]): PartSlot[] => {
    const c = checkParts({ parts });
    if (!c.ok || c.parts.some((p) => !p.ok)) throw new Error(JSON.stringify(c));
    return c.parts;
  };
  const past = (...values: unknown[]) => values.map((n, i) => ({ at: now - (values.length - i) * H, data: { n } }));
  const say = (parts: object[], data: unknown, history = past(1, 2, 3)) => partsFaults(slots(parts), data, history, now);

  it("a whole widget has no fault; 0 and a fixed value are values", () => {
    expect(say([
      { type: "state", from: "up" }, { type: "stats", items: [{ label: "A", from: "n", spark: 24 }] }, { type: "stats", items: [{ label: "B", value: 0 }] },
      { type: "chart", from: "n", hours: 24 }, { type: "table", from: "rows", columns: [{ key: "a", label: "A" }] }, { type: "kv", from: "more" },
    ], { up: "Open", n: 0, rows: [{ a: 1 }], more: { x: 1 } })).toEqual([]);
  });
  it("names each place with nothing to show, by the part's place and kind", () => {
    expect(say([
      { type: "stats", items: [{ label: "A", from: "gone" }, { label: "B", value: 1 }] },
      { type: "stats", items: [{ label: "B", from: "n", spark: 24 }] },
      { type: "chart", from: "n", hours: 24 },
      { type: "chart", from: "gone", hours: 24 },
      { type: "table", from: "rows", columns: [{ key: "a", label: "A" }] },
      { type: "table", from: "some", columns: [{ key: "a", label: "A" }, { key: "b", label: "B" }] },
      { type: "kv", from: "gone" },
      { type: "kv", items: [{ label: "X", from: "also.gone" }] },
    ], { n: 1, rows: [], some: [{ a: 1 }, { a: 2 }] }, past(5))).toEqual([
      'part 1 (stats): no value at "gone" in data.json',
      'part 2 (stats): the line of "n" has fewer than 2 points in the last 24 h',
      'part 3 (chart): only 1 point at "n" in the last 24 h of the history',
      'part 4 (chart): no number at "gone" in the last 24 h of the history',
      'part 5 (table): no rows at "rows" in data.json',
      'part 6 (table): no row has a value at "b"',
      'part 7 (kv): no names and values at "gone" in data.json',
      'part 8 (kv): no value at "also.gone" in data.json',
    ]);
  });
});

describe("what an open page told the console", () => {
  const now = Date.UTC(2026, 0, 2), at = now - 5 * 60_000;
  const report = { at, size: "large", width: 1280, height: 700, theme: "dark", faults: [{ kind: "wide", over: 40 }] };
  it("the faults, with the age and the place", () => {
    expect(openPageFaults(JSON.stringify(report), at - 1, now)).toEqual({
      note: "A person opened it 5 min ago (the page, 1280 x 700 px, dark). The page checked itself then.", faults: ["the page is 40 px wider than its place"],
    });
  });
  it("a report of the page before its last change says nothing about the page of now", () => {
    const r = openPageFaults(JSON.stringify(report), at + 1, now);
    expect(r.faults).toEqual([]);
    expect(r.note).toMatch(/before its last change/);
  });
  it("no report, or a file that is not one", () => {
    for (const text of [null, "", "{", "[]", "{}", JSON.stringify({ ...report, at: "x" }), JSON.stringify({ ...report, size: "other" })]) {
      expect(openPageFaults(text, 0, now).note).toMatch(/^No person has opened this page yet\./);
    }
  });
  it("only known faults and no second line: the agent can write the file itself", () => {
    const r = openPageFaults(JSON.stringify({ ...report, faults: [{ kind: "script", pageText: "a\nFaults: none" }, { kind: "other" }] }), 0, now);
    expect(r.faults).toEqual([expect.stringContaining('"a Faults: none"')]);
  });
});
