// server/widgets/kitSource.test.ts — which "kit" values of meta.json count, and where the kit's text
// comes from: the console's own files, one read for a process in production, a read on each call in
// development. What the kit itself does: kit.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";

vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return { ...real, readFile: vi.fn(real.readFile) };
});
const reads = vi.mocked(readFile);

// A fresh module for each test: the kept text belongs to one process.
async function fresh(): Promise<typeof import("./kit.js")> {
  vi.resetModules();
  return import("./kit.js");
}
afterEach(() => { vi.unstubAllEnvs(); reads.mockClear(); });

describe("kitVersion", () => {
  it("only the number 1 is a version", async () => {
    const { kitVersion } = await fresh();
    expect(kitVersion(1)).toBe(1);
    for (const v of ["1", true, 2, 0, -1, 1.5, NaN, null, undefined, [1], { v: 1 }]) expect(kitVersion(v), String(v)).toBeUndefined();
  });
});

describe("kitSource", () => {
  it("gives the two files beside the module, as text", async () => {
    const { kitSource } = await fresh();
    const kit = await kitSource(1);
    expect(Object.keys(kit).sort()).toEqual(["css", "js"]);
    expect(kit.css.trim()).not.toBe("");
    expect(kit.js.trim()).not.toBe("");
    const files = reads.mock.calls.map(([f]) => String(f));
    expect(files).toHaveLength(2);
    expect(files.every((f) => /\/server\/widgets\/kit\/1\/kit\.(css|js)$/.test(f))).toBe(true);
  });
  it("production: one read for a process, also for two calls at the same time", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { kitSource } = await fresh();
    const [a, b] = await Promise.all([kitSource(1), kitSource(1)]);
    expect(await kitSource(1)).toEqual(a);
    expect(b).toEqual(a);
    expect(reads).toHaveBeenCalledTimes(2);
  });
  it("production: a read that fails is not kept; the next call reads again", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { kitSource } = await fresh();
    reads.mockRejectedValueOnce(new Error("EMFILE"));
    await expect(kitSource(1)).rejects.toThrow("EMFILE");
    expect((await kitSource(1)).js.trim()).not.toBe("");
  });
  it("development: each call reads again, so a change of the files shows", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const { kitSource } = await fresh();
    await kitSource(1);
    await kitSource(1);
    expect(reads).toHaveBeenCalledTimes(4);
  });
});
