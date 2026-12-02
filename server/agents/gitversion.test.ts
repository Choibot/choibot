// server/agents/gitversion.test.ts — the git version that a repo with no GitHub needs (2.38).
import { describe, expect, it } from "vitest";
import { GIT_TOO_OLD, gitTooOld, gitTooOldLine, parseGitVersion, serverGitVersion } from "./gitversion.js";

describe("the version of git", () => {
  it.each([
    ["git version 2.34.1", [2, 34], true],
    ["git version 2.37.9\n", [2, 37], true],
    ["git version 1.99.0", [1, 99], true],
    ["git version 2.38.0", [2, 38], false],
    ["git version 2.43.0\n", [2, 43], false],
    ["git version 2.39.2.windows.1", [2, 39], false],
    ["git version 2.45.GIT", [2, 45], false],
    ["git version 3.0.0", [3, 0], false],
  ] as const)("%j: %j, too old %s", (text, v, old) => {
    expect(parseGitVersion(text)).toEqual(v);
    expect(gitTooOld(text)).toBe(old);
  });

  it("a text with no version: not known, so not refused", () => {
    for (const text of ["", "git", "version 2.30.0", "hub version 2.14.2"]) {
      expect(parseGitVersion(text), text).toBeNull();
      expect(gitTooOld(text), text).toBe(false);
    }
  });

  it("the line: the fixed one for an old git, none for a new git or a read that fails", async () => {
    expect(await gitTooOldLine(async () => "git version 2.34.1")).toBe(GIT_TOO_OLD);
    expect(GIT_TOO_OLD).toBe("Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.");
    expect(await gitTooOldLine(async () => "git version 2.38.0")).toBeNull();
    expect(await gitTooOldLine(async () => { throw new Error("spawn git ENOENT"); })).toBeNull();
  });

  it("the server's git is read once", async () => {
    const a = serverGitVersion();
    const b = serverGitVersion();
    expect(b).toBe(a);
    expect(parseGitVersion(await a)).not.toBeNull();
    expect(serverGitVersion()).toBe(a);
  });
});
