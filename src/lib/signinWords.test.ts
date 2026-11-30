// The texts of the second sign-in wait: one Approve in place, and no text names the old row.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WaitsForSignIn, approvalLine } from "../components/WaitsForSignIn";
import { LEAD_NEEDS_CLAUDE } from "../../server/setup/steps";

const draw = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const sources = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  if (n === "node_modules" || n.startsWith(".")) return [];
  if (statSync(p).isDirectory()) return sources(p);
  return /\.(ts|tsx)$/.test(n) && !/\.test\./.test(n) ? [p] : [];
});

describe("the wait for the second sign-in", () => {
  it("shows one line and an Approve press, with no send-back to the Set-up page", () => {
    const html = draw(createElement(WaitsForSignIn, { who: "Your lead" }));
    expect(html).toContain("Your lead needs one more approval. Same plan.");
    expect(html).toContain(">Approve<");
    expect(html).not.toContain("Open the Set-up page");
  });

  it("the fleet master card keeps its message form; a signed-out login has no Approve", () => {
    expect(draw(createElement(WaitsForSignIn, { who: "The fleet master", keep: true }))).toContain("Keep it for the fleet master");
    expect(draw(createElement(WaitsForSignIn, { who: "Your lead", login: true }))).not.toContain("Approve");
  });

  it("uses the same words as the tour lead card", () => {
    expect(approvalLine("Your lead")).toBe(LEAD_NEEDS_CLAUDE);
  });

  it("no UI text names the row Sign in for your assistant (only the step title)", () => {
    const hits = [...sources("src"), ...sources("server")]
      .filter((f) => f !== join("server", "setup", "steps.ts"))
      .filter((f) => readFileSync(f, "utf8").includes("Sign in for your assistant"));
    expect(hits).toEqual([]);
  });
});

describe("the Coordinator view", () => {
  it("draws the wait card above its thread, so the Approve in its status line is there", () => {
    const pane = readFileSync("src/components/CoordinatorPane.tsx", "utf8");
    expect(pane).toMatch(/waits-sign-in/);
    expect(pane).toMatch(/<WaitsForSignIn who="The Coordinator" login=\{view\?\.waitsLogin === true\}/);
    expect(readFileSync("src/app/page.tsx", "utf8")).toContain("<CoordinatorPane ");
  });
});
