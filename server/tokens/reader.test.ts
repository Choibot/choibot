import { describe, expect, it } from "vitest";
import { codexTurnTokens, newCursor, readFrom, utcDay, type FileDays } from "./reader.js";
import { answer, MARK, prompt, toolResult } from "./testkit.js";

// A transcript over bytes in memory.
const mem = (text: string) => {
  const b = Buffer.from(text);
  return { size: b.length, t: { read: async (pos: number, len: number) => b.subarray(pos, pos + len) } };
};

async function readAll(text: string, o: { sub?: boolean; codex?: boolean; piece?: number; longMax?: number } = {}) {
  const f = mem(text);
  const cur = newCursor();
  const days: FileDays = {};
  await readFrom(f.t, f.size, cur, days, { sub: o.sub ?? false, codex: o.codex ?? false, piece: o.piece, longMax: o.longMax });
  return { cur, days, size: f.size };
}

describe("reader", () => {
  it("counts one answer written on several lines once, with the largest value of each field", async () => {
    const text = [
      answer({ id: "m1", i: 10, cw: 100, cr: 0, out: 1 }),
      answer({ id: "m1", i: 10, cw: 100, cr: 0, out: 40 }),
      answer({ id: "m1", i: 12, cw: 90, cr: 0, out: 30 }),
      answer({ id: "m2", i: 1, cr: 500, out: 5 }),
    ].join("\n") + "\n";
    const { days, cur, size } = await readAll(text);
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([13, 100, 500, 45, 2, 0, 0]);
    expect(cur.pos).toBe(size);
  });

  it("puts sidechain lines and sub-agent files in the sub-agent part", async () => {
    const side = await readAll(`${answer({ id: "a", i: 5, side: true })}\n${answer({ id: "b", i: 7 })}\n`);
    expect(side.days["2026-12-09"]["s|claude-opus-5-5"]).toEqual([5, 0, 0, 0, 1, 0, 0]);
    expect(side.days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([7, 0, 0, 0, 1, 0, 0]);
    const sub = await readAll(`${answer({ id: "c", i: 3 })}\n${prompt()}\n`, { sub: true });
    expect(sub.days["2026-12-09"]).toEqual({ "s|claude-opus-5-5": [3, 0, 0, 0, 1, 0, 0] });
  });

  it("skips a broken line and an empty file", async () => {
    const r = await readAll(`{"type":"assistant","message":{"usage":{\n${answer({ id: "x", out: 2 })}\n`);
    expect(r.days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([0, 0, 0, 2, 1, 0, 0]);
    const e = await readAll("");
    expect(e.days).toEqual({});
    expect(e.cur.pos).toBe(0);
  });

  it("keeps the position before a line that is not written to its end yet", async () => {
    const whole = `${answer({ id: "w", i: 1 })}\n`;
    const cut = answer({ id: "z", i: 50 }).slice(0, 40);
    const f = mem(whole + cut);
    const cur = newCursor();
    const days: FileDays = {};
    await readFrom(f.t, f.size, cur, days, { sub: false, codex: false });
    expect(cur.pos).toBe(Buffer.byteLength(whole));
    expect(days["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(1);
    // The rest arrives: the next read starts at the saved position and counts the line once.
    const g = mem(whole + answer({ id: "z", i: 50 }) + "\n");
    await readFrom(g.t, g.size, cur, days, { sub: false, codex: false });
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([51, 0, 0, 0, 2, 0, 0]);
  });

  it("splits days at midnight UTC", async () => {
    const { days } = await readAll(`${answer({ id: "d1", i: 1, ts: "2026-12-09T23:59:59.900Z" })}\n${answer({ id: "d2", i: 2, ts: "2026-12-10T00:00:00.100Z" })}\n`);
    expect(days["2026-12-09"]["m|claude-opus-5-5"][0]).toBe(1);
    expect(days["2026-12-10"]["m|claude-opus-5-5"][0]).toBe(2);
  });

  it("skips answers with no tokens and synthetic answers", async () => {
    const { days } = await readAll(`${answer({ id: "n0" })}\n${answer({ id: "sy", i: 9, model: "<synthetic>" })}\n`);
    expect(days).toEqual({});
  });

  it("counts a prompt, and not a tool result, a meta line or a summary", async () => {
    const text = [
      prompt(),
      prompt(undefined, { isMeta: true }),
      prompt(undefined, { isCompactSummary: true }),
      toolResult(`out ${MARK}`),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "two" }] }, uuid: "p2", timestamp: "2026-12-09T11:00:00Z" }),
    ].join("\n") + "\n";
    const { days } = await readAll(text);
    expect(days["2026-12-09"]).toEqual({ p: [0, 0, 0, 0, 0, 2, 0] });
  });

  it("skips a line longer than the limit across pieces, and counts the next line", async () => {
    const long = toolResult("x".repeat(5000));
    const text = `${answer({ id: "before", i: 1 })}\n${long}\n${answer({ id: "after", i: 2 })}\n`;
    const { days, cur, size } = await readAll(text, { piece: 256, longMax: 1024 });
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([3, 0, 0, 0, 2, 0, 0]);
    expect(cur.pos).toBe(size);
  });

  it("reads a long answer line across small pieces without losing it", async () => {
    const big = answer({ id: "big", i: 4, text: "y".repeat(3000) });
    const { days } = await readAll(`${big}\n${answer({ id: "next", i: 1 })}\n`, { piece: 100, longMax: 10_000 });
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([5, 0, 0, 0, 2, 0, 0]);
  });

  it("reads the same through readInto, with a line across pieces", async () => {
    const text = `${answer({ id: "i1", i: 2, text: "z".repeat(700) })}\n${toolResult("q".repeat(4000))}\n${answer({ id: "i2", cr: 9 })}\n`;
    const b = Buffer.from(text);
    const src = { read: async () => Buffer.alloc(0), readInto: async (dst: Buffer, off: number, pos: number, len: number) => b.copy(dst, off, pos, Math.min(b.length, pos + len)) };
    const cur = newCursor();
    const days: FileDays = {};
    await readFrom(src, b.length, cur, days, { sub: false, codex: false, piece: 128, longMax: 2048 });
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([2, 0, 9, 0, 2, 0, 0]);
    expect(cur.pos).toBe(b.length);
  });

  it("never keeps a text of a record", async () => {
    const text = [prompt(), answer({ id: "q", i: 1, out: 2 }), toolResult(`${MARK} result`), answer({ id: "r", model: `bad model ${MARK}`, i: 1 })].join("\n") + "\n";
    const { days, cur } = await readAll(text);
    const out = JSON.stringify({ days, cur });
    expect(out).not.toContain(MARK);
    expect(days["2026-12-09"]["m|other"]).toEqual([1, 0, 0, 0, 1, 0, 0]);
  });

  it("counts a Codex turn from its numbers line, with the model of the answer before it", async () => {
    const text = [
      JSON.stringify({ type: "user", uuid: "c1", timestamp: "2026-12-09T08:00:00Z", message: { role: "user", content: [{ type: "text", text: MARK }] } }),
      JSON.stringify({ type: "assistant", uuid: "c2", timestamp: "2026-12-09T08:00:05Z", message: { role: "assistant", model: "gpt-6.2-sol", content: [{ type: "text", text: MARK }] } }),
      JSON.stringify({ type: "system", subtype: "turn_note", uuid: "c3", timestamp: "2026-12-09T08:00:06Z", text: "Tokens: 1,000 in (400 cached), 50 out" }),
      JSON.stringify({ type: "system", subtype: "turn_usage", uuid: "c4", timestamp: "2026-12-09T08:00:06Z", usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50 } }),
      JSON.stringify({ type: "system", subtype: "turn_usage", uuid: "c5", timestamp: "2026-12-09T09:00:06Z", usage: { input_tokens: 10, output_tokens: 5 } }),
    ].join("\n") + "\n";
    const { days, cur } = await readAll(text, { codex: true });
    expect(days["2026-12-09"]["m|gpt-6.2-sol"]).toEqual([610, 0, 400, 55, 2, 0, 0]);
    expect(days["2026-12-09"].p).toEqual([0, 0, 0, 0, 0, 1, 0]);
    expect(JSON.stringify({ days, cur })).not.toContain(MARK);
  });

  it("keeps the long part of a cache write when the answer gives the split", async () => {
    const text = [
      answer({ id: "k1", i: 10, cw: 100, cw1h: 60, out: 1 }),
      answer({ id: "k1", i: 10, cw: 100, cw1h: 60, out: 9 }),
      answer({ id: "k2", i: 1, cw: 50 }),
      // A split larger than the write counts as the write.
      answer({ id: "k3", i: 1, cw: 5, cw1h: 5 }),
    ].join("\n") + "\n";
    const { days } = await readAll(text.replace('"ephemeral_1h_input_tokens":5}', '"ephemeral_1h_input_tokens":8}'));
    expect(days["2026-12-09"]["m|claude-opus-5-5"]).toEqual([12, 155, 0, 9, 3, 0, 65]);
  });

  it("marks an answer over the tier of its model, by its whole prompt", async () => {
    const text = [
      answer({ id: "h1", model: "claude-haiku-5-5", i: 10, cw: 40_000, cr: 60_000, out: 5 }),
      answer({ id: "h2", model: "claude-haiku-5-5", i: 10, cw: 40_000, cr: 59_990, out: 5 }),
      answer({ id: "h3", model: "claude-opus-5-5", i: 500_000, out: 5 }),
    ].join("\n") + "\n";
    const { days } = await readAll(text);
    expect(days["2026-12-09"]).toEqual({
      "m|claude-haiku-5-5|hi": [10, 40_000, 60_000, 5, 1, 0, 0],
      "m|claude-haiku-5-5": [10, 40_000, 59_990, 5, 1, 0, 0],
      "m|claude-opus-5-5": [500_000, 0, 0, 5, 1, 0, 0],
    });
  });

  it("drops the Codex model when an answer gives none", async () => {
    const line = (o: object) => JSON.stringify({ timestamp: "2026-12-09T08:00:05Z", ...o });
    const turn = line({ type: "system", subtype: "turn_usage", usage: { input_tokens: 10, output_tokens: 1 } });
    const text = [
      line({ type: "assistant", message: { role: "assistant", model: "gpt-6.2-sol", content: [] } }), turn,
      line({ type: "assistant", message: { role: "assistant", model: null, content: [] } }), turn,
    ].join("\n") + "\n";
    const { days, cur } = await readAll(text, { codex: true });
    expect(days["2026-12-09"]["m|gpt-6.2-sol"]).toEqual([10, 0, 0, 1, 1, 0, 0]);
    expect(days["2026-12-09"]["m|codex"]).toEqual([10, 0, 0, 1, 1, 0, 0]);
    expect(cur.model).toBeUndefined();
  });
});

describe("codexTurnTokens", () => {
  it("maps the fields of a turn and refuses other shapes", () => {
    expect(codexTurnTokens({ input_tokens: 100, cached_input_tokens: 30, output_tokens: 7 })).toEqual([70, 0, 30, 7, 0]);
    expect(codexTurnTokens({ input_tokens: 5, cached_input_tokens: 9, output_tokens: 1 })).toEqual([0, 0, 9, 1, 0]);
    // The written tokens are a part of input_tokens, and never more than the rest of it.
    expect(codexTurnTokens({ input_tokens: 100, cached_input_tokens: 30, cache_write_input_tokens: 20, output_tokens: 7 })).toEqual([50, 20, 30, 7, 0]);
    expect(codexTurnTokens({ input_tokens: 100, cached_input_tokens: 90, cache_write_input_tokens: 20, output_tokens: 7 })).toEqual([0, 10, 90, 7, 0]);
    expect(codexTurnTokens({ input_tokens: 1, cache_write_input_tokens: "2" })).toBeNull();
    expect(codexTurnTokens(null)).toBeNull();
    expect(codexTurnTokens({ input_tokens: "1" })).toBeNull();
  });
});

describe("utcDay", () => {
  it("gives the UTC day of a time stamp", () => {
    expect(utcDay("2026-12-09T23:59:59.999Z")).toBe("2026-12-09");
    expect(utcDay("2026-12-10T01:00:00+02:00")).toBe("2026-12-09");
    expect(utcDay("no")).toBeNull();
    expect(utcDay(5)).toBeNull();
  });
});
