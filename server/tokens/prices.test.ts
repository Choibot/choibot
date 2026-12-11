import { describe, expect, it } from "vitest";
import { costOf, priceOf, tierAbove } from "./prices.js";
import type { Part } from "./reader.js";

const M = 1_000_000;
const part = (i: number, cw: number, cr: number, out: number, long = 0): Part => [i, cw, cr, out, 1, 0, long];

describe("prices", () => {
  it("finds a model by its name, and a dated name by its family", () => {
    expect(priceOf("claude-opus-5-5")).toMatchObject({ input: 4, write: 5, writeLong: 8, read: 0.2, output: 20 });
    expect(priceOf("claude-sonnet-4-20250514")).toMatchObject({ input: 3, output: 15 });
    expect(priceOf("gpt-5.1-2025-11-13")).toMatchObject({ input: 1.25, read: 0.125, output: 10 });
    // An OpenAI model with no write price bills a write as input.
    expect(priceOf("gpt-5.4")).toMatchObject({ input: 2.5, write: 2.5, writeLong: 2.5 });
  });

  it("has no price for an unknown name, a fallback name or a name of the object prototype", () => {
    for (const m of ["other", "codex", "gpt-5.1-codex", "claude-opus-9-9", "constructor", "__proto__", "toString", ""]) {
      expect(priceOf(m)).toBeNull();
      expect(costOf(m, false, part(M, 0, 0, 0))).toBeNull();
    }
  });

  it("gives the tier of Claude Haiku 5.5 only", () => {
    expect(tierAbove("claude-haiku-5-5")).toBe(100_000);
    expect(tierAbove("claude-opus-5-5")).toBeNull();
    expect(tierAbove("other")).toBeNull();
    expect(priceOf("claude-haiku-5-5", true)).toMatchObject({ input: 0.5, read: 0.05, output: 2.5 });
    // A model with one price keeps it when the key has the mark.
    expect(priceOf("claude-opus-5-5", true)).toMatchObject({ input: 4 });
  });

  it("costs the short and the long cache write at their own prices", () => {
    // Sonnet 5.5: 1M × 2 + 0.75M × 2.50 + 0.25M × 4 + 0.5M × 10 = 9.875; 2M × 0.10 = 0.2.
    expect(costOf("claude-sonnet-5-5", false, part(M, M, 2 * M, M / 2, M / 4))).toEqual([9.875, 0.2]);
    // A long part larger than the write counts as the write.
    expect(costOf("claude-sonnet-5-5", false, part(0, M, 0, 0, 5 * M))).toEqual([4, 0]);
    // OpenAI GPT-5.6 and later: the write of 30 minutes.
    expect(costOf("gpt-5.6-terra", false, part(0, M, 0, 0))).toEqual([2.5, 0]);
  });
});
