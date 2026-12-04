// bin/lib/look/host.tsx — the page that `widget look` opens in a Chromium. It mounts the console's own
// components (the box of the strip, the page of the sidebar), so the widget is drawn by the code that
// draws it for a person. look.ts bundles this file, answers its requests and takes the picture.
// @ts-expect-error The repo has no types for react-dom/client. The one function used is typed below.
import { createRoot as makeRoot } from "react-dom/client";
import type { ReactNode } from "react";
import { PageView } from "../../../src/components/PageView";
import { WidgetFrame } from "../../../src/components/WidgetFrame";
import strip from "../../../src/components/WidgetStrip.module.css";
import { ThemeProvider } from "../../../src/lib/theme";
import type { PageView as Page } from "../../../src/lib/pages";
import { usePages } from "../../../src/lib/usePages";
import "../../../src/app/globals.css";

export type LookView = "box" | "page" | "phone";
// What look.ts reads from the page. scroll: how much longer the content is than its place. cut: the parts
// (of a parts widget) with a text that does not fit, by their place from 1. wide: the parts that scroll sideways.
type Over = { part: number; over: number }[];
export type LookSeen = { box: { x: number; y: number; width: number; height: number } | null; scroll: number; cut: Over; wide: Over };

const none = () => {};
const view = new URLSearchParams(location.search).get("view") as LookView;

function Box({ page }: { page: Page }) {
  if (!page.widget) return null;
  return (
    <section className={strip.strip} style={{ maxHeight: "none" }}>
      <div className={strip.row} style={{ display: "flex", padding: 16 }}>
        <WidgetFrame agentId={page.agentId} info={page.widget} agentName={page.agentTitle} size="box" autoActive={false} onChanged={none} onOpenLarge={none} />
      </div>
    </section>
  );
}

function Host() {
  const page = usePages().list[0];
  if (!page) return null;
  if (view === "box") return <Box page={page} />;
  return (
    <div style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
      <PageView page={page} phone={view === "phone"} onBack={none} onOpenAgent={none} onGone={none} />
    </div>
  );
}

const over = (n: Element): number => n.scrollWidth - n.clientWidth;
const look = {
  seen(): LookSeen {
    const all = Array.from(document.querySelectorAll<HTMLElement>("body *"));
    const scrolls = all.filter((n) => /auto|scroll/.test(getComputedStyle(n).overflowY)).map((n) => n.scrollHeight - n.clientHeight);
    const parts = (is: (css: CSSStyleDeclaration) => boolean): Over => Array.from(document.querySelectorAll("[data-part]")).map((cell, i) => ({
      part: i + 1,
      over: Math.max(0, ...[cell, ...Array.from(cell.querySelectorAll("*"))].filter((n) => is(getComputedStyle(n))).map(over)),
    })).filter((c) => c.over > 1);
    const box = document.querySelector(`.${strip.box}`)?.getBoundingClientRect();
    return {
      box: view === "box" && box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null,
      scroll: Math.max(0, ...scrolls),
      cut: parts((css) => css.textOverflow === "ellipsis"),
      wide: parts((css) => /auto|scroll/.test(css.overflowX)),
    };
  },
  // The widget is there: its frame, or the parts.
  drawn: (): boolean => document.querySelector("iframe, [data-part]") !== null,
};
export type Look = typeof look;
(window as unknown as { look: Look }).look = look;

const createRoot = makeRoot as (at: Element) => { render(node: ReactNode): void };
createRoot(document.getElementById("root")!).render(<ThemeProvider><Host /></ThemeProvider>);
