import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import { branchOf, detailActions, githubUrl, localPrHref, openLinkAttrs, PR_WAIT_TEXT, prFacts, prSlug, prWait, recommendLine, replyValue } from "./queueDetail";

const OPTS = [{ key: "A", label: "a" }, { key: "B", label: "b" }];
const item = (o: Partial<QueueItem>): QueueItem => ({ id: "q1", kind: "choice", agentId: "worker-1", choice: { options: OPTS }, ...o }) as QueueItem;
const rec = { value: "B", why: "w", ruleIds: ["r_ab12c"], by: "fleet-master", at: 1 };
const ids = (i: QueueItem, ro = false) => detailActions(i, ro).map((a) => a.id);

describe("detailActions", () => {
  it("a service ticket: its block has the buttons; only a failed one can be withdrawn", () => {
    expect(ids(item({ kind: "service", choice: undefined, service: { what: "start", name: "web" } }))).toEqual([]);
    expect(ids(item({ kind: "service", choice: undefined, service: { what: "failed", name: "web" } }))).toEqual(["withdraw"]);
    expect(ids(item({ kind: "service", choice: undefined, service: { what: "failed", name: "web" } }), true)).toEqual([]);
  });
  it("pr: no approve (decision 60): changes, snooze, withdraw", () => {
    expect(ids(item({ kind: "pr" }))).toEqual(["changes", "snooze", "withdraw"]);
    expect(ids(item({ kind: "pr", pr: { local: { repo: "r", branch: "agent/x" } } }))).toEqual(["changes", "snooze", "withdraw"]);
  });
  it("preview: looks good label", () => {
    const a = detailActions(item({ kind: "preview" }), false);
    expect(a[0]).toMatchObject({ id: "approve", label: "Looks good" });
  });
  it("doc: Looks good and Request changes, as a preview; never an accept", () => {
    expect(detailActions(item({ kind: "doc", choice: undefined }), false)).toEqual([
      { id: "approve", label: "Looks good", key: "a" },
      { id: "changes", label: "Request changes", key: "c" },
      { id: "snooze", label: "Snooze 1 h", key: "s" },
      { id: "withdraw", label: "Withdraw" },
    ]);
    expect(ids(item({ kind: "doc", choice: undefined, recommend: rec }))).not.toContain("accept");
  });
  it("choice: reply, snooze, withdraw (options are the radio list); accept when recommended", () => {
    expect(ids(item({}))).toEqual(["reply", "snooze", "withdraw"]);
    expect(ids(item({ recommend: rec }))).toEqual(["accept", "reply", "snooze", "withdraw"]);
  });
  it("a Slack to-do's ticket: no Withdraw (its option Close does the same)", () => {
    expect(ids(item({ agentId: "fleet-master", slack: { ref: "sk_abcdef", text: "Fix the report" } }))).toEqual(["reply", "snooze"]);
  });
  it("a rule suggestion's reply is labelled Edit", () => {
    expect(detailActions(item({ agentId: "console", rule: { id: "r_aaaaa" } }), false)[0]).toMatchObject({ id: "reply", label: "Edit" });
    expect(detailActions(item({}), false)[0]).toMatchObject({ id: "reply", label: "Reply" });
  });
  it("question: accept only when recommended", () => {
    expect(ids(item({ kind: "question" }))).toEqual(["reply", "snooze", "withdraw"]);
    expect(ids(item({ kind: "question", recommend: rec }))).toEqual(["accept", "reply", "snooze", "withdraw"]);
  });
  it("a pin item offers Pin and No, no Reply", () => {
    const pin = item({ kind: "question", choice: undefined, pin: { widget: "rate-x" } });
    expect(detailActions(pin, false)).toEqual([
      { id: "pin", label: "Pin", key: "p" },
      { id: "no", label: "No", key: "n" },
      { id: "snooze", label: "Snooze 1 h", key: "s" },
      { id: "withdraw", label: "Withdraw" },
    ]);
    // A suggestion never answers it: no accept, even with a recommend on the item.
    expect(ids(item({ kind: "question", choice: undefined, pin: { widget: "rate-x" }, recommend: rec }))).toEqual(["pin", "no", "snooze", "withdraw"]);
    expect(ids(pin, true)).toEqual([]);
  });
  it("a site item offers Keep and No, or Replace and No for a new version; Keep and Replace have no key", () => {
    const facts = { id: "s00000001", files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 };
    const site = item({ kind: "site", choice: undefined, site: facts });
    expect(detailActions(site, false)).toEqual([
      { id: "keep", label: "Keep" },
      { id: "no", label: "No", key: "n" },
      { id: "snooze", label: "Snooze 1 h", key: "s" },
      { id: "withdraw", label: "Withdraw" },
    ]);
    const next = item({ kind: "site", choice: undefined, site: { ...facts, replaces: "s00000002" }, recommend: rec });
    expect(detailActions(next, false).slice(0, 2)).toEqual([{ id: "replace", label: "Replace" }, { id: "no", label: "No", key: "n" }]);
    expect(ids(next)).toEqual(["replace", "no", "snooze", "withdraw"]);
    expect(ids(site, true)).toEqual([]);
  });
  it("a notice: Done first, then the reply; never an accept and no Withdraw; another question of the console has no Done", () => {
    const notice = item({ kind: "question", choice: undefined, agentId: "console", createdBy: { agentId: "console", kind: "script" } });
    expect(detailActions(notice, false)).toEqual([
      { id: "approve", label: "Done", key: "a" },
      { id: "reply", label: "Reply", key: "r" },
      { id: "snooze", label: "Snooze 1 h", key: "s" },
    ]);
    expect(replyValue(notice)).toBe("reply");
    expect(ids(notice, true)).toEqual([]);
    expect(ids({ ...notice, createdBy: { agentId: "console", kind: "console" } })).toEqual(["reply", "snooze", "withdraw"]);
  });
  it("decision 39: no accept for a persistent agent's item", () => {
    expect(ids(item({ recommend: rec, agentId: "fleet-master" }))).not.toContain("accept");
  });
  it("read-only: no actions", () => {
    expect(ids(item({ kind: "pr" }), true)).toEqual([]);
  });
});

describe("prWait (decision 60: the state of an open pr item in place of Approve)", () => {
  it("a PR url: the hint names the PR; the action is the PR on GitHub, in a new tab", () => {
    expect(PR_WAIT_TEXT).toBe("Not merged yet");
    expect(prWait(item({ kind: "pr", pr: { url: "https://github.com/o/r/pull/3", number: 3 } }))).toEqual({
      what: "PR #3", hint: "This item closes when PR #3 is merged.", open: "Open PR #3", href: "https://github.com/o/r/pull/3", newTab: true,
    });
  });
  it("a url that is not a GitHub one gives the state and no link", () => {
    const w = prWait(item({ kind: "pr", pr: { url: "https://example.com/x/1", number: 1 } }));
    expect(w).toEqual({ what: "PR #1", hint: "This item closes when PR #1 is merged.", open: "Open PR #1" });
    expect(openLinkAttrs(w)).toBeNull();
  });
  it("a local branch: the action is the agent's Reconcile panel", () => {
    expect(prWait(item({ kind: "pr", agentId: "a1", pr: { local: { repo: "r", branch: "agent/x" } } }))).toEqual({
      what: "branch agent/x", hint: "This item closes when the branch is merged.", open: "Open Reconcile", href: "/#agent=a1&reconcile",
    });
  });
  it("none for the other kinds", () => {
    for (const kind of ["choice", "question", "preview", "doc"] as const) expect(prWait(item({ kind })), kind).toBeNull();
  });
});

describe("the Open link of a pr item", () => {
  const pr = (url: string) => item({ kind: "pr", agentId: "a1", pr: { url, number: 7 } });
  it("the PR opens on GitHub in a new tab: the url, target and rel", () => {
    expect(openLinkAttrs(prWait(pr("https://github.com/Octo-owner/choibot/pull/7")))).toEqual({
      href: "https://github.com/Octo-owner/choibot/pull/7", target: "_blank", rel: "noopener noreferrer",
    });
  });
  it("never the console's own GitHub tab route", () => {
    expect(openLinkAttrs(prWait(pr("https://github.com/o/r/pull/7")))?.href.startsWith("/#")).toBe(false);
  });
  it("a local branch: Reconcile, inside the console (this tab)", () => {
    const w = prWait(item({ kind: "pr", agentId: "a1", pr: { local: { repo: "r", branch: "agent/x" } } }));
    expect(openLinkAttrs(w)).toEqual({ href: "/#agent=a1&reconcile" });
  });
  it("no link for a url that is not https://github.com/", () => {
    const bad = [
      "http://github.com/o/r/pull/7", "https://example.com/o/r/pull/7", "https://github.com.evil.example/o/r/pull/7",
      "https://evil.example/github.com/o/r/pull/7", "https://github.com@evil.example/o/r/pull/7", "https://user:pw@github.com/o/r/pull/7",
      "https://github.com:8443/o/r/pull/7", "https://gist.github.com/o/1", "javascript:alert(1)", "//github.com/o/r/pull/7", "/#pr=o/r/7", "",
    ];
    for (const url of bad) {
      expect(githubUrl(url), url).toBeNull();
      expect(openLinkAttrs(prWait(pr(url))), url).toBeNull();
    }
  });
  it("githubUrl keeps a GitHub url (the host in any case) and nothing else", () => {
    expect(githubUrl("https://github.com/o/r/pull/7")).toBe("https://github.com/o/r/pull/7");
    expect(githubUrl("https://GitHub.com/o/r/pull/7#issuecomment-1")).toBe("https://github.com/o/r/pull/7#issuecomment-1");
  });
  it("no link without a state", () => expect(openLinkAttrs(null)).toBeNull());
});

describe("replyValue", () => {
  it("changes for pr/preview, reply for choice and question", () => {
    expect(replyValue(item({ kind: "pr" }))).toBe("changes");
    expect(replyValue(item({ kind: "preview" }))).toBe("changes");
    expect(replyValue(item({ kind: "doc" }))).toBe("changes");
    expect(replyValue(item({ kind: "choice" }))).toBe("reply");
    expect(replyValue(item({ kind: "question" }))).toBe("reply");
  });
});

describe("recommendLine", () => {
  it("star line with its rule", () => {
    expect(recommendLine(item({ recommend: rec }))).toBe("Master suggests B — rule r_ab12c");
    expect(recommendLine(item({ recommend: { ...rec, by: "coordinator" } }))).toBe("Coordinator suggests B — rule r_ab12c");
    expect(recommendLine(item({ recommend: { ...rec, ruleIds: ["r_1", "r_2"] } }))).toBe("Master suggests B — rule r_1, r_2");
    expect(recommendLine(item({ recommend: { ...rec, ruleIds: [] } }))).toBe("Master suggests B");
  });
  it("none without a recommendation, and none for a persistent agent (decision 39)", () => {
    expect(recommendLine(item({}))).toBeNull();
    expect(recommendLine(item({ recommend: rec, agentId: "fleet-master" }))).toBeNull();
  });
});

describe("prFacts / localPrHref", () => {
  it("remote pr: checks, mergeable, url", () => {
    expect(prFacts(item({ kind: "pr", pr: { url: "https://github.com/o/r/pull/3", number: 3, checks: "success", mergeable: "MERGEABLE" } })))
      .toEqual({ checks: "success", mergeable: "MERGEABLE", url: "https://github.com/o/r/pull/3", number: 3, slug: "o/r" });
  });
  it("prSlug: owner/name from a GitHub PR url (the diff API matches slugs), else null", () => {
    expect(prSlug("https://github.com/acme/demo/pull/7")).toBe("acme/demo");
    expect(prSlug("https://github.com/acme/demo.js/pull/7/files")).toBe("acme/demo.js");
    expect(prSlug("https://gitlab.com/acme/demo/pull/7")).toBeNull();
    expect(prSlug("https://github.com/acme/pull/7")).toBeNull();
    expect(prSlug("javascript:alert(1)")).toBeNull();
    expect(prFacts(item({ kind: "pr", pr: { url: "https://x/1", number: 1 } }))).toEqual({ url: "https://x/1", number: 1 });
  });
  it("local pr: branch and reconcile link", () => {
    const i = item({ kind: "pr", agentId: "a1", pr: { local: { repo: "demo", branch: "feat/x" } } });
    expect(prFacts(i)).toEqual({ branch: "feat/x" });
    expect(localPrHref(i)).toBe("/#agent=a1&reconcile");
  });
  it("no pr payload", () => {
    expect(prFacts(item({ kind: "question" }))).toBeNull();
    expect(localPrHref(item({ kind: "pr", pr: { url: "https://x/1", number: 1 } }))).toBeNull();
  });
});

describe("branchOf: the branch of a ticket with no PR url", () => {
  it("a branch ticket gives its repo folder and branch; a GitHub ticket and no pr give null", () => {
    const local = item({ kind: "pr", agentId: "w1", pr: { local: { repo: "my-project", branch: "agent/x" } } });
    expect(branchOf(local)).toEqual({ repo: "my-project", branch: "agent/x" });
    expect(branchOf(item({ kind: "pr", pr: { url: "https://github.com/o/r/pull/3", number: 3 } }))).toBeNull();
    expect(branchOf(item({}))).toBeNull();
    // The facts and the wait of a branch ticket stay as they are.
    expect(prFacts(local)).toEqual({ branch: "agent/x" });
    expect(prWait(local)).toEqual({ what: "branch agent/x", hint: "This item closes when the branch is merged.", open: "Open Reconcile", href: "/#agent=w1&reconcile" });
  });
});

describe("a secret ticket's actions", () => {
  const sec = item({ kind: "question", choice: undefined, secret: { name: "WEATHER_API_KEY" }, recommend: rec });
  it("Save secret [s] · No [n], Snooze with no key, Withdraw; no reply, no accept; nothing read-only but Snooze", () => {
    expect(detailActions(sec, false)).toEqual([
      { id: "save", label: "Save secret", key: "s" }, { id: "no", label: "No", key: "n" }, { id: "snooze", label: "Snooze 1 h" }, { id: "withdraw", label: "Withdraw" },
    ]);
    expect(ids(sec, true)).not.toContain("save");
    expect(ids(sec, true)).not.toContain("reply");
  });
});
