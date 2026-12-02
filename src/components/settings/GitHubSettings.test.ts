// src/components/settings/GitHubSettings.test.ts — the GitHub section of Settings with no login
// draws the login part of the Connect GitHub step, never the second way of Set-up (a repo with
// no GitHub): no mount here offers it, so a row with the fact `commitName` shows none either.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GitHubStatus } from "../../lib/settings";
import type { SetupRow } from "../../lib/setup";

type StepProps = { row: SetupRow; onDone: () => Promise<void>; place?: "setup" | "settings"; localRepo?: boolean };
const mounts: StepProps[] = [];
let shown: { rows: GitHubStatus[] } | null = null;

vi.mock("../setup/GithubStep", async (real) => ({
  ...(await real<typeof import("../setup/GithubStep")>()),
  GithubStep: (p: StepProps) => { mounts.push(p); return null; },
}));
vi.mock("../../lib/viewCache", async (real) => ({
  ...(await real<typeof import("../../lib/viewCache")>()),
  useRemembered: () => [shown, () => {}],
}));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const SECOND = "No GitHub? Keep the code on your server";
const status = (o: Partial<GitHubStatus> = {}): GitHubStatus => ({ login: null, rate: null, repos: [], checkedAt: 1, ...o });

beforeEach(() => { mounts.length = 0; });

describe("GitHubSettings: no second way", () => {
  it("no login (gh, and the ChoiBot app not connected): the step's login part, with no offer", async () => {
    const { GitHubSettings } = await import("./GitHubSettings");
    const { GithubStep } = await vi.importActual<typeof import("../setup/GithubStep")>("../setup/GithubStep");
    for (const st of [status(), status({ app: { key: { state: "none" } } })]) {
      shown = { rows: [st] };
      mounts.length = 0;
      renderToStaticMarkup(createElement(GitHubSettings, {} as never));
      expect(mounts).toHaveLength(1);
      expect(mounts[0].localRepo).toBeUndefined();
      // The same mount with a row that has the fact still shows no second way.
      const withFact = { ...mounts[0], row: { ...mounts[0].row, commitName: true } };
      expect(renderToStaticMarkup(createElement(GithubStep, withFact))).not.toContain(SECOND);
    }
  });
});
