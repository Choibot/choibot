import { describe, expect, it } from "vitest";
import { isPersistentAgentId } from "../kinds.js";
import { newItemId, type QueueItem } from "./types.js";
import { BODY_MAX, bodyLength, isHttpUrl, parseAddInput, parseRecommend, SECRET_SAVE_ROUTE, validateUserAnswer } from "./schema.js";
import { SECRET_ERR } from "../../secrets/rules.js";
import { RICH_BODY_MAX } from "./rich.js";

const noPreview = { previewEnabled: false };
const opts = [{ key: "A", label: "Flat" }, { key: "B", label: "Registry", detail: "driven" }];
const item = (kind: QueueItem["kind"]): QueueItem => ({
  id: "q7k2m9x1a", kind, agentId: "a1", createdBy: { agentId: "a1", kind: "worker" }, repo: "r", area: "r",
  title: "t", body: "b", createdAt: 1, updatedAt: 1, status: "open", blocking: true, history: [], answerSeq: 0,
  ...(kind === "choice" ? { choice: { options: opts } } : {}),
});

describe("newItemId / isPersistentAgentId", () => {
  it("makes q + 8 base36", () => { expect(newItemId()).toMatch(/^q[0-9a-z]{8}$/); });
  it("flags persistent agent ids", () => {
    expect(isPersistentAgentId("fleet-master")).toBe(true);
    expect(isPersistentAgentId("cron-master")).toBe(true);
    expect(isPersistentAgentId("lead-app")).toBe(true);
    expect(isPersistentAgentId("worker-1")).toBe(false);
  });
});

describe("isHttpUrl", () => {
  it("accepts http(s) only", () => {
    expect(isHttpUrl("https://x.dev/a")).toBe(true);
    expect(isHttpUrl("http://x.dev")).toBe(true);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("nope")).toBe(false);
  });
});

describe("parseAddInput", () => {
  it("accepts valid choice, pr, question", () => {
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: opts }, noPreview).ok).toBe(true);
    expect(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { url: "https://github.com/o/r/pull/3" } }, noPreview).ok).toBe(true);
    expect(parseAddInput({ kind: "question", title: "t", body: "b" }, noPreview).ok).toBe(true);
    expect(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { branch: "agent/x" } }, noPreview).ok).toBe(true);
  });
  it("rejects bad fields", () => {
    expect(parseAddInput({ kind: "question", title: "x".repeat(81), body: "b" }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "question", title: "t", body: "x".repeat(1501) }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "question", title: "t", body: "b", options: opts }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "choice", title: "t", body: "b" }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: [opts[0]] }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: [{ key: "B", label: "x" }, { key: "A", label: "y" }] }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { url: "https://github.com/o/r/issues/1" } }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "pr", title: "t", body: "b" }, noPreview).ok).toBe(false);
    expect(parseAddInput({ kind: "question", title: "t", body: "b", pr: { branch: "x" } }, noPreview).ok).toBe(false);
    expect(parseAddInput("x", noPreview).ok).toBe(false);
  });
  it("refuses preview in 2a", () => {
    const r = parseAddInput({ kind: "preview", title: "t", body: "b", preview: { images: [] } }, noPreview);
    expect(r).toEqual({ ok: false, error: "preview items arrive in Phase 2b" });
  });
  it("a pr item may carry screenshots (decision 65); a choice or a question may not", () => {
    const e = { previewEnabled: true };
    const pr = { kind: "pr", title: "t", body: "b", pr: { url: "https://github.com/o/r/pull/7" } };
    expect(parseAddInput({ ...pr, preview: { images: [".choibot/previews/a-1.png"] } }, e)).toEqual({
      ok: true, value: { kind: "pr", title: "t", body: "b", pr: { url: "https://github.com/o/r/pull/7" }, preview: { images: [".choibot/previews/a-1.png"] } },
    });
    expect(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { branch: "agent/x" }, preview: { images: ["a.png"], url: "https://x.dev" } }, e).ok).toBe(true);
    expect(parseAddInput(pr, e).ok).toBe(true); // screenshots stay optional on a pr item
    expect(parseAddInput({ ...pr, preview: { images: [] } }, e).ok).toBe(false);
    expect(parseAddInput({ ...pr, preview: { images: ["a.png"], url: "javascript:alert(1)" } }, e).ok).toBe(false);
    expect(parseAddInput({ kind: "question", title: "t", body: "b", preview: { images: ["a.png"] } }, e)).toEqual({ ok: false, error: "preview: is only for preview and pr items" });
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: opts, preview: { images: ["a.png"] } }, e).ok).toBe(false);
    // The relay's own add (no screenshots are served there) refuses them on a pr item too.
    expect(parseAddInput({ ...pr, preview: { images: ["a.png"] } }, noPreview)).toEqual({ ok: false, error: "screenshots arrive in Phase 2b" });
    expect(parseAddInput(pr, noPreview).ok).toBe(true);
  });
  it("checks preview url when enabled", () => {
    const base = { kind: "preview", title: "t", body: "b" };
    const e = { previewEnabled: true };
    expect(parseAddInput({ ...base, preview: { images: ["/a.png"], url: "javascript:alert(1)" } }, e).ok).toBe(false);
    expect(parseAddInput({ ...base, preview: { images: ["/a.png"], url: "https://x.dev" } }, e).ok).toBe(true);
  });
});

describe("parseAddInput html (the rich part)", () => {
  const q = { kind: "question", title: "t", body: "b" };
  it("any kind takes one html file, with an optional height", () => {
    expect(parseAddInput({ ...q, html: { file: ".choibot/tickets/a.html" } }, noPreview)).toEqual({ ok: true, value: { ...q, html: { file: ".choibot/tickets/a.html" } } });
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: opts, html: { file: "a.html", height: 420 } }, noPreview)).toMatchObject({ ok: true, value: { html: { file: "a.html", height: 420 } } });
    expect(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { branch: "agent/x" }, html: { file: "a.html" } }, noPreview).ok).toBe(true);
  });
  it("the body stays required: with a page it is the short summary", () => {
    expect(parseAddInput({ kind: "question", title: "t", body: "  ", html: { file: "a.html" } }, noPreview)).toEqual({ ok: false, error: "body: is required with html: write a short summary (what it is, the one or two facts that decide, what to answer)" });
    expect(parseAddInput({ ...q, body: "x".repeat(1501), html: { file: "a.html" } }, noPreview)).toEqual({ ok: false, error: "body: must be at most 1500 characters" });
  });
  // The owner's ask of 2026-11-26: one main form per ticket. With a page, the page carries the
  // content and the body is a short summary; a body over the limit is refused at add time.
  it("with a page, a body over the summary limit is refused with what to do; a body at the limit passes", () => {
    expect(RICH_BODY_MAX).toBe(500);
    expect(parseAddInput({ ...q, body: "x".repeat(RICH_BODY_MAX), html: { file: "a.html" } }, noPreview)).toEqual({ ok: true, value: { ...q, body: "x".repeat(RICH_BODY_MAX), html: { file: "a.html" } } });
    expect(parseAddInput({ ...q, body: "x".repeat(RICH_BODY_MAX + 1), html: { file: "a.html" } }, noPreview)).toEqual({
      ok: false,
      error: "body: with a page, the body is a short summary of at most 500 characters (this one has 501). "
        + "Write what it is, the one or two facts that decide and what to answer; keep the rest in the page only. "
        + "Or remove the page and keep the body (at most 1500).",
    });
    for (const k of [{ kind: "choice", title: "t", options: opts }, { kind: "pr", title: "t", pr: { branch: "agent/x" } }]) {
      expect(parseAddInput({ ...k, body: "x".repeat(1400), html: { file: "a.html" } }, noPreview)).toMatchObject({ ok: false, error: expect.stringContaining("(this one has 1400)") });
    }
  });
  it("without a page the body keeps its limit of 1500, also with screenshots", () => {
    expect(parseAddInput({ ...q, body: "x".repeat(BODY_MAX) }, noPreview).ok).toBe(true);
    expect(parseAddInput({ ...q, body: "x".repeat(BODY_MAX + 1) }, noPreview)).toEqual({ ok: false, error: "body: must be at most 1500 characters" });
    const pr = { kind: "pr", title: "t", body: "x".repeat(BODY_MAX), pr: { url: "https://github.com/o/r/pull/7" }, preview: { images: [".choibot/previews/a-1.png"] } };
    expect(parseAddInput(pr, { previewEnabled: true }).ok).toBe(true);
  });
  // One count for both limits (bodyLength, the UTF-16 length that zod's .max used): a body that
  // passes one limit is never refused by the other for another count.
  it("counts the body one way for both limits", () => {
    expect(bodyLength("😀")).toBe(2);
    expect(parseAddInput({ ...q, body: "😀".repeat(BODY_MAX / 2) }, noPreview).ok).toBe(true);
    expect(parseAddInput({ ...q, body: "😀".repeat(BODY_MAX / 2 + 1) }, noPreview).ok).toBe(false);
    expect(parseAddInput({ ...q, body: "😀".repeat(RICH_BODY_MAX / 2), html: { file: "a.html" } }, noPreview).ok).toBe(true);
    expect(parseAddInput({ ...q, body: "😀".repeat(RICH_BODY_MAX / 2 + 1), html: { file: "a.html" } }, noPreview)).toMatchObject({ ok: false, error: expect.stringContaining("(this one has 502)") });
  });
  it("rejects a bad shape", () => {
    for (const html of [{}, { file: "" }, { file: 1 }, { file: "a.html", height: 20 }, { file: "a.html", height: 5000 }, { file: "a.html", height: 1.5 }, { file: "a.html", url: "https://x" }, "a.html", [{ file: "a.html" }]]) {
      expect(parseAddInput({ ...q, html }, noPreview).ok).toBe(false);
    }
  });
});

describe("parseAddInput doc (the document ticket)", () => {
  const d = { kind: "doc", title: "Notes", body: "What it is and what to answer.", doc: { file: "notes/a.md" } };
  it("takes one document file and a short body", () => {
    expect(parseAddInput(d, noPreview)).toEqual({ ok: true, value: d });
    expect(parseAddInput({ ...d, blocking: true }, noPreview)).toEqual({ ok: true, value: { ...d, blocking: true } });
  });
  it("needs doc for kind doc and refuses it for each other kind", () => {
    expect(parseAddInput({ kind: "doc", title: "t", body: "b" }, noPreview)).toEqual({ ok: false, error: "doc: is required for doc items" });
    const others = [
      { kind: "question", title: "t", body: "b" },
      { kind: "choice", title: "t", body: "b", options: opts },
      { kind: "pr", title: "t", body: "b", pr: { branch: "agent/x" } },
      { kind: "preview", title: "t", body: "b", preview: { images: ["a.png"] } },
    ];
    for (const k of others) {
      expect(parseAddInput({ ...k, doc: { file: "a.md" } }, { previewEnabled: true })).toEqual({ ok: false, error: "doc: is only for doc items" });
    }
  });
  it("takes no html, preview, options or pr", () => {
    expect(parseAddInput({ ...d, html: { file: "a.html" } }, noPreview)).toEqual({ ok: false, error: "html: is not for doc items" });
    expect(parseAddInput({ ...d, preview: { images: ["a.png"] } }, { previewEnabled: true })).toEqual({ ok: false, error: "preview: is only for preview and pr items" });
    expect(parseAddInput({ ...d, options: opts }, noPreview)).toEqual({ ok: false, error: "options: is only for choice items" });
    expect(parseAddInput({ ...d, pr: { branch: "agent/x" } }, noPreview)).toEqual({ ok: false, error: "pr: is only for pr items" });
  });
  it("needs a body of at most the summary limit", () => {
    expect(parseAddInput({ ...d, body: "  " }, noPreview)).toEqual({ ok: false, error: "body: is required with a document: write a short summary (what it is, the one or two facts that decide, what to answer)" });
    expect(parseAddInput({ ...d, body: "x".repeat(RICH_BODY_MAX) }, noPreview).ok).toBe(true);
    expect(parseAddInput({ ...d, body: "x".repeat(RICH_BODY_MAX + 1) }, noPreview)).toEqual({
      ok: false,
      error: "body: with a document, the body is a short summary of at most 500 characters (this one has 501). "
        + "Write what it is, the one or two facts that decide and what to answer; keep the rest in the document only.",
    });
    expect(parseAddInput({ ...d, body: "x".repeat(BODY_MAX + 1) }, noPreview)).toEqual({ ok: false, error: "body: must be at most 1500 characters" });
  });
  it("doc.file is a strict object of 1 to 512 characters", () => {
    expect(parseAddInput({ ...d, doc: { file: "x".repeat(509) + ".md" } }, noPreview).ok).toBe(true);
    for (const doc of [{}, { file: "" }, { file: 1 }, { file: "x".repeat(510) + ".md" }, { file: "a.md", name: "b" }, "a.md", [{ file: "a.md" }], null]) {
      expect(parseAddInput({ ...d, doc }, noPreview).ok).toBe(false);
    }
  });
});

describe("validateUserAnswer", () => {
  it("validates doc as a review: approve, or changes with text", () => {
    expect(validateUserAnswer(item("doc"), { value: "approve" })).toEqual({ ok: true, value: "approve" });
    expect(validateUserAnswer(item("doc"), { value: "changes" })).toEqual({ ok: false, error: "changes needs text" });
    expect(validateUserAnswer(item("doc"), { value: "changes", text: "shorter" })).toEqual({ ok: true, value: "changes", text: "shorter" });
    expect(validateUserAnswer(item("doc"), { value: "reply", text: "x" }).ok).toBe(false);
    expect(validateUserAnswer(item("doc"), { value: "A" }).ok).toBe(false);
  });
  it("validates choice", () => {
    expect(validateUserAnswer(item("choice"), { value: "B" })).toEqual({ ok: true, value: "B" });
    expect(validateUserAnswer(item("choice"), { value: "G" }).ok).toBe(false);
    expect(validateUserAnswer(item("choice"), { value: "approve" }).ok).toBe(false);
    expect(validateUserAnswer(item("choice"), { value: "reply", text: "other" })).toEqual({ ok: true, value: "reply", text: "other" });
    expect(validateUserAnswer(item("choice"), { value: "reply" }).ok).toBe(false);
  });
  it("validates pr", () => {
    expect(validateUserAnswer(item("pr"), { value: "approve" }).ok).toBe(true);
    expect(validateUserAnswer(item("pr"), { value: "changes" }).ok).toBe(false);
    expect(validateUserAnswer(item("pr"), { value: "changes", text: "fix" }).ok).toBe(true);
  });
  it("validates question and limits", () => {
    expect(validateUserAnswer(item("question"), { value: "reply", text: "yes" }).ok).toBe(true);
    expect(validateUserAnswer(item("question"), { value: "reply", text: "x".repeat(1501) }).ok).toBe(false);
    expect(validateUserAnswer(item("question"), { value: "approve" }).ok).toBe(false);
  });
  it("refuses auto", () => {
    expect(validateUserAnswer(item("pr"), { auto: true, value: "approve" })).toEqual({ ok: false, error: '"auto" is a master-only verb' });
  });
});

describe("validateUserAnswer of a notice", () => {
  const notice: QueueItem = { ...item("question"), agentId: "console", createdBy: { agentId: "console", kind: "script" }, repo: "script/notice", area: "script/notice", blocking: false };
  it("takes Done with no text, or a text; nothing else", () => {
    expect(validateUserAnswer(notice, { value: "approve" })).toEqual({ ok: true, value: "approve" });
    expect(validateUserAnswer(notice, { value: "approve", text: " " })).toEqual({ ok: true, value: "approve" });
    expect(validateUserAnswer(notice, { value: "reply", text: "I freed 5 GB." })).toEqual({ ok: true, value: "reply", text: "I freed 5 GB." });
    expect(validateUserAnswer(notice, { value: "approve", text: "x" })).toEqual({ ok: false, error: "approve takes no text: send a text as reply" });
    expect(validateUserAnswer(notice, { value: "reply" })).toEqual({ ok: false, error: "reply needs text" });
    for (const value of ["changes", "A", "pin", "no", ""]) {
      expect(validateUserAnswer(notice, { value }), value).toEqual({ ok: false, error: "value must be approve or reply" });
    }
    for (const value of ["approve", "reply"]) {
      expect(validateUserAnswer(notice, { value, text: "x", images: ["d-0123456789abcdef.png"] }), value).toEqual({ ok: false, error: "a notice takes no files" });
    }
  });
  it("a question of an agent still takes only a reply", () => {
    expect(validateUserAnswer(item("question"), { value: "approve" })).toEqual({ ok: false, error: "value must be reply" });
    expect(validateUserAnswer({ ...notice, createdBy: { agentId: "console", kind: "console" } }, { value: "approve" })).toEqual({ ok: false, error: "value must be reply" });
  });
});

describe("parseRecommend", () => {
  it("validates choice and question", () => {
    expect(parseRecommend(item("choice"), { value: "A", why: "w", ruleIds: ["r_abc12"] }).ok).toBe(true);
    expect(parseRecommend(item("choice"), { value: "G", why: "w", ruleIds: ["r_abc12"] }).ok).toBe(false);
    expect(parseRecommend(item("question"), { value: "reply", why: "w", ruleIds: ["r_abc12"] }).ok).toBe(false);
    expect(parseRecommend(item("question"), { value: "Use the registry.", why: "w", ruleIds: ["r_abc12"] }).ok).toBe(true);
  });
  it("limits why and ruleIds", () => {
    const ids = ["r_aaaaa", "r_bbbbb", "r_ccccc", "r_ddddd", "r_eeeee", "r_fffff"];
    expect(parseRecommend(item("choice"), { value: "A", why: "w", ruleIds: ids }).ok).toBe(false);
    expect(parseRecommend(item("choice"), { value: "A", why: "w", ruleIds: [] }).ok).toBe(false);
    expect(parseRecommend(item("choice"), { value: "A", why: "w", ruleIds: ["bad"] }).ok).toBe(false);
    expect(parseRecommend(item("choice"), { value: "A", why: "x".repeat(301), ruleIds: ["r_abc12"] }).ok).toBe(false);
  });
});

const err = (r: { ok: boolean; error?: string }): string => (r.ok ? "" : (r as { error: string }).error);

describe("hardening", () => {
  const q = { kind: "question", title: "t", body: "b" };
  const mk = (extra: object) => parseAddInput({ kind: "choice", title: "t", body: "b", ...extra }, noPreview);
  it("bounds options", () => {
    const seven = "ABCDEFG".split("").map((key) => ({ key, label: "x" }));
    expect(err(mk({ options: seven }))).toMatch(/options/);
    expect(err(mk({ options: [{ key: "A", label: "x".repeat(41) }, { key: "B", label: "y" }] }))).toMatch(/label/);
    expect(err(mk({ options: [{ key: "A", label: "  " }, { key: "B", label: "y" }] }))).toMatch(/label/);
    expect(err(mk({ options: [{ key: "A", label: "x", detail: "d".repeat(201) }, { key: "B", label: "y" }] }))).toMatch(/detail/);
    expect(err(mk({ options: [{ key: "A", label: "x" }, { key: "A", label: "y" }] }))).toMatch(/key/);
  });
  it("rejects non-boolean blocking", () => {
    expect(err(parseAddInput({ ...q, blocking: "yes" }, noPreview))).toMatch(/blocking/);
  });
  it("validates pr.branch", () => {
    const pr = (p: object) => parseAddInput({ kind: "pr", title: "t", body: "b", pr: p }, noPreview);
    expect(err(pr({ branch: "-x" }))).toMatch(/branch/);
    expect(err(pr({ branch: "a..b" }))).toMatch(/branch/);
    expect(err(pr({ branch: "a b" }))).toMatch(/branch/);
    expect(err(pr({ url: "https://github.com/o/r/pull/1", branch: "agent/x" }))).toMatch(/not both/);
    expect(err(pr({}))).toMatch(/url or a branch/);
    expect(err(pr({ branch: "x".repeat(201) }))).toMatch(/branch/);
    expect(pr({ branch: " agent/x " })).toEqual({ ok: true, value: { kind: "pr", title: "t", body: "b", pr: { branch: "agent/x" } } });
  });
  it("bounds preview images and urls", () => {
    const pv = (p: object) => parseAddInput({ kind: "preview", title: "t", body: "b", preview: p }, { previewEnabled: true });
    expect(err(pv({ images: [] }))).toMatch(/images/);
    expect(err(pv({ images: Array(11).fill("/a.png") }))).toMatch(/images/);
    expect(pv({ images: Array(10).fill("/a.png") }).ok).toBe(true);
    expect(err(pv({ images: ["x".repeat(513)] }))).toMatch(/images/);
    expect(err(pv({ images: ["/a.png"], url: "https://x.dev/" + "a".repeat(260) }))).toMatch(/url/);
  });
  it("refuses auto even when false", () => {
    expect(err(validateUserAnswer(item("pr"), { auto: false, value: "approve" }))).toBe('"auto" is a master-only verb');
  });
  it("gives 400 text for an unknown kind", () => {
    const bad = { ...item("pr"), kind: "weird" } as unknown as QueueItem;
    expect(err(validateUserAnswer(bad, { value: "approve" }))).toMatch(/unknown item kind/);
  });
  it("refuses reply in any case and whitespace", () => {
    for (const v of [" reply", "Reply", "REPLY "]) expect(err(parseRecommend(item("question"), { value: v, why: "w", ruleIds: ["r_abc12"] }))).toMatch(/not reply/);
  });
  it("dedupes ruleIds", () => {
    const r = parseRecommend(item("choice"), { value: "A", why: "w", ruleIds: ["r_abc12", "r_abc12"] });
    expect(r).toEqual({ ok: true, value: { value: "A", why: "w", ruleIds: ["r_abc12"] } });
  });
  it("refuses recommend on pr and preview items", () => {
    expect(err(parseRecommend(item("pr"), { value: "approve", why: "w", ruleIds: ["r_abc12"] }))).toMatch(/only for choice and question/);
    expect(err(parseRecommend(item("preview"), { value: "approve", why: "w", ruleIds: ["r_abc12"] }))).toMatch(/only for choice and question/);
  });
});

describe("parseAddInput title is one line", () => {
  it("newlines, tabs and runs collapse to one space; a blank title fails", () => {
    const r = parseAddInput({ kind: "question", title: "  a\nb\t\tc \n", body: "b" }, noPreview);
    expect(r.ok && r.value.title).toBe("a b c");
    expect(parseAddInput({ kind: "question", title: "\n\t", body: "b" }, noPreview).ok).toBe(false);
  });
});

// A pin ticket (server/pages): an agent asks the person to keep one of its widgets as a page.
// Only the person answers it, with Pin or No.
describe("the pin ticket", () => {
  const pinQ = { kind: "question", title: "Keep the sales widget?", body: "It shows the day's numbers." };
  const pinItem: QueueItem = { ...item("question"), pin: { widget: "sales" } };

  it("parses a question with a widget id", () => {
    expect(parseAddInput({ ...pinQ, pin: { widget: "sales" } }, noPreview)).toEqual({
      ok: true, value: { kind: "question", title: "Keep the sales widget?", body: "It shows the day's numbers.", pin: { widget: "sales" } },
    });
  });
  it("pin is only for question items", () => {
    expect(parseAddInput({ kind: "choice", title: "t", body: "b", options: opts, pin: { widget: "sales" } }, noPreview))
      .toEqual({ ok: false, error: "pin: pin is only for question items" });
    expect(err(parseAddInput({ kind: "pr", title: "t", body: "b", pr: { url: "https://github.com/o/r/pull/3" }, pin: { widget: "sales" } }, noPreview)))
      .toBe("pin: pin is only for question items");
  });
  it("pin.widget must be a widget id", () => {
    for (const widget of ["", "Sales", "../x", "a b", "-x", "x".repeat(49), 1, null]) {
      expect(err(parseAddInput({ ...pinQ, pin: { widget } }, noPreview))).toBe("pin.widget: pin.widget must be a widget id");
    }
  });
  it("refuses other keys in pin, and a pin that is not an object", () => {
    expect(parseAddInput({ ...pinQ, pin: { widget: "sales", page: "p1" } }, noPreview).ok).toBe(false);
    for (const pin of ["sales", ["sales"], null, {}]) expect(parseAddInput({ ...pinQ, pin }, noPreview).ok).toBe(false);
  });
  it("a pin ticket has no page: the live widget is what the person sees", () => {
    expect(err(parseAddInput({ ...pinQ, pin: { widget: "sales" }, html: { file: "a.html" } }, noPreview))).toBe("html: is not for pin tickets");
  });
  it("the person answers pin or no, with no text and no image", () => {
    expect(validateUserAnswer(pinItem, { value: "pin" })).toEqual({ ok: true, value: "pin" });
    expect(validateUserAnswer(pinItem, { value: "no" })).toEqual({ ok: true, value: "no" });
    expect(validateUserAnswer(pinItem, { value: "reply", text: "yes, pin it" })).toEqual({ ok: false, error: "value must be pin or no" });
    expect(validateUserAnswer(pinItem, { value: "approve" })).toEqual({ ok: false, error: "value must be pin or no" });
    expect(validateUserAnswer(pinItem, { value: "pin", images: ["d-0123456789abcdef.png"] }).ok).toBe(false);
    // A question with no pin keeps its own answer.
    expect(validateUserAnswer(item("question"), { value: "pin" })).toEqual({ ok: false, error: "value must be reply" });
  });
  it("a pin item takes no recommend", () => {
    expect(err(parseRecommend(pinItem, { value: "pin", why: "w", ruleIds: ["r_abc12"] }))).toBe("a pin item takes no recommend");
    expect(err(parseRecommend(pinItem, { value: "Pin it.", why: "w", ruleIds: ["r_abc12"] }))).toBe("a pin item takes no recommend");
  });
});

// A secret ticket (server/secrets): an agent asks the person for the value of a secret. The part
// holds the name and a note only; the person types the value in the console (its own route).
describe("the secret ticket", () => {
  const secQ = { kind: "question", title: "Weather key", body: "The digest reads the weather." };
  const secItem: QueueItem = { ...item("question"), secret: { name: "WEATHER_API_KEY", note: "For the daily digest" } };

  it("parses a question with a name and a note, or a name alone", () => {
    expect(parseAddInput({ ...secQ, secret: { name: "WEATHER_API_KEY", note: "For the daily digest" } }, noPreview)).toEqual({
      ok: true, value: { ...secQ, secret: { name: "WEATHER_API_KEY", note: "For the daily digest" } },
    });
    expect(parseAddInput({ ...secQ, secret: { name: "WEATHER_API_KEY" } }, noPreview)).toEqual({ ok: true, value: { ...secQ, secret: { name: "WEATHER_API_KEY" } } });
  });
  it("refuses a value, or any other key, in the part", () => {
    for (const k of ["value", "replace", "by", "extra"]) {
      expect(parseAddInput({ ...secQ, secret: { name: "WEATHER_API_KEY", [k]: "example-value" } }, noPreview).ok, k).toBe(false);
    }
    for (const secret of ["WEATHER_API_KEY", ["WEATHER_API_KEY"], null, {}]) expect(parseAddInput({ ...secQ, secret }, noPreview).ok).toBe(false);
  });
  it("the name and the note have the rules of the secrets store", () => {
    for (const name of ["weather", "1KEY", "A B", "", 5]) expect(err(parseAddInput({ ...secQ, secret: { name } }, noPreview)), String(name)).toBe(`secret.name: ${SECRET_ERR.namePattern}`);
    expect(err(parseAddInput({ ...secQ, secret: { name: "PATH" } }, noPreview))).toBe(`secret.name: ${SECRET_ERR.nameReserved}`);
    for (const note of ["x".repeat(121), "two\nlines", 5]) expect(err(parseAddInput({ ...secQ, secret: { name: "WEATHER_API_KEY", note } }, noPreview))).toBe(`secret.note: ${SECRET_ERR.note}`);
    expect(parseAddInput({ ...secQ, secret: { name: "WEATHER_API_KEY", note: "x".repeat(120) } }, noPreview).ok).toBe(true);
  });
  it("is only for question items, with no page, files, live example or pin", () => {
    expect(err(parseAddInput({ kind: "choice", title: "t", body: "b", options: opts, secret: { name: "WEATHER_API_KEY" } }, noPreview))).toBe("secret: secret is only for question items");
    const secret = { name: "WEATHER_API_KEY" };
    expect(err(parseAddInput({ ...secQ, secret, html: { file: "a.html" } }, noPreview))).toBe("html: is not for secret tickets");
    expect(err(parseAddInput({ ...secQ, secret, files: [{ file: "a.zip" }] }, noPreview))).toBe("files: is not for secret tickets");
    expect(err(parseAddInput({ ...secQ, secret, pin: { widget: "sales" } }, noPreview))).toMatch(/is not for (secret|pin) tickets/);
  });
  it("the answer here is No only: no text, no image, no saved value", () => {
    expect(validateUserAnswer(secItem, { value: "no" })).toEqual({ ok: true, value: "no" });
    expect(validateUserAnswer(secItem, { value: "saved" })).toEqual({ ok: false, error: SECRET_SAVE_ROUTE });
    expect(validateUserAnswer(secItem, { value: "example-value" })).toEqual({ ok: false, error: SECRET_SAVE_ROUTE });
    expect(validateUserAnswer(secItem, { value: "reply", text: "example-value" }).ok).toBe(false);
    expect(validateUserAnswer(secItem, { value: "no", images: ["d-0123456789abcdef.png"] }).ok).toBe(false);
  });
  it("a secret item takes no recommend", () => {
    expect(err(parseRecommend(secItem, { value: "no", why: "w", ruleIds: ["r_abc12"] }))).toBe("a secret item takes no recommend");
  });
});

// A site ticket (server/sites): the agent offers a folder of web files; the console keeps a copy.
describe("the site ticket", () => {
  const siteQ = { kind: "site", title: "Landing page", body: "The new landing page, ready to look at." };
  const siteItem: QueueItem = { ...item("site"), site: { id: "s12345678", files: 1, bytes: 10, names: ["index.html"], pictures: 0, fonts: 0, warnings: [], checks: 0, topLinks: 0 } };
  const newVersion: QueueItem = { ...siteItem, site: { ...siteItem.site!, replaces: "sabcdefgh", replacesTitle: "Landing page" } };
  it("takes the folder and its file list, and a kept site to replace", () => {
    expect(parseAddInput({ ...siteQ, site: { dir: "dist", files: ["index.html", "css/a.css"] } }, noPreview)).toEqual({
      ok: true, value: { ...siteQ, site: { dir: "dist", files: ["index.html", "css/a.css"] } },
    });
    expect(parseAddInput({ ...siteQ, site: { dir: "dist", files: ["index.html"], replaces: "sabcdefgh" } }, noPreview)).toEqual({
      ok: true, value: { ...siteQ, site: { dir: "dist", files: ["index.html"], replaces: "sabcdefgh" } },
    });
  });
  it("site is required for a site item, and only for one", () => {
    expect(err(parseAddInput(siteQ, noPreview))).toBe("site: is required for site items");
    expect(err(parseAddInput({ kind: "question", title: "t", body: "b", site: { dir: "dist", files: ["index.html"] } }, noPreview)))
      .toBe("site: is only for site items");
    expect(err(parseAddInput({ kind: "doc", title: "t", body: "b", doc: { file: "a.md" }, site: { dir: "dist", files: ["index.html"] } }, noPreview)))
      .toBe("site: is only for site items");
  });
  it("refuses a bad folder, a bad list, a bad replaces id and other keys", () => {
    const bad: unknown[] = [
      { files: ["index.html"] }, { dir: "", files: ["index.html"] }, { dir: "a\u0000b", files: ["index.html"] },
      { dir: "dist" }, { dir: "dist", files: [] }, { dir: "dist", files: "index.html" }, { dir: "dist", files: [5] },
      { dir: "dist", files: [""] }, { dir: "dist", files: ["x".repeat(513)] },
      { dir: "dist", files: Array.from({ length: 1001 }, (_, i) => `f${i}.html`) },
      { dir: "dist", files: ["index.html"], replaces: "q12345678" }, { dir: "dist", files: ["index.html"], replaces: "../s1234567" },
      { dir: "dist", files: ["index.html"], extra: 1 }, "dist", null, ["dist"],
    ];
    for (const site of bad) expect(parseAddInput({ ...siteQ, site }, noPreview).ok, JSON.stringify(site)).toBe(false);
    expect(err(parseAddInput({ ...siteQ, site: { dir: "dist", files: ["index.html"], replaces: "x" } }, noPreview)))
      .toBe("site.replaces: must be a site id");
  });
  it("a site ticket has no page, no files and no pin of its own", () => {
    const site = { dir: "dist", files: ["index.html"] };
    expect(err(parseAddInput({ ...siteQ, site, html: { file: "a.html" } }, noPreview))).toBe("html: is not for site tickets");
    expect(err(parseAddInput({ ...siteQ, site, files: [{ file: "a.zip" }] }, noPreview))).toBe("files: is not for site tickets");
  });
  it("the person answers keep or no; a new version: replace or no; no text, no image", () => {
    expect(validateUserAnswer(siteItem, { value: "keep" })).toEqual({ ok: true, value: "keep" });
    expect(validateUserAnswer(siteItem, { value: "no" })).toEqual({ ok: true, value: "no" });
    expect(validateUserAnswer(siteItem, { value: "replace" })).toEqual({ ok: false, error: "value must be keep or no" });
    expect(validateUserAnswer(newVersion, { value: "replace" })).toEqual({ ok: true, value: "replace" });
    expect(validateUserAnswer(newVersion, { value: "no" })).toEqual({ ok: true, value: "no" });
    expect(validateUserAnswer(newVersion, { value: "keep" })).toEqual({ ok: false, error: "value must be replace or no" });
    for (const v of ["approve", "reply", "pin", "A", ""]) expect(validateUserAnswer(siteItem, { value: v }).ok, v).toBe(false);
    expect(validateUserAnswer(siteItem, { value: "keep", images: ["d-0123456789abcdef.png"] }).ok).toBe(false);
    expect(validateUserAnswer(siteItem, { value: "keep", text: "yes" })).toEqual({ ok: false, error: "a site answer takes no text" });
  });
  it("a site item takes no recommend", () => {
    expect(err(parseRecommend(siteItem, { value: "keep", why: "w", ruleIds: ["r_abc12"] }))).toBe("a site item takes no recommend");
  });
});

// A live example: a folder like a site's on an item of another kind; it never answers the ticket.
describe("the live example", () => {
  const live = { dir: "demo", files: ["index.html", "app.js"] };
  it("is taken on each kind but site, with the folder and its file list", () => {
    expect(parseAddInput({ kind: "question", title: "t", body: "b", live }, noPreview)).toEqual({ ok: true, value: { kind: "question", title: "t", body: "b", live } });
    for (const extra of [
      { kind: "choice", options: opts }, { kind: "pr", pr: { url: "https://github.com/o/r/pull/3" } },
      { kind: "preview", preview: { images: ["a.png"] } }, { kind: "doc", doc: { file: "a.md" } },
    ]) {
      const r = parseAddInput({ title: "t", body: "b", ...extra, live }, { previewEnabled: true });
      expect(r.ok && r.value.live, extra.kind).toEqual(live);
    }
  });
  it("has the checks of a site's folder and no replaces", () => {
    const q = { kind: "question", title: "t", body: "b" };
    for (const bad of [{ dir: "", files: ["index.html"] }, { dir: "demo", files: [] }, { dir: "demo" }, { dir: "de\0mo", files: ["index.html"] }, { dir: "demo", files: ["a\0b"] }]) {
      expect(parseAddInput({ ...q, live: bad }, noPreview).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseAddInput({ ...q, live: { ...live, replaces: "sabcdefgh" } }, noPreview).ok).toBe(false);
  });
  it("is refused on a site ticket, a pin ticket and a Slack ticket", () => {
    expect(err(parseAddInput({ kind: "site", title: "t", body: "b", site: live, live }, noPreview))).toBe("live: is not for site tickets");
    expect(err(parseAddInput({ kind: "question", title: "t", body: "b", pin: { widget: "sales" }, live }, noPreview))).toBe("live: is not for pin tickets");
    expect(err(parseAddInput({ kind: "choice", title: "t", body: "b", options: [opts[0]], slack: { todo: "sk_abcdef" }, live }, noPreview))).toBe("live: is not for Slack tickets");
  });
});

describe("parseAddInput files (files for the user to save)", () => {
  const q = { kind: "question", title: "The video", body: "The MP4 of the post." };
  const yes = { previewEnabled: true };
  it("takes one to four files on any kind of item", () => {
    expect(parseAddInput({ ...q, files: [{ file: "out/post.mp4" }] }, noPreview)).toEqual({ ok: true, value: { ...q, files: [{ file: "out/post.mp4" }] } });
    const four = [1, 2, 3, 4].map((n) => ({ file: `f${n}.bin` }));
    const kinds = [
      { kind: "choice", options: [{ key: "A", label: "a" }, { key: "B", label: "b" }] },
      { kind: "pr", pr: { url: "https://github.com/o/r/pull/1" } },
      { kind: "preview", preview: { images: ["a.png"] } },
      { kind: "doc", doc: { file: "a.md" } },
    ];
    for (const k of kinds) {
      const r = parseAddInput({ title: "t", body: "b", ...k, files: four }, yes);
      expect(r, k.kind).toMatchObject({ ok: true, value: { files: four } });
    }
  });
  it("refuses no file, more than four, and a list that is not a list", () => {
    expect(parseAddInput({ ...q, files: [] }, noPreview).ok).toBe(false);
    expect(parseAddInput({ ...q, files: [1, 2, 3, 4, 5].map((n) => ({ file: `f${n}` })) }, noPreview).ok).toBe(false);
    expect(parseAddInput({ ...q, files: { file: "a.mp4" } }, noPreview).ok).toBe(false);
    expect(parseAddInput({ ...q, files: ["a.mp4"] }, noPreview).ok).toBe(false);
  });
  it("refuses a path that is empty, too long, not a string or with a NUL, and an unknown key", () => {
    for (const file of ["", "a".repeat(513), 7, null, "a\0b.mp4"]) {
      const r = parseAddInput({ ...q, files: [{ file }] }, noPreview);
      expect(r.ok, String(file).slice(0, 20)).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/^files\.0\.file: /);
    }
    expect(parseAddInput({ ...q, files: [{ file: "a.mp4", name: "x" }] }, noPreview).ok).toBe(false);
    expect(parseAddInput({ ...q, files: [{}] }, noPreview).ok).toBe(false);
  });
  it("refuses files on a pin ticket", () => {
    expect(parseAddInput({ ...q, pin: { widget: "rate-x" }, files: [{ file: "a.mp4" }] }, noPreview)).toEqual({ ok: false, error: "files: is not for pin tickets" });
  });
});
