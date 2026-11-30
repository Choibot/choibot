import { describe, expect, it } from "vitest";
import { accountLineView } from "./accountLine";
import type { AccountInfo } from "./accounts";

const acc = (id: string, o: Partial<AccountInfo> = {}): AccountInfo =>
  ({ id, label: id, email: null, loggedIn: false, isDefault: id === "default", ...o });

describe("accountLineView", () => {
  it("signed in with an e-mail: the e-mail and Signed in", () => {
    const v = accountLineView({ accounts: [acc("default", { email: "a@b.co", loggedIn: true })], preferred: "default" }, false);
    expect(v).toEqual({ name: "a@b.co", sub: "Signed in", warn: false, action: null });
  });
  it("signed in with no e-mail: Claude", () => {
    const v = accountLineView({ accounts: [acc("default", { loggedIn: true })], preferred: "default" }, false);
    expect(v.name).toBe("Claude");
    expect(v.sub).toBe("Signed in");
  });
  it("not signed in: warn and the sign-in action", () => {
    const v = accountLineView({ accounts: [acc("default")], preferred: "default" }, false);
    expect(v).toEqual({ name: "Claude", sub: "Not signed in", warn: true, action: "sign-in" });
  });
  it("a failed check: Could not check and retry", () => {
    expect(accountLineView(null, true)).toMatchObject({ sub: "Could not check", action: "retry", warn: false });
  });
  it("no answer yet: nothing", () => {
    expect(accountLineView(null, false)).toEqual({ name: "", sub: "", warn: false, action: null });
  });
  it("three logins: no count in any output", () => {
    const st = { accounts: [acc("default", { email: "a@b.co", loggedIn: true }), acc("l2", { loggedIn: true }), acc("l3")], preferred: "default" };
    for (const failed of [false, true]) expect(JSON.stringify(accountLineView(st, failed))).not.toMatch(/login|\b3\b/i);
  });
});
