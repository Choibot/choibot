// src/components/QueueMerge.test.ts — the Merge button of a branch ticket (a repo with no GitHub):
// its label from the base of the last read, no method menu, no button when the branch is not in
// the repo folder, a disabled button when it is in its base already, and the confirm line.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { QueueItem } from "../../server/chief/queue/types";
import type { LocalMergeView } from "../../server/chief/queue/merge";
import { branchConfirmLine, branchLine, MergeButton, rememberBranch, rememberRefusal } from "./QueueMerge";

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

const HEAD = "b1c2d3e4f5".repeat(4);
const branchTicket = (id: string): QueueItem => ({
  id, kind: "pr", agentId: "w1", createdBy: { agentId: "w1", kind: "worker" }, repo: "my-project", area: "my-project", title: "t", body: "",
  createdAt: 10, updatedAt: 10, status: "open", blocking: false, history: [], answerSeq: 0,
  pr: { local: { repo: "my-project", branch: "agent/x" } },
} as QueueItem);
const view = (o: Partial<LocalMergeView["local"]> = {}, blocked: LocalMergeView["blocked"] = null): LocalMergeView => ({
  local: { branch: "agent/x", base: "main", head: HEAD, ahead: 2, behind: 0, merged: false, ...o }, blocked, checks: null,
});
const draw = (i: QueueItem, readOnly = false, phone = false) =>
  renderToStaticMarkup(createElement(MergeButton, { item: i, readOnly, userAuth: "log", phone }));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>.*?<\/button>/g)].map((m) => m[0]);

describe("MergeButton: a branch ticket", () => {
  it("the label names the base of the read; one button, no method menu, the m key hint", () => {
    rememberBranch("qb1", view());
    const html = draw(branchTicket("qb1"));
    const bs = buttons(html);
    expect(bs).toHaveLength(1);
    expect(bs[0]).toMatch(/>Merge into main<kbd[^>]*>m<\/kbd><\/button>/);
    expect(bs[0]).not.toContain("disabled");
    expect(bs[0]).toContain('aria-label="Merge branch agent/x into main"');
    expect(html).not.toContain('aria-haspopup="menu"');
    expect(html).toContain('data-merge=""');
    // A phone shows no key hint, as on a GitHub ticket.
    expect(draw(branchTicket("qb1"), false, true)).not.toContain("<kbd");
    // Another base gives another label.
    rememberBranch("qb2", view({ base: "trunk" }));
    expect(draw(branchTicket("qb2"), false, true)).toContain(">Merge into trunk</button>");
  });

  it("before the first read: a plain Merge, so a press reads the facts", () => {
    const bs = buttons(draw(branchTicket("qb-none"), false, true));
    expect(bs).toHaveLength(1);
    expect(bs[0]).toContain(">Merge</button>");
    expect(bs[0]).not.toContain("disabled");
  });

  it("the branch is not in the repo folder (or no base): no button", () => {
    rememberBranch("qb3", view({ head: null }, { why: "state", text: "The branch agent/x is not in your repo folder." }));
    expect(buttons(draw(branchTicket("qb3")))).toEqual([]);
    rememberBranch("qb4", view({ base: "" }));
    expect(buttons(draw(branchTicket("qb4")))).toEqual([]);
  });

  it("the branch is in its base already: the button is off, with the reason as its title", () => {
    rememberBranch("qb5", view({ merged: true, ahead: 0 }, { why: "merged", text: "Branch agent/x is already in main." }));
    const bs = buttons(draw(branchTicket("qb5")));
    expect(bs).toHaveLength(1);
    expect(bs[0]).toContain("disabled");
    expect(bs[0]).toContain('title="Branch agent/x is already in main."');
    expect(bs[0]).toContain(">Merge into main</button>");
  });

  it("read-only: a disabled Merge with the pairing sentence, as for a GitHub ticket", () => {
    const bs = buttons(draw(branchTicket("qb-ro"), true));
    expect(bs).toHaveLength(1);
    expect(bs[0]).toContain("disabled");
    expect(bs[0]).toMatch(/title="Merge needs a paired device/);
    expect(bs[0]).toContain(">Merge</button>");
  });

  it("a GitHub ticket keeps its own button", () => {
    const gh = { ...branchTicket("qg1"), pr: { url: "https://github.com/acme/shop/pull/12", number: 12, mergeable: "MERGEABLE" } } as QueueItem;
    const html = draw(gh);
    expect(html).toContain('aria-label="Merge PR #12"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).not.toContain("Merge into");
  });
});

describe("branchConfirmLine", () => {
  it("the branch, its commits and the short head", () => {
    expect(branchConfirmLine(view().local)).toBe("Branch agent/x · 2 commits · b1c2d3e");
    expect(branchConfirmLine(view({ ahead: 1 }).local)).toBe("Branch agent/x · 1 commit · b1c2d3e");
  });
});

describe("MergeButton: a branch that the server refused", () => {
  const LINE = "This branch is not the branch of the ticket's helper.";
  it("no Merge while the refusal stands; a later good read brings Merge back", () => {
    rememberRefusal("qr1", LINE);
    expect(buttons(draw(branchTicket("qr1")))).toEqual([]);
    rememberBranch("qr1", view());
    const bs = buttons(draw(branchTicket("qr1")));
    expect(bs).toHaveLength(1);
    expect(bs[0]).toContain(">Merge into main<");
  });

  it("read-only keeps its disabled Merge with the pairing sentence", () => {
    rememberRefusal("qr2", LINE);
    const bs = buttons(draw(branchTicket("qr2"), true));
    expect(bs).toHaveLength(1);
    expect(bs[0]).toContain("disabled");
    expect(bs[0]).toMatch(/title="Merge needs a paired device/);
  });
});

describe("branchLine", () => {
  const blocked = { text: "Branch agent/x is already in main." };
  it("the refusal is the state line, before an error, a note and a block", () => {
    expect(branchLine({ readOnly: false, refused: "R", error: "E", note: "N", blocked })).toBe("R");
    expect(branchLine({ readOnly: false, refused: null, error: "E", note: "N", blocked })).toBe("E");
    expect(branchLine({ readOnly: false, refused: null, error: null, note: "N", blocked })).toBe("N");
    expect(branchLine({ readOnly: false, refused: null, error: null, note: null, blocked })).toBe(blocked.text);
    expect(branchLine({ readOnly: false, refused: null, error: null, note: null, blocked: null })).toBeNull();
  });
  it("read-only has no state line", () => {
    expect(branchLine({ readOnly: true, refused: "R", error: "E", note: null, blocked: null })).toBeNull();
  });
});
