// server/ids.test.ts — the record id pattern, and the words that are never an agent id.
import { describe, expect, it } from "vitest";
import { isAgentId, isServiceId } from "./ids.js";

describe("isAgentId", () => {
  it("takes a UUID and the fixed ids", () => {
    for (const id of ["3ee90a02-1c2d-4e5f-8a9b-0c1d2e3f4a5b", "fleet-master", "cron-master", "coordinator", "lead-console", "w1"]) {
      expect(isAgentId(id), id).toBe(true);
    }
  });
  it("refuses the party words of a message (user, master, lead) in any case", () => {
    for (const id of ["user", "master", "lead", "User", "MASTER", "Lead"]) expect(isAgentId(id), id).toBe(false);
  });
  it("refuses a path part, a dot, a long id and a value that is not a string", () => {
    for (const id of ["", "../x", "a/b", ".a", "a.b", "-a", "x".repeat(65), 5, null, undefined]) expect(isAgentId(id), String(id)).toBe(false);
  });
  it("the service ids keep the pattern only", () => {
    expect(isServiceId("svc-1")).toBe(true);
    expect(isServiceId("user")).toBe(true);
  });
});
