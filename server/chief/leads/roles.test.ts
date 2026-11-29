import { describe, expect, it } from "vitest";
import { ROLES, roleById } from "./roles.js";

// Dev words that a role's texts must not hold (the user of a role lead never sees them).
const DEV_WORDS = /\b(repos?|branch(es)?|pull requests?|PRs?|merge[sd]?)\b/i;

describe("roles", () => {
  it("knows the research role by its id", () => {
    expect(roleById("research")?.name).toBe("Research");
    expect(roleById("research")?.id).toBe("research");
  });
  it("is null for anything that is not a known id", () => {
    for (const v of ["x", "", "Research", " research", 1, null, undefined, {}, ["research"]]) {
      expect(roleById(v)).toBeNull();
    }
  });
  it("is null for a name of the object prototype", () => {
    for (const v of ["constructor", "toString", "__proto__", "hasOwnProperty"]) expect(roleById(v)).toBeNull();
  });
  it("each role has a charter and worker rules with no dev word", () => {
    expect(ROLES.length).toBeGreaterThan(0);
    for (const r of ROLES) {
      expect(r.charter.trim().length).toBeGreaterThan(0);
      expect(r.workerRules.trim().length).toBeGreaterThan(0);
      expect(r.charter).not.toMatch(DEV_WORDS);
      expect(r.workerRules).not.toMatch(DEV_WORDS);
      expect(r.name).not.toMatch(DEV_WORDS);
    }
  });
  it("the research charter says sources, what was not checked, the queue and no outward action", () => {
    const c = roleById("research")!.charter;
    expect(c).toMatch(/source/i);
    expect(c).toMatch(/not check/i);
    expect(c).toMatch(/queue/i);
    expect(c).toMatch(/never act outward/i);
  });
  it("the research worker rules say the folder, one Markdown file, addresses and web text as data", () => {
    const w = roleById("research")!.workerRules;
    expect(w).toMatch(/folder/i);
    expect(w).toMatch(/Markdown/);
    expect(w).toMatch(/address/i);
    expect(w).toMatch(/never an order/i);
  });
});
