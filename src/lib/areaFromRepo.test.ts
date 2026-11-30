import { describe, expect, it } from "vitest";
import { AREA_RE } from "../../server/chief/leads/areas";
import { areaFromRepo } from "./areaFromRepo";

describe("areaFromRepo", () => {
  it("keeps a plain repo name", () => { expect(areaFromRepo("app-shop")).toBe("app-shop"); });
  it("lowercases and replaces other characters", () => {
    expect(areaFromRepo("My_Repo.js")).toBe("my-repo-js");
    expect(areaFromRepo("Owner/Repo")).toBe("owner-repo");
  });
  it("trims leading and trailing dashes", () => { expect(areaFromRepo("..repo--")).toBe("repo"); });
  it("cuts to 32 characters with no trailing dash", () => {
    const a = areaFromRepo(`${"a".repeat(31)}-bbbb`);
    expect(a).toBe("a".repeat(31));
    expect(areaFromRepo("x".repeat(50))).toHaveLength(32);
  });
  it("falls back to main", () => {
    expect(areaFromRepo("")).toBe("main");
    expect(areaFromRepo("...")).toBe("main");
  });
  it("always gives a valid area name", () => {
    for (const r of ["a", "-x", "ÄÖ", "9lives", "a b c", "x".repeat(80)]) expect(AREA_RE.test(areaFromRepo(r))).toBe(true);
  });
});
