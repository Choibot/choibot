import { describe, expect, it } from "vitest";
import { slackDueWords, slackLink } from "./slackTodo";

describe("slackDueWords", () => {
  const now = new Date(2026, 11, 9, 15, 0);
  const at = (d: number, h = 10) => new Date(2026, 11, d, h).getTime() / 1000;
  it("says today, tomorrow, or the day", () => {
    expect(slackDueWords(at(9, 23), now)).toBe("due today");
    expect(slackDueWords(at(10, 1), now)).toBe("due tomorrow");
    expect(slackDueWords(at(12), now)).toBe("due 12 Dec");
    expect(slackDueWords(at(8), now)).toBe("due 8 Dec");
  });
});

describe("slackLink", () => {
  it("keeps a slack.com https address only", () => {
    expect(slackLink("https://acme.slack.com/archives/C1/p1")).toBe("https://acme.slack.com/archives/C1/p1");
    expect(slackLink("https://slack.com/x")).toBe("https://slack.com/x");
    for (const bad of [undefined, "", "http://acme.slack.com/x", "https://slack.com.evil.example/x", "https://evilslack.com/x", "javascript:alert(1)", "not a url"]) {
      expect(slackLink(bad), String(bad)).toBeNull();
    }
  });
});
