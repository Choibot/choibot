// server/secrets/store.test.ts — the store of the secrets: the file, its modes, the atomic write,
// the damaged file, the use of a value and the audit.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRET_ERR, SECRET_LIMITS } from "./rules.js";
import { SecretStore, SecretStoreError, secretsDirOf, type AuditLine } from "./store.js";

// A fault of the file system, off by default: the next `renameFails` renames throw (only the
// renames to a path that ends with `renameTo`, when it is set).
const fault = vi.hoisted(() => ({ renameFails: 0, renameTo: "" }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (...a: Parameters<typeof real.rename>) => {
      if (fault.renameFails > 0 && String(a[1]).endsWith(fault.renameTo)) {
        fault.renameFails--;
        throw Object.assign(new Error("EIO: i/o error (test fault), rename"), { code: "EIO" });
      }
      return real.rename(...a);
    },
  };
});

const RPC = { name: "HELIUS_RPC_URL", value: "https://fake-rpc.test/?api-key=fake-rpc-value-0001" };
const GECKO = { name: "COINGECKO_API_KEY", value: "fake-gecko-value-0002" };
const DUNE = { name: "DUNE_API_KEY", value: "fake-dune-value-0003" };
const ALCHEMY = { name: "ALCHEMY_API_KEY", value: "fake-alchemy-value-0004-longer-test" };
const ALL_VALUES = [RPC, GECKO, DUNE, ALCHEMY].map((s) => s.value);
const BY = "device:Test phone";
const mode = (p: string) => statSync(p).mode & 0o777;

// Each test gets a chief data dir of its own, inside the test run's chief dir (vitest.setup.ts
// makes it and removes it at the end of the file), so this file removes nothing.
const base = process.env.CHIEF_DATA_DIR ?? tmpdir();
let dir: string;
let clock: number;
let store: SecretStore;
const file = () => join(dir, "secrets.json");
const auditFile = () => join(dir, "audit.jsonl");
const auditText = () => readFileSync(auditFile(), "utf8");

beforeEach(() => {
  dir = secretsDirOf(mkdtempSync(join(base, "secrets-store-")));
  clock = 1_765_000_000_000;
  store = new SecretStore(dir, { now: () => clock });
});
afterEach(() => { fault.renameFails = 0; fault.renameTo = ""; });

async function codeOf(p: Promise<unknown>): Promise<{ code: string; status: number; message: string }> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SecretStoreError);
    const e = err as SecretStoreError;
    return { code: e.code, status: e.status, message: e.message };
  }
  throw new Error("no error");
}

describe("secretsDirOf", () => {
  it("is the folder secrets in the chief data dir", () => {
    expect(secretsDirOf("/data/chief")).toBe("/data/chief/secrets");
  });
});

describe("add, list, replace, remove", () => {
  it("adds a secret and lists it with no value", async () => {
    const info = await store.add({ ...RPC, note: "Solana RPC, paid plan", by: BY });
    expect(info).toEqual({
      name: RPC.name, note: "Solana RPC, paid plan", createdAt: clock, changedAt: clock, changedBy: BY, usedAt: null, usedBy: null,
    });
    expect(await store.list()).toEqual([info]);
  });

  it("lists by name, and no part of list() holds a value", async () => {
    for (const s of [RPC, GECKO, DUNE, ALCHEMY]) await store.add({ ...s, by: BY });
    const list = await store.list();
    expect(list.map((s) => s.name)).toEqual(["ALCHEMY_API_KEY", "COINGECKO_API_KEY", "DUNE_API_KEY", "HELIUS_RPC_URL"]);
    for (const s of list) {
      expect(Object.keys(s).sort()).toEqual(["changedAt", "changedBy", "createdAt", "name", "note", "usedAt", "usedBy"]);
      expect(s.note).toBe("");
    }
    const json = JSON.stringify(list);
    for (const v of ALL_VALUES) expect(json).not.toContain(v);
  });

  it("replaces the value (audit replace) or only the note (audit note)", async () => {
    await store.add({ ...GECKO, note: "Price feed", by: BY });
    clock += 1000;
    const a = await store.replace(GECKO.name, { value: "fake-gecko-value-0002-new", by: "device:Test laptop" });
    expect(a).toMatchObject({ note: "Price feed", createdAt: clock - 1000, changedAt: clock, changedBy: "device:Test laptop" });
    expect(await store.use([GECKO.name], "agent:a1")).toEqual({ ok: true, values: { [GECKO.name]: "fake-gecko-value-0002-new" } });
    clock += 1000;
    const b = await store.replace(GECKO.name, { note: "Price feed, free plan", by: BY });
    expect(b).toMatchObject({ note: "Price feed, free plan", changedAt: clock, changedBy: BY });
    expect(await store.use([GECKO.name], "agent:a2")).toEqual({ ok: true, values: { [GECKO.name]: "fake-gecko-value-0002-new" } });
    clock += 1000;
    await store.replace(GECKO.name, { value: "fake-gecko-value-0002-third", note: "", by: BY });
    expect((await store.list())[0].note).toBe("");
    expect((await store.auditLines()).map((l) => l.act)).toEqual(["add", "replace", "use", "note", "use", "replace"]);
  });

  it("removes a secret", async () => {
    await store.add({ ...RPC, by: BY });
    await store.add({ ...DUNE, by: BY });
    await store.remove(RPC.name, BY);
    expect((await store.list()).map((s) => s.name)).toEqual([DUNE.name]);
    expect(await store.use([RPC.name], "agent:a1")).toEqual({ ok: false, missing: [RPC.name] });
    expect((await store.auditLines()).map((l) => [l.act, l.name])).toEqual([
      ["add", RPC.name], ["add", DUNE.name], ["delete", RPC.name], ["refused", RPC.name],
    ]);
  });

  it("gives 409 for a name in use, 404 for an unknown name", async () => {
    await store.add({ ...RPC, by: BY });
    expect(await codeOf(store.add({ name: RPC.name, value: "fake-other-value", by: BY }))).toEqual({ code: "nameInUse", status: 409, message: SECRET_ERR.nameInUse });
    expect(await codeOf(store.replace(DUNE.name, { value: DUNE.value, by: BY }))).toEqual({ code: "unknown", status: 404, message: SECRET_ERR.unknown });
    expect(await codeOf(store.remove(DUNE.name, BY))).toEqual({ code: "unknown", status: 404, message: SECRET_ERR.unknown });
  });

  it("gives 400 for each rule, writes nothing, and no error text holds the value", async () => {
    const cases: Array<[() => Promise<unknown>, string]> = [
      [() => store.add({ name: "helius", value: RPC.value, by: BY }), "namePattern"],
      [() => store.add({ name: "PATH", value: RPC.value, by: BY }), "nameReserved"],
      [() => store.add({ name: "CHOIBOT_RPC", value: RPC.value, by: BY }), "nameReserved"],
      [() => store.add({ name: RPC.name, value: "fake-01", by: BY }), "value"],
      [() => store.add({ name: RPC.name, value: `${RPC.value}\n`, by: BY }), "value"],
      [() => store.add({ name: RPC.name, value: RPC.value, note: "one\ntwo", by: BY }), "note"],
    ];
    for (const [run, code] of cases) {
      const e = await codeOf(run());
      expect(e).toEqual({ code, status: 400, message: SECRET_ERR[code as keyof typeof SECRET_ERR] });
      expect(e.message).not.toContain("fake");
    }
    expect(existsSync(dir)).toBe(false);
  });

  it("refuses a replace with a bad value or note, or with nothing to change", async () => {
    await store.add({ ...RPC, by: BY });
    expect((await codeOf(store.replace(RPC.name, { value: "fake-01", by: BY }))).code).toBe("value");
    expect((await codeOf(store.replace(RPC.name, { note: "n".repeat(121), by: BY }))).code).toBe("note");
    expect((await codeOf(store.replace(RPC.name, { by: BY }))).code).toBe("value");
    expect(await store.use([RPC.name], "agent:a1")).toEqual({ ok: true, values: { [RPC.name]: RPC.value } });
  });

  it("cleans `by`: one line, no control character, at most 200 characters", async () => {
    const by = "device:Test\nphone\u001b[31m red\u0007‮" + "x".repeat(300);
    const info = await store.add({ ...RPC, by });
    expect(info.changedBy.startsWith("device:Testphone red")).toBe(true);
    expect([...info.changedBy].length).toBe(200);
    expect(info.changedBy).not.toMatch(/[\u0000-\u001f\u007f-\u009f‮]/);
    const [line] = await store.auditLines();
    expect(line.by).toBe(info.changedBy);
  });
});

describe("a caller text of any type", () => {
  it("does not throw for a `by` that is not a string, and writes a string", async () => {
    await store.add({ ...RPC, by: BY });
    for (const by of [undefined, 42, null, { a: 1 }]) {
      await expect(store.use([RPC.name], by as unknown as string)).resolves.toMatchObject({ ok: true });
    }
    const uses = (await store.auditLines()).filter((l) => l.act === "use");
    expect(uses.length).toBeGreaterThan(0);
    for (const l of uses) expect(typeof l.by).toBe("string");
  });
});

describe("the files", () => {
  it("makes the folder 0700 and the two files 0600, in the shape of the spec", async () => {
    await store.add({ ...RPC, note: "Solana RPC", by: BY });
    expect(mode(dir)).toBe(0o700);
    expect(mode(file())).toBe(0o600);
    expect(mode(auditFile())).toBe(0o600);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      v: 1,
      secrets: { [RPC.name]: { value: RPC.value, note: "Solana RPC", createdAt: clock, changedAt: clock, changedBy: BY, usedAt: null, usedBy: null } },
    });
  });

  it("sets 0700 on a folder that is there with other bits", async () => {
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    await store.add({ ...RPC, by: BY });
    expect(mode(dir)).toBe(0o700);
  });

  it("keeps the old file when the rename fails, and no temp file stays", async () => {
    await store.add({ ...RPC, by: BY });
    const before = readFileSync(file(), "utf8");
    const auditBefore = auditText();
    fault.renameFails = 1;
    await expect(store.add({ ...DUNE, by: BY })).rejects.toThrow(/test fault/);
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(auditText()).toBe(auditBefore);
    expect(readdirSync(dir).sort()).toEqual(["audit.jsonl", "secrets.json"]);
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8")).not.toContain(DUNE.value);
    // The chain goes on after the failure.
    await store.add({ ...DUNE, by: BY });
    expect((await store.list()).map((s) => s.name)).toEqual([DUNE.name, RPC.name]);
  });

  it("a fault of the audit write: secrets.json has the change, the audit has no line for it, no temp file stays", async () => {
    await store.add({ ...RPC, by: BY });
    const auditBefore = auditText();
    fault.renameFails = 1;
    fault.renameTo = "audit.jsonl";
    await expect(store.add({ ...DUNE, by: BY })).rejects.toThrow(/test fault/);
    expect(fault.renameFails).toBe(0); // the fault hit the audit write, after the write of secrets.json
    expect((await store.list()).map((s) => s.name)).toEqual([DUNE.name, RPC.name]);
    expect(auditText()).toBe(auditBefore);
    expect(readdirSync(dir).sort()).toEqual(["audit.jsonl", "secrets.json"]);
    expect(auditText()).not.toContain(DUNE.value);
    // A new try of the same add finds the name in use.
    expect((await codeOf(store.add({ ...DUNE, by: BY }))).code).toBe("nameInUse");
  });

  it("lands two adds that start at one time", async () => {
    await Promise.all([store.add({ ...RPC, by: BY }), store.add({ ...DUNE, by: BY }), store.add({ ...GECKO, by: BY })]);
    expect((await store.list()).map((s) => s.name)).toEqual([GECKO.name, DUNE.name, RPC.name]);
    expect((await store.auditLines()).length).toBe(3);
  });

  it("refuses the 101st secret", async () => {
    const adds = [];
    for (let i = 0; i < SECRET_LIMITS.max; i++) {
      adds.push(store.add({ name: `TEST_KEY_${String(i).padStart(3, "0")}`, value: `fake-value-${i}-test`, by: BY }));
    }
    await Promise.all(adds);
    expect(await codeOf(store.add({ name: "TEST_KEY_LAST", value: "fake-value-last-test", by: BY }))).toEqual({
      code: "full", status: 400, message: SECRET_ERR.full,
    });
    expect((await store.list()).length).toBe(100);
    await store.replace("TEST_KEY_000", { value: "fake-value-0-new-test", by: BY });
  });
});

describe("a damaged file", () => {
  const damaged = [
    `{ "v": 1, "secrets": { "${RPC.name}": { "value": "${RPC.value}"`, // cut by a hand edit
    "",
    `{ "v": 2, "secrets": {} }`,
    `{ "v": 1, "secrets": [] }`,
    `{ "v": 1 }`,
    `[1, 2]`,
    `{ "v": 1, "secrets": { "${RPC.name}": { "value": 12345678 } } }`,
  ];

  it.each(damaged.map((text, i) => [i, text]))("case %i: the list and each write are a 500 (never an empty list), the file stays", async (_i, text) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file(), text, { mode: 0o640 });
    const writes = [
      () => store.list(),
      () => store.add({ ...DUNE, by: BY }),
      () => store.replace(RPC.name, { value: "fake-rpc-value-0001-new", by: BY }),
      () => store.remove(RPC.name, BY),
      () => store.use([RPC.name], "agent:a1"),
    ];
    for (const run of writes) {
      const e = await codeOf(run());
      expect(e).toEqual({ code: "damaged", status: 500, message: SECRET_ERR.damaged });
      expect(e.message).not.toContain("fake");
    }
    expect(readFileSync(file(), "utf8")).toBe(text);
    expect(mode(file())).toBe(0o640);
    expect(readdirSync(dir)).toEqual(["secrets.json"]);
  });
});

describe("a file that cannot be read", () => {
  it("is `damaged` for the list and for each write (not a thrown file error), and nothing is written", async () => {
    mkdirSync(file(), { recursive: true, mode: 0o700 }); // the name of the file is a folder: EISDIR
    for (const run of [() => store.list(), () => store.add({ ...DUNE, by: BY }), () => store.use([RPC.name], "agent:a1")]) {
      expect(await codeOf(run())).toEqual({ code: "damaged", status: 500, message: SECRET_ERR.damaged });
    }
    expect(readdirSync(dir)).toEqual(["secrets.json"]);
  });

  it("no file is not damaged: the list is empty", async () => {
    expect(await store.list()).toEqual([]);
  });
});

describe("a value with a space at an end, and a note that holds the value", () => {
  it("refuses a value that starts or ends with white space, and a value of spaces only (add and replace)", async () => {
    const want = { code: "valueSpace", status: 400, message: SECRET_ERR.valueSpace };
    for (const v of [` ${DUNE.value}`, `${DUNE.value} `, `\t${DUNE.value}`, `${DUNE.value}\u00a0`, " ".repeat(12)]) {
      expect(await codeOf(store.add({ name: DUNE.name, value: v, by: BY })), JSON.stringify(v)).toEqual(want);
    }
    await store.add({ ...DUNE, by: BY });
    expect(await codeOf(store.replace(DUNE.name, { value: `${ALCHEMY.value} `, by: BY }))).toEqual(want);
    expect(await store.add({ name: ALCHEMY.name, value: "fake value 0004 with spaces inside", by: BY })).toMatchObject({ name: ALCHEMY.name });
    expect(readFileSync(file(), "utf8")).not.toContain(`${ALCHEMY.value} `);
  });

  it("refuses a note that holds the value: at add, and at each replace (new value, new note, or both)", async () => {
    const want = { code: "noteHasValue", status: 400, message: SECRET_ERR.noteHasValue };
    expect(await codeOf(store.add({ ...DUNE, note: `key: ${DUNE.value}`, by: BY }))).toEqual(want);
    expect(await store.list()).toEqual([]);
    await store.add({ ...DUNE, note: `old key was ${ALCHEMY.value}`, by: BY });
    // A new note with the stored value; a new value that the stored note holds; both in one request.
    expect(await codeOf(store.replace(DUNE.name, { note: DUNE.value, by: BY }))).toEqual(want);
    expect(await codeOf(store.replace(DUNE.name, { value: ALCHEMY.value, by: BY }))).toEqual(want);
    expect(await codeOf(store.replace(DUNE.name, { value: GECKO.value, note: `it is ${GECKO.value}`, by: BY }))).toEqual(want);
    // Nothing changed, and no audit line of a refused change.
    expect((await store.use([DUNE.name], "agent:a1"))).toMatchObject({ ok: true, values: { [DUNE.name]: DUNE.value } });
    expect((await store.list())[0].note).toBe(`old key was ${ALCHEMY.value}`);
    expect(auditText().split("\n").filter((l) => l.includes('"note"') || l.includes('"replace"'))).toEqual([]);
    // A new value with a new note that does not hold it is taken.
    expect(await store.replace(DUNE.name, { value: ALCHEMY.value, note: "paid plan", by: BY })).toMatchObject({ note: "paid plan" });
    for (const t of Object.values(want)) expect(String(t)).not.toContain("fake");
  });
});

describe("use", () => {
  beforeEach(async () => {
    await store.add({ ...RPC, by: BY });
    await store.add({ ...GECKO, by: BY });
  });

  it("gives all asked values, and sets usedAt and usedBy", async () => {
    clock += 5000;
    expect(await store.use([RPC.name, GECKO.name, RPC.name], "agent:a1")).toEqual({
      ok: true, values: { [RPC.name]: RPC.value, [GECKO.name]: GECKO.value },
    });
    const list = await store.list();
    for (const s of list) expect([s.usedAt, s.usedBy]).toEqual([clock, "agent:a1"]);
    const uses = (await store.auditLines()).filter((l) => l.act === "use");
    expect(uses).toEqual([
      { at: clock, act: "use", name: RPC.name, by: "agent:a1" },
      { at: clock, act: "use", name: GECKO.name, by: "agent:a1" },
    ]);
  });

  it("is all or nothing: one missing name gives no value", async () => {
    clock += 5000;
    const r = await store.use([RPC.name, DUNE.name, "TEST_GONE"], "task:prices");
    expect(r).toEqual({ ok: false, missing: [DUNE.name, "TEST_GONE"] });
    expect(JSON.stringify(r)).not.toContain("fake");
    for (const s of await store.list()) expect([s.usedAt, s.usedBy]).toEqual([null, null]);
    expect((await store.auditLines()).filter((l) => l.act !== "add")).toEqual([
      { at: clock, act: "refused", name: DUNE.name, by: "task:prices" },
      { at: clock, act: "refused", name: "TEST_GONE", by: "task:prices" },
    ]);
  });

  it("writes at most one use line per name and caller in a minute (also refused)", async () => {
    const t0 = clock;
    const acts = async () => (await store.auditLines()).filter((l) => l.act !== "add").map((l) => [l.at - t0, l.act, l.name, l.by]);
    await store.use([RPC.name], "agent:a1");
    clock = t0 + 30_000;
    await store.use([RPC.name], "agent:a1");
    clock = t0 + 59_999;
    await store.use([RPC.name], "agent:a1");
    await store.use([RPC.name], "agent:a2"); // another caller
    await store.use([GECKO.name], "agent:a1"); // another name
    clock = t0 + 60_000;
    await store.use([RPC.name], "agent:a1");
    expect(await acts()).toEqual([
      [0, "use", RPC.name, "agent:a1"],
      [59_999, "use", RPC.name, "agent:a2"],
      [59_999, "use", GECKO.name, "agent:a1"],
      [60_000, "use", RPC.name, "agent:a1"],
    ]);
    // The last use is always set, also with no audit line.
    clock = t0 + 61_000;
    await store.use([RPC.name], "agent:a1");
    expect((await store.list()).find((s) => s.name === RPC.name)?.usedAt).toBe(t0 + 61_000);
    expect((await acts()).length).toBe(4);
  });

  it("applies the same minute to refused lines", async () => {
    const t0 = clock;
    await store.use(["TEST_GONE"], "agent:a1");
    clock = t0 + 10_000;
    await store.use(["TEST_GONE"], "agent:a1");
    await store.use(["TEST_GONE"], "agent:a1");
    await store.use(["TEST_GONE"], "widget:a1/w1");
    clock = t0 + 60_000;
    await store.use(["TEST_GONE"], "agent:a1");
    expect((await store.auditLines()).filter((l) => l.act === "refused").map((l) => [l.at - t0, l.by])).toEqual([
      [0, "agent:a1"], [10_000, "widget:a1/w1"], [60_000, "agent:a1"],
    ]);
  });

  it("returns at once for no name: no write, no audit line", async () => {
    const before = statSync(file()).ino; // an atomic write makes a new file
    const auditBefore = auditText();
    clock += 5000;
    expect(await store.use([], "agent:a1")).toEqual({ ok: true, values: {} });
    expect(statSync(file()).ino).toBe(before);
    expect(auditText()).toBe(auditBefore);
  });

  it("never holds back a line of a write act", async () => {
    await store.replace(RPC.name, { note: "a", by: BY });
    await store.replace(RPC.name, { note: "b", by: BY });
    expect((await store.auditLines()).filter((l) => l.act === "note").length).toBe(2);
  });
});

describe("caller text in place of a name", () => {
  const UPPER = { name: "ALCHEMY_API_KEY", value: "FAKETESTVALUE0001" }; // a value that fits the name pattern

  beforeEach(async () => {
    await store.add({ ...UPPER, by: BY });
    await store.add({ ...DUNE, by: BY });
  });

  it("writes no value in the audit and in `missing`", async () => {
    const r1 = await store.use([UPPER.value], "agent:a1");
    const r2 = await store.use([DUNE.value], "agent:a1");
    expect(r1).toEqual({ ok: false, missing: ["[secret ALCHEMY_API_KEY]"] });
    expect(r2).toEqual({ ok: false, missing: ["(not a name)"] });
    await store.use([UPPER.value], "widget:a1/w1");
    await store.use([DUNE.value], "widget:a1/w1");
    const text = auditText();
    for (const v of [UPPER.value, DUNE.value]) {
      expect(text).not.toContain(v);
      expect(JSON.stringify([r1, r2])).not.toContain(v);
    }
    expect((await store.auditLines()).filter((l) => l.act === "refused").map((l) => [l.name, l.by])).toEqual([
      ["[secret ALCHEMY_API_KEY]", "agent:a1"],
      ["(not a name)", "agent:a1"],
      ["[secret ALCHEMY_API_KEY]", "widget:a1/w1"],
      ["(not a name)", "widget:a1/w1"],
    ]);
  });

  it("masks a value inside a name-like text, and lists each cleaned text one time", async () => {
    const r = await store.use([`X${UPPER.value}`, "lower-case", DUNE.name, "TEST_GONE", "also lower", DUNE.value], "agent:a1");
    expect(r).toEqual({ ok: false, missing: ["X[secret ALCHEMY_API_KEY]", "(not a name)", "TEST_GONE"] });
    expect(auditText()).not.toContain(UPPER.value);
  });

  it("masks a value in `by`, also a value that the clean-up of control characters makes whole", async () => {
    await store.use(["TEST_GONE"], `agent:${UPPER.value}`);
    await store.use(["TEST_GONE"], "device:fake-dune-\u0007value-0003");
    const info = await store.replace(DUNE.name, { note: "Dune", by: `device:${DUNE.value}` });
    expect(info.changedBy).toBe("device:[secret DUNE_API_KEY]");
    expect((await store.auditLines()).filter((l) => l.act !== "add").map((l) => l.by)).toEqual([
      "agent:[secret ALCHEMY_API_KEY]", "device:[secret DUNE_API_KEY]", "device:[secret DUNE_API_KEY]",
    ]);
    const text = auditText();
    for (const v of [UPPER.value, DUNE.value]) expect(text).not.toContain(v);
    // The value of the add itself is masked in its own line.
    const added = await store.add({ name: "TEST_NEW_KEY", value: "fake-new-value-0005", by: "device:fake-new-value-0005" });
    expect(added.changedBy).toBe("device:[secret TEST_NEW_KEY]");
    expect(auditText()).not.toContain("fake-new-value-0005");
  });
});

describe("the audit", () => {
  it("holds no value and no length: each line is { at, act, name, by }", async () => {
    await store.add({ ...RPC, by: BY });
    await store.add({ ...ALCHEMY, note: "Main net", by: BY });
    await store.replace(RPC.name, { value: "fake-rpc-value-0001-replaced", by: BY });
    await store.replace(ALCHEMY.name, { note: "Test net", by: BY });
    await store.use([RPC.name, ALCHEMY.name], "agent:a1");
    await store.use([RPC.name, "TEST_GONE"], "agent:a2");
    await store.remove(ALCHEMY.name, BY);
    const text = auditText();
    for (const v of [...ALL_VALUES, "fake-rpc-value-0001-replaced"]) expect(text).not.toContain(v);
    const lines = await store.auditLines();
    expect(lines.map((l) => l.act)).toEqual(["add", "add", "replace", "note", "use", "use", "refused", "delete"]);
    for (const l of lines) {
      expect(Object.keys(l)).toEqual(["at", "act", "name", "by"]);
      expect(l.at).toBe(clock);
    }
    expect(text.trim().split("\n").length).toBe(lines.length);
  });

  it("keeps the last 5000 lines", async () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const old: AuditLine[] = [];
    for (let i = 0; i < SECRET_LIMITS.auditKeep; i++) old.push({ at: i, act: "use", name: `TEST_OLD_${i}`, by: "agent:old" });
    writeFileSync(auditFile(), old.map((l) => JSON.stringify(l) + "\n").join(""), { mode: 0o600 });
    await store.add({ ...RPC, by: BY });
    await store.add({ ...DUNE, by: BY });
    const lines = await store.auditLines();
    expect(lines.length).toBe(5000);
    expect(lines[0].name).toBe("TEST_OLD_2");
    expect(lines.slice(-2).map((l) => l.name)).toEqual([RPC.name, DUNE.name]);
    expect(mode(auditFile())).toBe(0o600);
    expect(readdirSync(dir).sort()).toEqual(["audit.jsonl", "secrets.json"]);
  });

  it("is empty with no file", async () => {
    expect(await store.auditLines()).toEqual([]);
    expect(await store.list()).toEqual([]);
  });
});
