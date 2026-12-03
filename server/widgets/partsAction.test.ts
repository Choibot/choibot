// server/widgets/partsAction.test.ts — the server checks of a parts action call (spec widget-parts §4).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkParts, type CheckedParts, type FormPart } from "./parts.js";
import { ARGS_DIFFER, BAD_NAME, NEEDS_CONFIRM, NOT_DECLARED, checkFormArgs, checkPartsAction } from "./partsAction.js";

const FORM: FormPart = {
  type: "form",
  action: "send",
  submit: "Send",
  fields: [
    { name: "note", label: "Note", kind: "text" },
    { name: "count", label: "Count", kind: "number", min: 1, max: 5 },
    { name: "env", label: "Env", kind: "choice", options: ["staging", "prod"] },
    { name: "dry", label: "Dry run", kind: "switch" },
  ],
};

const PARTS = checkParts({
  parts: [
    { type: "state", from: "s", acts: [{ label: "Restart", action: "restart" }] },
    {
      type: "buttons",
      items: [
        { label: "Deploy A", action: "deploy", args: { env: "a" } },
        { label: "Deploy B", action: "deploy", args: { env: "b", n: 2, dry: true } },
      ],
    },
    FORM,
    // A wrong slot (a console verb as the label): what it declares does not count.
    { type: "buttons", items: [{ label: "Merge", action: "wrongslot" }] },
  ],
});

const GOOD_FORM = { note: "hi", count: 3, env: "staging", dry: false };
const run = (body: Record<string, unknown>, parts: CheckedParts = PARTS) => checkPartsAction({ parts, body });
const fail = (code: number, error: string) => ({ ok: false, code, error });

describe("checkPartsAction: the order of the checks", () => {
  it("the fixture parts are what the tests expect", () => {
    expect(PARTS.ok && PARTS.parts.map((s) => s.ok)).toEqual([true, true, true, false]);
  });
  it("a bad name is 400, before the confirm", () => {
    for (const name of ["../x", "", "Restart", "a.b", 5, undefined, null, "x".repeat(49)]) {
      expect(run({ name }), String(name)).toEqual(fail(400, BAD_NAME));
      expect(run({ name, confirmed: true }), String(name)).toEqual(fail(400, BAD_NAME));
    }
  });
  it("no confirmed: true is 428: missing, \"true\", 1", () => {
    for (const confirmed of [undefined, "true", 1, false, {}]) {
      expect(run({ name: "restart", confirmed })).toEqual(fail(428, NEEDS_CONFIRM));
    }
  });
  it("the confirm comes before the declared check", () => {
    expect(run({ name: "nope" })).toEqual(fail(428, NEEDS_CONFIRM));
  });
  it("a name that no ok slot declares is 400 not declared, before the args", () => {
    expect(run({ name: "nope", confirmed: true })).toEqual(fail(400, NOT_DECLARED));
    expect(run({ name: "nope", confirmed: true, args: { x: 1 } })).toEqual(fail(400, NOT_DECLARED));
  });
  it("a declaration in a wrong slot does not count", () => {
    expect(run({ name: "wrongslot", confirmed: true })).toEqual(fail(400, NOT_DECLARED));
  });
  it("a wrong parts.json declares nothing", () => {
    const wrong: CheckedParts = { ok: false, problem: "parts.json: not JSON" };
    expect(run({ name: "restart", confirmed: true }, wrong)).toEqual(fail(400, NOT_DECLARED));
  });
  it("the texts", () => {
    expect([BAD_NAME, NEEDS_CONFIRM, NOT_DECLARED, ARGS_DIFFER]).toEqual([
      "bad action name", "needs a confirm", "not declared", "args do not match parts.json",
    ]);
  });
});

describe("checkPartsAction: buttons and state acts", () => {
  it("no args in parts.json: no args or {} is fine, anything else is 400", () => {
    expect(run({ name: "restart", confirmed: true })).toEqual({ ok: true, name: "restart", args: {} });
    expect(run({ name: "restart", confirmed: true, args: {} })).toEqual({ ok: true, name: "restart", args: {} });
    for (const args of [{ x: 1 }, null, [], "x", 0]) {
      expect(run({ name: "restart", confirmed: true, args }), JSON.stringify(args)).toEqual(fail(400, ARGS_DIFFER));
    }
  });
  it("the sent args equal one declaration exactly", () => {
    expect(run({ name: "deploy", confirmed: true, args: { env: "a" } })).toEqual({ ok: true, name: "deploy", args: { env: "a" } });
    expect(run({ name: "deploy", confirmed: true, args: { dry: true, n: 2, env: "b" } })).toEqual({
      ok: true, name: "deploy", args: { env: "b", n: 2, dry: true },
    });
  });
  it("same name declared twice: another value, a mix of the two, a missing or an extra key, or another type is 400", () => {
    const refused = [
      undefined,
      { env: "c" },
      { env: "a", n: 2 },
      { env: "b" },
      { env: "b", n: 2 },
      { env: "a", x: 1 },
      { env: "b", n: "2", dry: true },
      { env: "b", n: 2, dry: "true" },
      { env: "b", n: 2, dry: 1 },
      { ENV: "a" },
    ];
    for (const args of refused) {
      expect(run({ name: "deploy", confirmed: true, args }), JSON.stringify(args)).toEqual(fail(400, ARGS_DIFFER));
    }
  });
  it("the result args are a new copy of the declaration, not the body's object", () => {
    const sent = { env: "b", n: 2, dry: true };
    const r = run({ name: "deploy", confirmed: true, args: sent });
    if (!r.ok) throw new Error(r.error);
    expect(r.args).not.toBe(sent);
    const slot = PARTS.ok ? PARTS.parts[1] : null;
    const declared = slot?.ok && slot.part.type === "buttons" ? slot.part.items[1].args : null;
    expect(r.args).toEqual(declared);
    expect(r.args).not.toBe(declared);
    r.args.env = "changed";
    expect(declared?.env).toBe("b");
  });
});

describe("checkPartsAction: a form", () => {
  it("the declared fields, typed: the args are built field by field", () => {
    const sent = { dry: false, env: "staging", count: 3, note: "hi" };
    const r = run({ name: "send", confirmed: true, args: sent });
    expect(r).toEqual({ ok: true, name: "send", args: GOOD_FORM });
    if (r.ok) {
      expect(r.args).not.toBe(sent);
      expect(Object.keys(r.args)).toEqual(["note", "count", "env", "dry"]);
    }
  });
  it("a wrong field is 400 with its problem", () => {
    const r = run({ name: "send", confirmed: true, args: { ...GOOD_FORM, count: 9 } });
    expect(r).toEqual(fail(400, "Count: over 5"));
  });
});

describe("checkFormArgs", () => {
  const check = (args: unknown) => checkFormArgs(FORM, args);
  const with_ = (over: Record<string, unknown>) => check({ ...GOOD_FORM, ...over });

  it("all fields fine → ok", () => {
    expect(check(GOOD_FORM)).toEqual({ ok: true, args: GOOD_FORM });
    expect(with_({ note: "", count: 1, env: "prod", dry: true }).ok).toBe(true);
    expect(with_({ note: "x".repeat(200), count: 5 }).ok).toBe(true);
    expect(with_({ count: 2.5 }).ok).toBe(true);
  });
  it("args that are not an object", () => {
    for (const args of [null, [], "x", 1]) expect(check(args)).toEqual({ ok: false, error: "args: not an object" });
  });
  it("every field is required", () => {
    const { count: _count, ...rest } = GOOD_FORM;
    expect(check(rest)).toEqual({ ok: false, error: "Count: missing" });
    expect(check(undefined)).toEqual({ ok: false, error: "Note: missing" });
  });
  it("no extra keys; a sent key that is not a field is never shown", () => {
    expect(with_({ other: 1 })).toEqual({ ok: false, error: "unknown field" });
    expect(with_({ "a\u202eb": 1 })).toEqual({ ok: false, error: "unknown field" });
  });
  it("a problem names the field by its label, not its name", () => {
    expect(with_({ dry: "yes" })).toEqual({ ok: false, error: "Dry run: not true or false" });
  });
  it("text: a string of at most 200 characters", () => {
    expect(with_({ note: "x".repeat(201) })).toEqual({ ok: false, error: "Note: over 200 characters" });
    expect(with_({ note: 5 })).toEqual({ ok: false, error: "Note: not text" });
  });
  it("number: finite and inside min..max", () => {
    expect(with_({ count: 0 })).toEqual({ ok: false, error: "Count: under 1" });
    expect(with_({ count: 6 })).toEqual({ ok: false, error: "Count: over 5" });
    for (const count of ["3", Infinity, NaN, null, true]) {
      expect(with_({ count }), String(count)).toEqual({ ok: false, error: "Count: not a number" });
    }
  });
  it("number with no min or max: any finite number", () => {
    const free: FormPart = { ...FORM, fields: [{ name: "n", label: "N", kind: "number" }] };
    expect(checkFormArgs(free, { n: -1e9 })).toEqual({ ok: true, args: { n: -1e9 } });
    expect(checkFormArgs(free, { n: -Infinity })).toEqual({ ok: false, error: "N: not a number" });
  });
  it("choice: one of the options", () => {
    expect(with_({ env: "dev" })).toEqual({ ok: false, error: "Env: not one of the options" });
    expect(with_({ env: "Staging" })).toEqual({ ok: false, error: "Env: not one of the options" });
    expect(with_({ env: 1 })).toEqual({ ok: false, error: "Env: not one of the options" });
  });
  it("a field of an unknown kind is refused", () => {
    const odd = { ...FORM, fields: [{ name: "x", label: "X", kind: "date" }] } as unknown as FormPart;
    expect(checkFormArgs(odd, { x: "2026-01-01" })).toEqual({ ok: false, error: "X: not a known kind" });
  });
  it("switch: a boolean", () => {
    for (const dry of ["true", 1, 0, null]) {
      expect(with_({ dry }), String(dry)).toEqual({ ok: false, error: "Dry run: not true or false" });
    }
  });
});

describe("one name in a button and a form", () => {
  const both = checkParts({
    parts: [
      { type: "buttons", items: [{ label: "Quick send", action: "send", args: { note: "fast" } }] },
      FORM,
    ],
  });
  it("each call matches one declaration on its own", () => {
    expect(run({ name: "send", confirmed: true, args: { note: "fast" } }, both)).toEqual({ ok: true, name: "send", args: { note: "fast" } });
    expect(run({ name: "send", confirmed: true, args: GOOD_FORM }, both)).toEqual({ ok: true, name: "send", args: GOOD_FORM });
    // Neither one: the form's problem.
    expect(run({ name: "send", confirmed: true, args: { note: "slow" } }, both)).toEqual(fail(400, "Count: missing"));
  });
});

describe("the module is shared with the client", () => {
  // Every module specifier: import … from, a side-effect import, export … from, import() and require().
  const specifiers = (source: string) =>
    [...source.matchAll(/\b(?:from|import|require)\s*\(?\s*["'`]([^"'`]+)["'`]/g)].map((m) => m[1]);

  it("the specifier finder sees every form", () => {
    const sample = [
      'import { a } from "one";', 'import "two";', 'export { b } from "three";', 'export * from "four";',
      'const c = await import("five");', "const d = require('six');", 'import type { E } from "seven";',
    ].join("\n");
    expect(specifiers(sample)).toEqual(["one", "two", "three", "four", "five", "six", "seven"]);
  });
  it("the only module specifier in partsAction.ts is ./parts: no node: and no .js imports", () => {
    const source = readFileSync(join(__dirname, "partsAction.ts"), "utf8");
    expect(specifiers(source)).toEqual(["./parts"]);
  });
});
