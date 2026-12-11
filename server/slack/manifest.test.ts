// server/slack/manifest.test.ts — the own Slack app: the Client ID check, the return address and
// the manifest to copy.
import { describe, expect, it } from "vitest";
import { APP_DESCRIPTION, CLIENT_ID_RE, NOT_CLIENT_ID, ownManifest, ownReturn, RETURN_PATH, SLACK_RETURN_PAGE, splitCopied } from "./manifest.js";

describe("CLIENT_ID_RE", () => {
  it("takes digits, a point, digits", () => {
    for (const id of ["1234.5678", "1.2", "12852447783428.12850638299761"]) expect(CLIENT_ID_RE.test(id)).toBe(true);
  });
  it("refuses a Client Secret and every other form", () => {
    for (const v of [
      "0123456789abcdef0123456789abcdef", // 32 hex: the form of a Client Secret
      "abc", "1.2.3", " 1.2", "1.2 ", "1.2\n", "", ".", "1.", ".2", "1234", "12a4.5678", "xoxp-1234.5678", "1,2",
      `${"1".repeat(21)}.2`,
    ]) expect(CLIENT_ID_RE.test(v), v).toBe(false);
  });
  it("has the one line of a wrong value", () => {
    expect(NOT_CLIENT_ID).toBe("This is not a Client ID. Do not paste the Client Secret.");
  });
});

describe("ownReturn", () => {
  it("https at any host returns straight to the console", () => {
    expect(ownReturn("https://box.example.com")).toEqual({ direct: true, redirectUri: "https://box.example.com/slack/return" });
    expect(ownReturn("https://box.example.com/")).toEqual({ direct: true, redirectUri: "https://box.example.com/slack/return" });
    expect(ownReturn("https://10.0.0.5:8443")).toEqual({ direct: true, redirectUri: "https://10.0.0.5:8443/slack/return" });
    expect(RETURN_PATH).toBe("/slack/return");
  });
  it("http on localhost or 127.0.0.1 at any port returns straight to the console", () => {
    expect(ownReturn("http://localhost:3100")).toEqual({ direct: true, redirectUri: "http://localhost:3100/slack/return" });
    expect(ownReturn("http://localhost:4123")).toEqual({ direct: true, redirectUri: "http://localhost:4123/slack/return" });
    expect(ownReturn("http://127.0.0.1:3100")).toEqual({ direct: true, redirectUri: "http://127.0.0.1:3100/slack/return" });
    expect(ownReturn("http://127.0.0.1:9000")).toEqual({ direct: true, redirectUri: "http://127.0.0.1:9000/slack/return" });
  });
  it("any other http address returns to the page of choibot.com", () => {
    for (const o of ["http://10.0.0.5:3100", "http://box.local", "http://box.example.com", "http://192.168.1.20:3100"]) {
      expect(ownReturn(o), o).toEqual({ direct: false, redirectUri: SLACK_RETURN_PAGE });
    }
    expect(SLACK_RETURN_PAGE).toBe("https://choibot.com/slack/return");
    expect(ownReturn("http://box.local", "https://test.example.com/slack/return")).toEqual({ direct: false, redirectUri: "https://test.example.com/slack/return" });
  });
  it("is null for an address that is not a page origin", () => {
    for (const o of [
      "ftp://box.example.com", "file:///etc/passwd", "javascript:alert(1)",
      "https://box.example.com/console", "http://localhost:3100/x",
      "https://user:pass@box.example.com", "https://user@box.example.com",
      "https://box.example.com/?a=1", "https://box.example.com/#x",
      "box.example.com", "not an address", "",
    ]) expect(ownReturn(o), o).toBeNull();
  });
});

describe("ownManifest", () => {
  const uri = "https://box.example.com/slack/return";
  const text = ownManifest(uri);
  const lines = text.split("\n");
  // The lines of one block: the lines after `head` that are deeper than it.
  const block = (head: string): string[] => {
    const i = lines.indexOf(head);
    expect(i, head).toBeGreaterThanOrEqual(0);
    const depth = head.length - head.trimStart().length;
    const out: string[] = [];
    for (const l of lines.slice(i + 1)) {
      if (l.trim() === "" || l.length - l.trimStart().length <= depth) break;
      out.push(l);
    }
    return out;
  };

  it("names ChoiBot with the exact description", () => {
    expect(block("display_information:")).toEqual([
      "  name: ChoiBot",
      "  description: Sends your new Slack to-dos to ChoiBot. You confirm each task there.",
    ]);
    expect(APP_DESCRIPTION).toBe("Sends your new Slack to-dos to ChoiBot. You confirm each task there.");
  });
  it("asks for the two user scopes only: no bot scope, no history scope", () => {
    expect(block("  scopes:")).toEqual(["    user:", "      - todos:read", "      - todos:write"]);
    expect(block("    user:")).toEqual(["      - todos:read", "      - todos:write"]);
    expect(text).not.toMatch(/\bbot\b/);
    expect(text).not.toContain(":history");
    expect(text).not.toMatch(/chat:|channels:|users:|im:|groups:/);
  });
  it("has PKCE on, token rotation off and exactly one return address", () => {
    expect(lines).toContain("  pkce_enabled: true");
    expect(lines).toContain("  token_rotation_enabled: false");
    expect(block("  redirect_urls:")).toEqual([`    - ${uri}`]);
    expect(lines.filter((l) => l.trimStart().startsWith("- ") && l.includes("://"))).toEqual([`    - ${uri}`]);
  });
  it("puts the given address in the return list", () => {
    expect(block("  redirect_urls:")).toEqual([`    - ${uri}`]);
    expect(ownManifest("http://localhost:3100/slack/return").split("\n")).toContain("    - http://localhost:3100/slack/return");
  });
});

describe("splitCopied", () => {
  it("splits the text of the copy step at its last ~, and trims it", () => {
    expect(splitCopied(" 1.2.abc~p.nonce \n")).toEqual({ code: "1.2.abc", state: "p.nonce" });
    expect(splitCopied("a~b~c")).toEqual({ code: "a~b", state: "c" });
    expect(splitCopied("1.2.abc~")).toEqual({ code: "1.2.abc", state: "" });
  });
  it("a text with no ~ gives the code alone", () => {
    expect(splitCopied("1.2.abc")).toEqual({ code: "1.2.abc" });
    expect(splitCopied("")).toEqual({ code: "" });
  });
});
