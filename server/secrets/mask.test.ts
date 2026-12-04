// server/secrets/mask.test.ts — the mask of the server: off until configured, the file read at
// each call, the last good read for a damaged file, and the deep form for JSON-like values.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SECRETS_FILE, readPairs } from "../../bin/lib/secret-mask.mjs";
import { configureMask, maskDeep, maskSecrets } from "./mask.js";
import { SecretStore, secretsDirOf } from "./store.js";

// Count the reads of the file: the real readPairs behind a spy.
vi.mock("../../bin/lib/secret-mask.mjs", async (orig) => {
  const real = await orig<typeof import("../../bin/lib/secret-mask.mjs")>();
  return { ...real, readPairs: vi.fn(real.readPairs) };
});
const reads = vi.mocked(readPairs);

const RPC = { name: "HELIUS_RPC_URL", value: "fake-rpc-value-0001" };
const DUNE = { name: "DUNE_API_KEY", value: "fake-dune-value-0003" };
const BY = "device:Test phone";

let dir: string;
let store: SecretStore;
beforeEach(() => {
  dir = secretsDirOf(mkdtempSync(join(process.env.CHIEF_DATA_DIR ?? tmpdir(), "secrets-mask-")));
  store = new SecretStore(dir);
  reads.mockClear();
});
afterEach(() => {
  configureMask(null);
  vi.restoreAllMocks();
});

describe("maskSecrets", () => {
  it("is off until configured, and off again with null", async () => {
    await store.add({ ...RPC, by: BY });
    const text = `key ${RPC.value}`;
    expect(maskSecrets(text)).toBe(text);
    configureMask(dir);
    expect(maskSecrets(text)).toBe("key [secret HELIUS_RPC_URL]");
    configureMask(null);
    expect(maskSecrets(text)).toBe(text);
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("gives the same text with no file and with an empty store", async () => {
    configureMask(dir);
    expect(maskSecrets(`a ${RPC.value}`)).toBe(`a ${RPC.value}`);
    await store.add({ ...RPC, by: BY });
    await store.remove(RPC.name, BY);
    expect(maskSecrets(`a ${RPC.value}`)).toBe(`a ${RPC.value}`);
  });

  it("reads the file at each call: an add, a replace and a delete act at once", async () => {
    configureMask(dir);
    await store.add({ ...RPC, by: BY });
    expect(maskSecrets(`${RPC.value} ${DUNE.value}`)).toBe(`[secret HELIUS_RPC_URL] ${DUNE.value}`);
    await store.add({ ...DUNE, by: BY });
    expect(maskSecrets(`${RPC.value} ${DUNE.value}`)).toBe("[secret HELIUS_RPC_URL] [secret DUNE_API_KEY]");
    await store.replace(RPC.name, { value: "fake-rpc-value-0001-new", by: BY });
    expect(maskSecrets("fake-rpc-value-0001-new")).toBe("[secret HELIUS_RPC_URL]");
    await store.remove(DUNE.name, BY);
    expect(maskSecrets(DUNE.value)).toBe(DUNE.value);
  });
});

describe("a file that is damaged or cannot be read", () => {
  const file = () => join(dir, SECRETS_FILE);
  const text = `a ${RPC.value} b ${DUNE.value}`;
  const masked = "a [secret HELIUS_RPC_URL] b [secret DUNE_API_KEY]";

  it("keeps the pairs of the last good read, and logs one line with no value until a read is good again", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.add({ ...RPC, by: BY });
    await store.add({ ...DUNE, by: BY });
    configureMask(dir);
    expect(maskSecrets(text)).toBe(masked);
    const good = readFileSync(file(), "utf8");
    // A hand edit cuts the file: the mask stays on, with the values of the last good read.
    writeFileSync(file(), good.slice(0, good.length - 20));
    for (let i = 0; i < 3; i++) expect(maskSecrets(text)).toBe(masked);
    expect(maskDeep({ t: text })).toEqual({ t: masked });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/cannot be used \(not JSON\)/);
    // Other kinds of a bad file: no new line, the same result.
    for (const bad of ["", "[]", `{"v":2,"secrets":{}}`]) {
      writeFileSync(file(), bad);
      expect(maskSecrets(text), bad).toBe(masked);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    // The file is good again: one line, and the mask follows the file again.
    writeFileSync(file(), good);
    expect(maskSecrets(text)).toBe(masked);
    expect(warn).toHaveBeenCalledTimes(2);
    await store.remove(DUNE.name, BY);
    expect(maskSecrets(text)).toBe(`a [secret HELIUS_RPC_URL] b ${DUNE.value}`);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const call of warn.mock.calls) for (const v of [RPC.value, DUNE.value]) expect(String(call[0])).not.toContain(v);
  });

  it("a read error that is not `no file` keeps the last good pairs too; a file that is gone is a good read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.add({ ...RPC, by: BY });
    configureMask(dir);
    expect(maskSecrets(RPC.value)).toBe("[secret HELIUS_RPC_URL]");
    // The name of the file is a folder now: the read fails with EISDIR.
    renameSync(file(), `${file()}.kept`);
    mkdirSync(file());
    expect(maskSecrets(RPC.value)).toBe("[secret HELIUS_RPC_URL]");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/cannot be used \(EISDIR\)/);
    // No file: the store is empty, and the mask has no pair.
    rmdirSync(file());
    expect(maskSecrets(RPC.value)).toBe(RPC.value);
  });

  it("a record with no value: the mask has the last good pairs and the records that the read still gets", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.add({ ...RPC, by: BY });
    configureMask(dir);
    expect(maskSecrets(text)).toBe(`a [secret HELIUS_RPC_URL] b ${DUNE.value}`);
    const doc = JSON.parse(readFileSync(file(), "utf8")) as { secrets: Record<string, unknown> };
    doc.secrets = { [DUNE.name]: { ...(doc.secrets[RPC.name] as object), value: DUNE.value }, TEST_BAD: { value: 5 } };
    writeFileSync(file(), JSON.stringify(doc));
    expect(maskSecrets(text)).toBe(masked);
  });

  it("with no good read since the start, a damaged file gives no pair (and one line)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file(), `{"v":1,"secrets":{"${RPC.name}":{"value":"${RPC.value}"`);
    configureMask(dir);
    expect(maskSecrets(text)).toBe(text);
    expect(maskSecrets(text)).toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain(RPC.value);
  });

  it("configureMask drops the kept pairs", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await store.add({ ...RPC, by: BY });
    configureMask(dir);
    expect(maskSecrets(RPC.value)).toBe("[secret HELIUS_RPC_URL]");
    writeFileSync(file(), "not json");
    configureMask(dir);
    expect(maskSecrets(RPC.value)).toBe(RPC.value);
  });
});

describe("maskDeep", () => {
  it("masks each string of a JSON-like value with one read of the file, and keeps the input as it is", async () => {
    await store.add({ ...RPC, by: BY });
    await store.add({ ...DUNE, by: BY });
    configureMask(dir);
    const input = {
      kind: "assistant",
      at: 17,
      done: true,
      gone: null,
      none: undefined,
      text: `the url is ${RPC.value}`,
      tool: { name: "Bash", input: { command: `curl ${RPC.value}` }, args: ["-H", `X-Key: ${DUNE.value}`, 3] },
      items: [[DUNE.value], { deep: [{ deeper: RPC.value }] }],
      plain: { a: "no value", b: [1, 2] },
    };
    const before = JSON.stringify(input);
    const out = maskDeep(input);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(out).toEqual({
      kind: "assistant",
      at: 17,
      done: true,
      gone: null,
      none: undefined,
      text: "the url is [secret HELIUS_RPC_URL]",
      tool: { name: "Bash", input: { command: "curl [secret HELIUS_RPC_URL]" }, args: ["-H", "X-Key: [secret DUNE_API_KEY]", 3] },
      items: [["[secret DUNE_API_KEY]"], { deep: [{ deeper: "[secret HELIUS_RPC_URL]" }] }],
      plain: { a: "no value", b: [1, 2] },
    });
    expect(JSON.stringify(input)).toBe(before);
    expect(out.plain).toBe(input.plain); // a part with no match keeps its reference
    const json = JSON.stringify(out);
    for (const v of [RPC.value, DUNE.value]) expect(json).not.toContain(v);
  });

  it("gives the same object when nothing matches, when off and with no secrets", async () => {
    const input = { text: "nothing", list: ["a", { b: "c" }], n: 1 };
    expect(maskDeep(input)).toBe(input);
    configureMask(dir);
    expect(maskDeep(input)).toBe(input);
    await store.add({ ...RPC, by: BY });
    expect(maskDeep(input)).toBe(input);
    const list = ["x", "y"];
    expect(maskDeep(list)).toBe(list);
  });

  it("masks a plain string and leaves other leaves as they are", async () => {
    await store.add({ ...RPC, by: BY });
    configureMask(dir);
    expect(maskDeep(RPC.value)).toBe("[secret HELIUS_RPC_URL]");
    expect(maskDeep(12)).toBe(12);
    expect(maskDeep(null)).toBe(null);
    const date = new Date(0);
    expect(maskDeep({ date }).date).toBe(date);
  });
});
