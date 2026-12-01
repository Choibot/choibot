import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mintBoxCode } from "../../server/chief/firstrun";
import { PAIR_PAGE } from "./addDevice";
import { deviceCodeForward, parseHashRoute, prHash } from "./hashRoute";

describe("parseHashRoute", () => {
  it("parses the code of a new device (#code=), alone or with other parts after it", () => {
    expect(parseHashRoute("#code=ABCD-EFGH")).toEqual({ kind: "device-code", code: "ABCD-EFGH" });
    expect(parseHashRoute("code=0123-VWXZ")).toEqual({ kind: "device-code", code: "0123-VWXZ" });
    expect(parseHashRoute("#code=ABCD-EFGH&from=account")).toEqual({ kind: "device-code", code: "ABCD-EFGH" });
    expect(parseHashRoute("#code=ABCD-EFGH&a=1&b=")).toEqual({ kind: "device-code", code: "ABCD-EFGH" });
  });
  it("rejects a code that is not of the form the server makes", () => {
    for (const bad of [
      "#code=", "#code=abcd-efgh", "#code=ABCDEFGH", "#code=ABCD-EFG", "#code=ABCD-EFGHJ", "#code=ABCDE-FGHJ",
      "#code=ABCI-EFGH", "#code=ABCL-EFGH", "#code=ABCO-EFGH", "#code=ABCU-EFGH", "#code=ABCD_EFGH", "#code=ABCD-EFGH ",
      "#code=ABCD-EFGH&", "#code=ABCD-EFGH&x", "#code=ABCD-EFGH#x", "#code=ABCD-EFGH/x", "#from=account&code=ABCD-EFGH",
      "#code=%41BCD-EFGH", "#codes=ABCD-EFGH", "#code=ABCD-EFGH&=1",
    ]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("parses every code that the server makes as a device code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hashroute-"));
    try {
      for (let i = 0; i < 200; i++) {
        const { code } = await mintBoxCode(join(dir, "code.json"));
        expect(parseHashRoute(`#code=${code}`), code).toEqual({ kind: "device-code", code });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps the pairing link (#pair=) as it was", () => {
    expect(parseHashRoute("#pair=ABCD-EFGH")).toEqual({ kind: "pair", code: "ABCD-EFGH" });
    expect(parseHashRoute("#pair=abcd_efgh-1")).toEqual({ kind: "pair", code: "abcd_efgh-1" });
    expect(parseHashRoute("#pair=ABCD-EFGH&from=account")).toBeNull();
  });
  it("parses pair, brain-diff and reconcile routes", () => {
    expect(parseHashRoute("#pair=abc_-1")).toEqual({ kind: "pair", code: "abc_-1" });
    expect(parseHashRoute("#brain=diff")).toEqual({ kind: "brain-diff" });
    expect(parseHashRoute("#agent=a1&reconcile")).toEqual({ kind: "reconcile", agentId: "a1" });
  });
  it("rejects empty, partial and unsafe routes", () => {
    expect(parseHashRoute("#pair=")).toBeNull();
    expect(parseHashRoute("#pair=a b")).toBeNull();
    expect(parseHashRoute("#agent=a1")).toBeNull();
    expect(parseHashRoute("#agent=../x&reconcile")).toBeNull();
    expect(parseHashRoute("#agent=" + "a".repeat(65) + "&reconcile")).toBeNull();
    expect(parseHashRoute("#brain=other")).toBeNull();
    expect(parseHashRoute("")).toBeNull();
  });
  it("parses a PR route (the PR's row in the GitHub tab) and rejects a malformed one", () => {
    expect(parseHashRoute("#pr=Octo-owner/choibot/12")).toEqual({ kind: "pr", slug: "Octo-owner/choibot", number: 12 });
    expect(parseHashRoute("#pr=example-org/web.app/7")).toEqual({ kind: "pr", slug: "example-org/web.app", number: 7 });
    for (const bad of ["#pr=", "#pr=o/r", "#pr=o/r/0", "#pr=o/r/x", "#pr=o/r/1/2", "#pr=o r/x/1", "#pr=o/r/1&x", "#pr=o/r/-1"]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("parses the route of a recurring task's page (the link of its Telegram message)", () => {
    expect(parseHashRoute("#recurring=nightly-backup")).toEqual({ kind: "recurring", name: "nightly-backup" });
    for (const bad of ["#recurring=", "#recurring=Bad", "#recurring=-x", "#recurring=a/b", "#recurring=a&x", `#recurring=${"a".repeat(42)}`]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("parses the route of a pinned page and rejects an id that is not a page id", () => {
    expect(parseHashRoute("#page=p123456789")).toEqual({ kind: "page", id: "p123456789" });
    expect(parseHashRoute("page=pa1b2c3d4e")).toEqual({ kind: "page", id: "pa1b2c3d4e" });
    for (const bad of ["#page=", "#page=bad", "#page=P123456789", "#page=p12345678", "#page=p1234567890", "#page=p123456789&x", "#page=p12345678_"]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("prHash builds that route, or null for a slug or number it could not parse back", () => {
    expect(prHash("o/app-shop", 12)).toBe("/#pr=o/app-shop/12");
    expect(parseHashRoute(prHash("o/app-shop", 12)!.slice(1))).toEqual({ kind: "pr", slug: "o/app-shop", number: 12 });
    expect(prHash("o/app v2", 12)).toBeNull();
    expect(prHash("o", 12)).toBeNull();
    expect(prHash("o/r", 0)).toBeNull();
  });
});

describe("deviceCodeForward", () => {
  it("is the pair page with the code alone in the fragment", () => {
    expect(PAIR_PAGE).toBe("/pair");
    expect(deviceCodeForward("ABCD-EFGH")).toBe("/pair#code=ABCD-EFGH");
    const route = parseHashRoute("#code=ABCD-EFGH&from=account&x=1");
    expect(route?.kind).toBe("device-code");
    const target = deviceCodeForward((route as { code: string }).code);
    expect(target).toBe("/pair#code=ABCD-EFGH");
    expect(target).not.toContain("from");
    expect(target).not.toContain("&");
  });
});
