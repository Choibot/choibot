import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ABOUT_MAX, readAbout, roleCharter, writeAbout } from "./lead.js";
import { roleById } from "./roles.js";

let dir: string;
beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), "chief-about-")), "leads", "research"); });
afterEach(() => { rmSync(join(dir, "..", ".."), { recursive: true, force: true }); });

const research = roleById("research")!;

describe("readAbout / writeAbout", () => {
  it("reads empty when there is none", async () => {
    expect(await readAbout(dir)).toBe("");
  });
  it("writes about.md in the lead's console-side folder, mode 0600, and reads it back", async () => {
    await writeAbout(dir, "We build a protocol.\n\tGoals: one.");
    expect(readFileSync(join(dir, "about.md"), "utf8")).toBe("We build a protocol.\n\tGoals: one.");
    expect(statSync(join(dir, "about.md")).mode & 0o777).toBe(0o600);
    expect(await readAbout(dir)).toBe("We build a protocol.\n\tGoals: one.");
    // No temp file is left beside it.
    expect(readdirSync(dir)).toEqual(["about.md"]);
  });
  it("a second write replaces the text", async () => {
    await writeAbout(dir, "one");
    await writeAbout(dir, "two");
    expect(await readAbout(dir)).toBe("two");
  });
  it("takes ABOUT_MAX characters and refuses one more; nothing is written", async () => {
    await writeAbout(dir, "a".repeat(ABOUT_MAX));
    expect((await readAbout(dir)).length).toBe(ABOUT_MAX);
    await expect(writeAbout(dir, "b".repeat(ABOUT_MAX + 1))).rejects.toThrow();
    expect(await readAbout(dir)).toBe("a".repeat(ABOUT_MAX));
  });
  it("refuses control characters other than newline and tab; nothing is written", async () => {
    for (const bad of ["a\u0000b", "a\rb", "a\u001bb", "a\u007fb", "a\u0085b", "a\u000bb"]) {
      await expect(writeAbout(dir, bad)).rejects.toThrow();
    }
    expect(await readAbout(dir)).toBe("");
  });
  it("an empty text is allowed (it clears the text)", async () => {
    await writeAbout(dir, "x");
    await writeAbout(dir, "");
    expect(await readAbout(dir)).toBe("");
  });
  it("reads a folder named about.md as an error, not as text", async () => {
    mkdirSync(join(dir, "about.md"), { recursive: true });
    await expect(readAbout(dir)).rejects.toThrow();
  });
  it("ABOUT_MAX is 4000", () => {
    // The page's text area and the route body share this limit.
    expect(ABOUT_MAX).toBe(4000);
  });
});

describe("roleCharter", () => {
  it("is the role's charter alone when the about text is empty or blank", () => {
    expect(roleCharter(research, "")).toBe(research.charter);
    expect(roleCharter(research, "  \n\t")).toBe(research.charter);
  });
  it("is the role's charter, a blank line, then the about text", () => {
    expect(roleCharter(research, "We build a protocol.\n")).toBe(`${research.charter}\n\nWe build a protocol.`);
  });
});
