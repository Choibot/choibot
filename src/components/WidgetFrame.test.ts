// src/components/WidgetFrame.test.ts — the words of the Pin item and of the notice under a frame's
// header: the Pin item in each state, the refusal at 12 pages, the refusal of Remove for a pinned
// widget, and the line of a deleted agent. Also the document of a frame with a policy and with none
// (the strip), and a page with the widget kit: its document, when it loads again, and its room on a page.
import { readFileSync } from "node:fs";
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { pinStateOf, type PageView as Page } from "../lib/pages";
import { PAGE_POLICY, type WidgetInfo } from "../lib/widgets";
import { FrameNotice, loadedOf, PinItem, pinRefusal, removeRefusal, replyNotice, sameLook, samePayload, WidgetFrame } from "./WidgetFrame";

vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));
vi.mock("../lib/theme", () => ({ useTheme: () => ({ theme: "light", setTheme: () => {} }) }));
// A frame seen before: the first render draws the frame itself (no "Loading…"). A test can set another one.
const mem = vi.hoisted(() => ({ seen: { kind: "html", html: "<p>sales</p>", data: null, history: [], state: null } as unknown }));
vi.mock("../lib/viewCache", async (orig) => {
  const real = await orig<typeof import("../lib/viewCache")>();
  return { ...real, agentMemory: () => ({ get: () => mem.seen, set: () => {}, has: () => true, delete: () => {}, deleteWhere: () => {} }) };
});
const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const page = (n: number): Page => ({
  id: `p${String(n).padStart(9, "0")}`, agentId: "a1", widgetId: `w${n}`, title: `Page ${n}`, agentTitle: "Shop numbers",
  pinnedAt: 1, device: "laptop", order: n, agentGone: false, widget: null,
});
const item = (state: "off" | "pinned" | "full") => renderToStaticMarkup(createElement(PinItem, { state, onPin: () => {}, onUnpin: () => {} }));
const notice = (text: string) => renderToStaticMarkup(createElement(FrameNotice, { text }));

describe("the Pin item of a widget", () => {
  it("off: Pin to the sidebar; pinned: Pinned · Unpin", () => {
    expect(item("off")).toBe('<button type="button" role="menuitem">Pin to the sidebar</button>');
    expect(item("pinned")).toBe('<button type="button" role="menuitem">Pinned · Unpin</button>');
    expect(pinRefusal("off")).toBeNull();
    expect(pinRefusal("pinned")).toBeNull();
  });

  it("at 12 pages: the item still says Pin, and the press shows the refusal under the header", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => page(i + 1));
    const state = pinStateOf(twelve, "a1", "sales");
    expect(state).toBe("full");
    expect(item(state)).toContain(">Pin to the sidebar<");
    const text = pinRefusal(state);
    expect(text).toBe("You have 12 pages. Unpin one first.");
    expect(notice(text ?? "")).toContain(">You have 12 pages. Unpin one first.<");
  });

  it("a widget that has a page is pinned, also at 12 pages; under 12 pages it is off", () => {
    const twelve = Array.from({ length: 12 }, (_, i) => page(i + 1));
    expect(pinStateOf(twelve, "a1", "w3")).toBe("pinned");
    expect(pinStateOf(twelve.slice(0, 11), "a1", "sales")).toBe("off");
    expect(pinStateOf([], "a1", "sales")).toBe("off");
  });
});

describe("the Remove item of a widget", () => {
  it("a pinned widget: the press shows the refusal at once, with no confirm", () => {
    const text = removeRefusal("pinned");
    expect(text).toBe("Unpin this page first.");
    expect(notice(text ?? "")).toContain(">Unpin this page first.<");
  });

  it("a widget that is not pinned, also at 12 pages or with no Pin item: the confirm comes", () => {
    expect(removeRefusal("off")).toBeNull();
    expect(removeRefusal("full")).toBeNull();
    expect(removeRefusal(undefined)).toBeNull();
  });
});

describe("the notice of a deleted agent", () => {
  it("a refused call of a page whose agent is deleted shows its line under the header", () => {
    const text = replyNotice({ ok: false, error: "The agent of this page is deleted." });
    expect(text).toBe("The agent of this page is deleted.");
    expect(notice(text ?? "")).toContain(">The agent of this page is deleted.<");
  });

  it("any other reply shows no line", () => {
    expect(replyNotice({ ok: true })).toBeNull();
    expect(replyNotice({ ok: false, error: "No such widget." })).toBeNull();
  });
});

describe("the document of a frame", () => {
  const info: WidgetInfo = {
    id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
    hasRefresh: true, htmlMtime: 1, dataMtime: 2, kit: null, status: null,
  };
  const frame = (policy?: string) => renderToStaticMarkup(createElement(WidgetFrame, {
    agentId: "a1", info, size: "box", autoActive: false, onChanged: () => {}, policy,
  }));
  const srcdoc = (html: string) => /srcdoc="([^"]*)"/i.exec(html)?.[1] ?? "";
  it("a policy goes first, before the bootstrap", () => {
    expect(srcdoc(frame("default-src 'none'"))).toMatch(/^&lt;meta http-equiv=&quot;Content-Security-Policy&quot; content=&quot;default-src &#x27;none&#x27;&quot;&gt;&lt;script&gt;/);
  });
  it("with no policy (the strip): the widget's own html after the bootstrap, nothing more", () => {
    const doc = srcdoc(frame());
    expect(doc).toMatch(/^&lt;script&gt;/);
    expect(doc).toMatch(/&lt;\/script&gt;&lt;p&gt;sales&lt;\/p&gt;$/);
    expect(doc).not.toContain("Content-Security-Policy");
  });
});

describe("a page with the widget kit", () => {
  const KIT = { css: "KITCSS", js: "KITJS" };
  const FONT = "@font-face{FONT}";
  const rest = { data: null, history: [], state: null };
  const plainSeen = { kind: "html" as const, html: "<p>sales</p>", ...rest };
  const kitSeen = { ...plainSeen, kit: KIT, fontCss: FONT };
  const info = (kit: 1 | null): WidgetInfo => ({
    id: "sales", kind: "html", title: "Sales", width: 360, height: 200, chrome: true, autoRefresh: null, order: 0,
    hasRefresh: true, htmlMtime: 1, dataMtime: 2, kit, status: null,
  });
  // Vitest names a class of a CSS module "_<name>_<hash>". The tests read the plain names.
  const draw = (seen: unknown, kit: 1 | null, paged = false, policy?: string): string => {
    const before = mem.seen;
    mem.seen = seen;
    try {
      return renderToStaticMarkup(createElement(WidgetFrame, {
        agentId: "a1", info: info(kit), size: "large", autoActive: false, onChanged: () => {}, policy,
        head: paged ? () => createElement("header", null, "page head") : undefined,
      })).replace(/_([A-Za-z]\w*?)_[0-9a-f]{5,}\b/g, "$1");
    } finally { mem.seen = before; }
  };
  const srcdoc = (html: string) => (/srcdoc="([^"]*)"/i.exec(html)?.[1] ?? "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, "&");

  it("its document: the policy first (in the strip too), the bootstrap, the font and the kit, then the widget's html", () => {
    for (const doc of [srcdoc(draw(kitSeen, 1)), srcdoc(draw(kitSeen, 1, true, PAGE_POLICY))]) {
      expect(doc.startsWith(`<meta http-equiv="Content-Security-Policy" content="${PAGE_POLICY}"><script>`)).toBe(true);
      expect(doc.endsWith(`</script><style>${FONT}KITCSS</style><script>KITJS</script><p>sales</p>`)).toBe(true);
    }
  });

  it("the document follows the payload, not the list: a change of the list alone never changes a live frame", () => {
    expect(srcdoc(draw(plainSeen, 1))).not.toContain("Content-Security-Policy");
    expect(srcdoc(draw(kitSeen, null))).toContain("KITJS");
  });

  it("the frame keeps its sandbox", () => {
    expect(draw(kitSeen, 1)).toMatch(/<iframe[^>]* sandbox="allow-scripts"/);
  });

  it("loadedOf: a payload with a kit waits for the font; with no kit, or with parts, the font is not read", async () => {
    const font = vi.fn(async () => FONT);
    expect(await loadedOf({ kind: "html", html: "<p>sales</p>", ...rest }, font)).toEqual(plainSeen);
    expect((await loadedOf({ kind: "parts", parts: { ok: false, problem: "x" }, ...rest }, font)).kind).toBe("parts");
    expect(font).not.toHaveBeenCalled();
    expect(await loadedOf({ kind: "html", html: "<p>sales</p>", kit: KIT, ...rest }, font)).toEqual(kitSeen);
    expect(font).toHaveBeenCalledTimes(1);
  });

  it("the same html with a kit, with no kit, or with another text of the kit is another look: the frame loads again", () => {
    expect(sameLook(kitSeen, { ...kitSeen, kit: { ...KIT } })).toBe(true);
    expect(sameLook(plainSeen, { ...plainSeen })).toBe(true);
    expect(sameLook(plainSeen, kitSeen)).toBe(false);
    expect(sameLook(kitSeen, plainSeen)).toBe(false);
    expect(sameLook(kitSeen, { ...kitSeen, kit: { css: "NEW", js: "KITJS" } })).toBe(false);
    expect(sameLook(kitSeen, { ...kitSeen, kit: { css: "KITCSS", js: "NEW" } })).toBe(false);
    expect(samePayload(kitSeen, { ...kitSeen })).toBe(true);
    expect(samePayload(plainSeen, kitSeen)).toBe(false);
  });

  // No DOM library here, so no effect runs: the deps are read from the code.
  it("the full fetch runs again when the list's kit changes, also when widget.html stays", () => {
    const code = readFileSync(new URL("./WidgetFrame.tsx", import.meta.url), "utf8");
    expect(code).toContain("[agentId, info.id, info.htmlMtime, info.kind, info.kit]");
  });

  it("the fault report: only of a page with the kit, and the ids are the component's own", () => {
    const code = readFileSync(new URL("./WidgetFrame.tsx", import.meta.url), "utf8");
    expect(code).toContain("faultSender({ agentId, widgetId: info.id, put: putWidgetFaults })");
    expect(code).toMatch(/if \(loadedRef\.current\?\.kind === "html" && loadedRef\.current\.kit\) faults\.push\(m\.key, msg\.report\);/);
    expect(code.match(/faults\.push/g)).toHaveLength(1);
  });
  describe("its room on a page", () => {
    const css = readFileSync(new URL("./WidgetStrip.module.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = (sel: string): string => {
      const at = css.indexOf(`\n${sel} {`);
      expect(at, sel).toBeGreaterThan(-1);
      return css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at)).replace(/\s+/g, " ").trim();
    };
    const wrap = (html: string) => /<div class="(frameWrap[^"]*)"/.exec(html)?.[1];

    it("the body of a kit page has the class kitWrap; a page with no kit has the class of before", () => {
      expect(wrap(draw(kitSeen, 1, true))).toBe("frameWrap kitWrap");
      expect(wrap(draw(plainSeen, null, true))).toBe("frameWrap");
      // Before the first payload the list says it, so the room does not change when the page comes.
      expect(wrap(draw(undefined, 1, true))).toBe("frameWrap kitWrap");
      expect(wrap(draw(undefined, null, true))).toBe("frameWrap");
    });

    it("it fills the page: no margin, no border, no radius; the rule comes after the one of .frameWrap", () => {
      expect(rule(".paged .kitWrap")).toBe("margin: 0; border: none; border-radius: 0;");
      expect(css.indexOf("\n.paged .kitWrap {")).toBeGreaterThan(css.indexOf("\n.paged .frameWrap {"));
    });

    it("the confirm bar and the notice lie on the edges of that room", () => {
      const confirm = rule(".paged .kitWrap ~ .confirm");
      expect(confirm).toContain("inset: auto 0 0;");
      expect(confirm).toContain("max-height: 100%;");
      expect(confirm).toContain("border-radius: 0;");
      const notice = rule(".paged .notice:has(+ .kitWrap)");
      expect(notice).toContain("margin: 0;");
      expect(notice).toContain("border-radius: 0;");
    });

    it("a page with no kit keeps its look", () => {
      expect(rule(".paged .frameWrap")).toBe("margin: var(--page-gap, 0); border: 1px solid var(--line); border-radius: var(--radius-sm); overflow: hidden; background: var(--bg-0);");
      expect(rule(".paged .notice")).toBe("margin: var(--page-gap, 0); margin-bottom: 0; border: none; border-radius: var(--radius-sm);");
    });
  });
});
