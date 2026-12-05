import { describe, it, expect } from "vitest";
import { computerWord, edition, editionOf, isLocal, thisWord, wordOf } from "./edition.js";

describe("editionOf", () => {
  it("knows the two local marks", () => {
    expect(editionOf("local-mac")).toBe("local-mac");
    expect(editionOf("local-windows")).toBe("local-windows");
    expect(editionOf(" local-mac\n")).toBe("local-mac");
  });
  it("gives the server edition for no value and for any other value", () => {
    for (const v of [undefined, null, "", "server", "local", "LOCAL-MAC", "local-mac2", "local-linux", "hosted"]) {
      expect(editionOf(v)).toBe("server");
    }
  });
});

describe("edition and isLocal", () => {
  it("read CHOIBOT_EDITION of the env given", () => {
    expect(edition({})).toBe("server");
    expect(edition({ CHOIBOT_EDITION: "local-windows" })).toBe("local-windows");
    expect(isLocal({})).toBe(false);
    expect(isLocal({ CHOIBOT_EDITION: "nonsense" })).toBe(false);
    expect(isLocal({ CHOIBOT_EDITION: "local-mac" })).toBe(true);
  });
});

describe("computerWord", () => {
  it("says your server, this Mac, this PC", () => {
    expect(computerWord({}, {})).toBe("your server");
    expect(computerWord({}, { CHOIBOT_EDITION: "local-mac" })).toBe("this Mac");
    expect(computerWord({}, { CHOIBOT_EDITION: "local-windows" })).toBe("this PC");
  });
  it("has a form that starts a sentence", () => {
    expect(computerWord({ start: true }, {})).toBe("Your server");
    expect(wordOf("local-mac", { start: true })).toBe("This Mac");
    expect(wordOf("local-windows", { start: true })).toBe("This PC");
  });
});

describe("thisWord", () => {
  it("says this server, this Mac, this PC", () => {
    expect(thisWord({}, {})).toBe("this server");
    expect(thisWord({ start: true }, {})).toBe("This server");
    expect(thisWord({}, { CHOIBOT_EDITION: "local-mac" })).toBe("this Mac");
    expect(thisWord({ start: true }, { CHOIBOT_EDITION: "local-windows" })).toBe("This PC");
  });
});
