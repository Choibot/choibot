// server/tokens/prices.ts — the vendors' API list prices, in USD per million tokens, for the cost
// estimate of the Usage page. An estimate, never a bill: most users have a subscription with a
// fixed price, and the records do not show every price modifier (fast mode, the batch discount, a
// region uplift, the long-context price of a Codex model).
//
// Sources, read on 2026-12-10 (PRICES_READ):
//  - Claude: https://platform.claude.com/docs/en/about-claude/pricing (Model pricing, and Long
//    context pricing for the two prices of Claude Haiku 5.5).
//  - OpenAI: https://developers.openai.com/api/docs/pricing (Standard, short context: up to 272K
//    input tokens) and https://developers.openai.com/api/docs/guides/prompt-caching (GPT-5.6 and
//    later bill a cache write; earlier models bill it as input).
//
// A model that is not in this file has no price: the report counts its tokens apart. A later
// price change edits this file.
import type { Part } from "./reader.js";

export const PRICES_READ = "2026-12-10";

export type Price = {
  input: number;     // new input
  write: number;     // a cache write of the short lifetime (Claude: 5 minutes; OpenAI: 30 minutes)
  writeLong: number; // a cache write of the long lifetime (Claude: 1 hour; OpenAI: 12 hours)
  read: number;      // a cache read
  output: number;
};
// `tier`: a request whose prompt (all its input, cache reads and writes too) is over `above`
// tokens pays `price` for all of its tokens.
type Entry = Price & { tier?: { above: number; price: Price } };

const claude = (input: number, write: number, writeLong: number, read: number, output: number): Entry => ({ input, write, writeLong, read, output });
// OpenAI columns: input, cached input, output, 30m write, 12h write (no write price: as input).
const openai = (input: number, read: number, output: number, write = input, writeLong = input): Entry => ({ input, write, writeLong, read, output });

const fable52 = claude(8, 10, 16, 0.2, 40);
const fable51 = claude(10, 12.5, 20, 0.25, 50);
const fable5 = claude(10, 12.5, 20, 1, 50);
const opus45 = claude(5, 6.25, 10, 0.5, 25);
const opus4 = claude(15, 18.75, 30, 1.5, 75);
const sonnet4 = claude(3, 3.75, 6, 0.3, 15);

const TABLE = new Map<string, Entry>([
  ["claude-fable-5-2", fable52], ["claude-mythos-5-2", fable52],
  ["claude-fable-5-1", fable51], ["claude-mythos-5-1", fable51],
  ["claude-fable-5", fable5], ["claude-mythos-5", fable5],
  ["claude-opus-5-5", claude(4, 5, 8, 0.2, 20)],
  ["claude-opus-5", opus45], ["claude-opus-4-8", opus45], ["claude-opus-4-7", opus45], ["claude-opus-4-6", opus45], ["claude-opus-4-5", opus45],
  ["claude-opus-4-1", opus4], ["claude-opus-4", opus4],
  ["claude-sonnet-5-5", claude(2, 2.5, 4, 0.1, 10)],
  ["claude-sonnet-5", claude(2, 2.5, 4, 0.2, 10)],
  ["claude-sonnet-4-6", sonnet4], ["claude-sonnet-4-5", sonnet4], ["claude-sonnet-4", sonnet4],
  ["claude-haiku-5-5", { ...claude(0.1, 0.125, 0.2, 0.01, 0.5), tier: { above: 100_000, price: claude(0.5, 0.625, 1, 0.05, 2.5) } }],
  ["claude-haiku-4-5", claude(1, 1.25, 2, 0.1, 5)],

  ["gpt-6.2-astra", openai(8, 0.4, 40, 10, 20)],
  ["gpt-6.2-sol", openai(2, 0.1, 10, 2.5, 5)],
  ["gpt-6.1-sol", openai(2, 0.1, 10, 2.5, 5)],
  ["gpt-6.1-terra", openai(1, 0.05, 5, 1.25, 2.5)],
  ["gpt-6-astra", openai(10, 1, 50, 12.5, 25)],
  ["gpt-6-sol", openai(2, 0.2, 10, 2.5, 5)],
  ["gpt-6-luna", openai(0.1, 0.01, 0.5, 0.125, 0.25)],
  ["gpt-5.6-sol", openai(5, 0.5, 30, 6.25, 12.5)],
  ["gpt-5.6-terra", openai(2, 0.2, 12, 2.5, 5)],
  ["gpt-5.6-luna", openai(0.2, 0.02, 1.2, 0.25, 0.5)],
  ["gpt-5.5", openai(5, 0.5, 30)],
  ["gpt-5.4", openai(2.5, 0.25, 15)],
  ["gpt-5.4-mini", openai(0.75, 0.075, 4.5)],
  ["gpt-5.4-nano", openai(0.2, 0.02, 1.25)],
  ["gpt-5.3-codex", openai(1.75, 0.175, 14)],
  ["gpt-5.2", openai(1.75, 0.175, 14)],
  ["gpt-5.1", openai(1.25, 0.125, 10)],
  ["gpt-5", openai(1.25, 0.125, 10)],
  ["gpt-5-mini", openai(0.25, 0.025, 2)],
  ["gpt-5-nano", openai(0.05, 0.005, 0.4)],
]);

// A model key of the roll-up (lower case) → its entry; a dated name ("claude-opus-4-20250514",
// "gpt-5.1-2025-11-13") has the price of its family.
const DATED = /^(.+?)-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
function entryOf(model: string): Entry | undefined {
  return TABLE.get(model) ?? TABLE.get(DATED.exec(model)?.[1] ?? "");
}

// The prompt size over which a request of this model pays its higher price, or null (one price).
export function tierAbove(model: string): number | null {
  return entryOf(model)?.tier?.above ?? null;
}

export function priceOf(model: string, high = false): Price | null {
  const e = entryOf(model);
  if (!e) return null;
  return high && e.tier ? e.tier.price : e;
}

// The cost of one roll-up part in USD: [new, read again] (new = input, cache writes and output;
// read again = cache reads). Null: the model has no price.
export function costOf(model: string, high: boolean, p: Part): [number, number] | null {
  const pr = priceOf(model, high);
  if (!pr) return null;
  const long = Math.min(p[6], p[1]);
  return [(p[0] * pr.input + (p[1] - long) * pr.write + long * pr.writeLong + p[3] * pr.output) / 1e6, (p[2] * pr.read) / 1e6];
}
