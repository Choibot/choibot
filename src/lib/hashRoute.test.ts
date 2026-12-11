import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { mintBoxCode } from "../../server/chief/firstrun";
import { PAIR_PAGE } from "./addDevice";
import { applyHashRoute, deviceCodeForward, parseHashRoute, prHash, serviceHash, type HashActs } from "./hashRoute";
import { markPhoneBack, phoneBack } from "./phoneBack";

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
  it("parses the route of a service (the link of its failed ticket), and serviceHash builds it", () => {
    expect(parseHashRoute("#service=web-2")).toEqual({ kind: "service", name: "web-2" });
    expect(parseHashRoute(`service=${"a".repeat(31)}`)).toEqual({ kind: "service", name: "a".repeat(31) });
    for (const bad of ["#service=", "#service=a", "#service=Web", "#service=2web", "#service=-x", "#service=a_b", "#service=a/b", "#service=web&x=1", "#service=web ", "#service=web#x", `#service=${"a".repeat(32)}`]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
    expect(serviceHash("web-2")).toBe("/#service=web-2");
    expect(serviceHash("a b")).toBeNull();
  });
  it("parses the route of a pinned page and rejects an id that is not a page id", () => {
    expect(parseHashRoute("#page=p123456789")).toEqual({ kind: "page", id: "p123456789" });
    expect(parseHashRoute("page=pa1b2c3d4e")).toEqual({ kind: "page", id: "pa1b2c3d4e" });
    for (const bad of ["#page=", "#page=bad", "#page=P123456789", "#page=p12345678", "#page=p1234567890", "#page=p123456789&x", "#page=p12345678_"]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("#setup=phone opens the set-up phone part", () => {
    expect(parseHashRoute("#setup=phone")).toEqual({ kind: "setup-phone" });
    expect(parseHashRoute("setup=phone")).toEqual({ kind: "setup-phone" });
    for (const bad of ["#setup=", "#setup=phone&x=1", "#setup=phone ", "#setup=Phone", "#setup=telegram", "#setup=phone/x", "#setup", "#setup=phone#x"]) {
      expect(parseHashRoute(bad), bad).toBeNull();
    }
  });
  it("#settings=devices opens Devices", () => {
    expect(parseHashRoute("#settings=devices")).toEqual({ kind: "settings", section: "devices" });
    expect(parseHashRoute("settings=devices")).toEqual({ kind: "settings", section: "devices" });
  });
  it("#settings=slack opens Slack", () => {
    expect(parseHashRoute("#settings=slack")).toEqual({ kind: "settings", section: "slack" });
  });
  it("#settings=other is no route", () => {
    for (const bad of ["#settings=other", "#settings=", "#settings=rules", "#settings=accounts", "#settings=devices&x=1", "#settings=Devices", "#settings=slack&x=1", "#settings=devices/x", "#settings"]) {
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

// The start page's acts, as a log in the order they came. The mark of the way back is read at
// each act, so the log shows if it was there before Settings opened.
function acts(): { log: string[]; acts: HashActs } {
  const log: string[] = [];
  const at = (name: string) => (x?: unknown) => { log.push(`${name}${x === undefined ? "" : ` ${JSON.stringify(x)}`} mark=${phoneBack()}`); };
  return {
    log,
    acts: {
      clear: at("clear"), pair: at("pair"), deviceCode: at("deviceCode"), reconcile: at("reconcile"), pr: at("pr"),
      recurring: at("recurring"), service: at("service"), page: at("page"), setupPhone: at("setupPhone"), settings: at("settings"),
    },
  };
}

describe("applyHashRoute: the way back from the account page of Add your phone", () => {
  afterEach(() => { markPhoneBack(null); });

  it("#settings=devices: the hash is cleared, the place is marked, then Settings opens at Devices", () => {
    const a = acts();
    expect(applyHashRoute("#settings=devices", a.acts)).toEqual({ kind: "settings", section: "devices" });
    expect(a.log).toEqual(["clear mark=null", 'settings "devices" mark=settings']);
  });

  it("#setup=phone: the hash is cleared, then the set-up step of the phone; no mark for Settings", () => {
    const a = acts();
    expect(applyHashRoute("#setup=phone", a.acts)).toEqual({ kind: "setup-phone" });
    expect(a.log).toEqual(["clear mark=null", "setupPhone mark=null"]);
  });

  it("#service= opens that service: the hash is cleared first, so the same link works again", () => {
    const a = acts();
    expect(applyHashRoute("#service=web", a.acts)).toEqual({ kind: "service", name: "web" });
    expect(a.log).toEqual(["clear mark=null", 'service "web" mark=null']);
  });

  it("a hash that is no route: nothing is cleared and nothing opens", () => {
    for (const h of ["", "#", "#settings=rules", "#setup=telegram", "#settings=devices&x=1"]) {
      const a = acts();
      expect(applyHashRoute(h, a.acts), h).toBeNull();
      expect(a.log, h).toEqual([]);
    }
    expect(phoneBack()).toBeNull();
  });

  it("#brain=diff opens the rules in Settings, with no mark", () => {
    const a = acts();
    applyHashRoute("#brain=diff", a.acts);
    expect(a.log).toEqual(["clear mark=null", 'settings "rules" mark=null']);
  });
});

describe("applyHashRoute: a bare #agent=<id> is cleared", () => {
  it("#agent=lead-console is no route, and the address loses it", () => {
    const a = acts();
    expect(applyHashRoute("#agent=lead-console", a.acts)).toBeNull();
    expect(a.log).toEqual(["clear mark=null"]);
  });
  it("another unknown hash stays", () => {
    const a = acts();
    expect(applyHashRoute("#other", a.acts)).toBeNull();
    expect(a.log).toEqual([]);
  });
});
