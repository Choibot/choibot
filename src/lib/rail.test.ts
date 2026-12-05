import { describe, it, expect } from "vitest";
import { checksLine, filesButton, fileSections, readRailOpen, RAIL_OPEN_KEY, RAIL_WIDE_PX } from "./rail";
import type { ChangedFile } from "./agents";
import type { CheckRun, PrCi } from "./gh";

const f = (rel: string, state: ChangedFile["state"]): ChangedFile =>
  ({ rel, path: `/w/${rel}`, status: state === "untracked" ? "untracked" : "modified", state });
const run = (name: string, status: CheckRun["status"]): CheckRun => ({ name, status, url: "", durationMs: null });
const ci = (checkRuns: CheckRun[], deployments: PrCi["deployments"] = []): PrCi => ({ checkRuns, deployments, logs: [] });

describe("readRailOpen", () => {
  const store = (v: string | null) => ({ getItem: (k: string) => (k === RAIL_OPEN_KEY ? v : null) });
  it("keeps the browser's choice", () => {
    expect(readRailOpen(store("1"), 800)).toBe(true);
    expect(readRailOpen(store("0"), 2000)).toBe(false);
  });
  it("with no choice, opens on a wide screen only", () => {
    expect(readRailOpen(store(null), RAIL_WIDE_PX)).toBe(true);
    expect(readRailOpen(store(null), RAIL_WIDE_PX - 1)).toBe(false);
    expect(readRailOpen(null, 1600)).toBe(true);
  });
  it("falls back to the default when storage throws", () => {
    const bad = { getItem: () => { throw new Error("blocked"); } };
    expect(readRailOpen(bad, 1600)).toBe(true);
    expect(readRailOpen(bad, 900)).toBe(false);
  });
});

describe("fileSections", () => {
  it("puts tree work (edits and new files) before committed work, in list order", () => {
    const s = fileSections([f("a", "committed"), f("b", "uncommitted"), f("c", "untracked")]);
    expect(s.map((x) => [x.label, x.files.map((y) => y.rel)])).toEqual([
      ["Uncommitted", ["b", "c"]],
      ["Committed", ["a"]],
    ]);
  });
  it("leaves out an empty section", () => {
    expect(fileSections([f("a", "committed")]).map((x) => x.label)).toEqual(["Committed"]);
    expect(fileSections([])).toEqual([]);
  });
});

describe("filesButton: the words of the header's files button", () => {
  it("a code worker: changed files", () => {
    expect(filesButton(null, false)).toEqual({ text: "Files", label: "Changed files", what: "the changed files", still: "Changed files in the worktree: see the Changes rail" });
    expect(filesButton(1, false)).toMatchObject({ text: "1 file", label: "1 file changed" });
    expect(filesButton(3, false)).toMatchObject({ text: "3 files", label: "3 files changed" });
  });
  it("a worker in a work folder: its files, with no word of a change or a worktree", () => {
    expect(filesButton(null, true)).toEqual({ text: "Files", label: "Files", what: "the files", still: "The files of this worker" });
    expect(filesButton(2, true)).toMatchObject({ text: "2 files", label: "2 files" });
  });
});

describe("checksLine", () => {
  it("failing beats running beats green", () => {
    expect(checksLine(ci([run("a", "passed"), run("b", "failed"), run("c", "pending")])))
      .toEqual({ tone: "err", text: "Checks 1 failing · 1 of 3 pass" });
    expect(checksLine(ci([run("a", "passed"), run("b", "passed"), run("c", "pending")])))
      .toEqual({ tone: "run", text: "Checks 2 of 3 pass · 1 running" });
    expect(checksLine(ci([run("a", "passed")]))).toEqual({ tone: "ok", text: "Checks 1 of 1 pass" });
  });
  it("with no check runs, the latest deployment speaks", () => {
    expect(checksLine(ci([], [{ environment: "Preview", state: "success", url: "u" }])))
      .toEqual({ tone: "ok", text: "Preview ready · Preview" });
    expect(checksLine(ci([], [{ environment: "Preview", state: "error", url: "u" }]))?.tone).toBe("err");
    expect(checksLine(ci([], [{ environment: "Preview", state: "pending", url: "u" }]))?.tone).toBe("run");
    expect(checksLine(ci([]))).toBeNull();
  });
});
