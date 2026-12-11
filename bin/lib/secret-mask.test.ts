// bin/lib/secret-mask.test.ts — the mask of secret values (text and stream forms), the read of the
// pairs, and the brief text of bin/lib/secret-brief.mjs.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { secretsBrief, widgetKeyLine } from "./secret-brief.mjs";
import { SECRETS_FILE, createStreamMask, maskText, maskToken, readPairs, readPairsSync, type SecretPair } from "./secret-mask.mjs";

const RPC: SecretPair = { name: "HELIUS_RPC_URL", value: "fake-rpc-value-0001" };
const GECKO: SecretPair = { name: "COINGECKO_API_KEY", value: "fake-gecko-value-0002" };

// The stream form, with the input cut at the given byte offsets.
function streamed(text: string, pairs: SecretPair[], cuts: number[]): string {
  const buf = Buffer.from(text);
  const m = createStreamMask(pairs);
  const out: Buffer[] = [];
  let from = 0;
  for (const cut of [...cuts, buf.length]) {
    out.push(m.push(buf.subarray(from, cut)));
    from = cut;
  }
  out.push(m.end());
  return Buffer.concat(out).toString("utf8");
}
const byteByByte = (text: string, pairs: SecretPair[]) =>
  streamed(text, pairs, Array.from({ length: Buffer.byteLength(text) }, (_, i) => i));

// A small random source with a fixed seed (mulberry32): each run tests the same texts.
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("maskToken", () => {
  it("is [secret NAME]", () => {
    expect(maskToken("HELIUS_RPC_URL")).toBe("[secret HELIUS_RPC_URL]");
    expect(SECRETS_FILE).toBe("secrets.json");
  });
});

describe("maskText", () => {
  it("masks an exact value, each time it is there", () => {
    expect(maskText(`url=${RPC.value} again ${RPC.value}`, [RPC])).toBe("url=[secret HELIUS_RPC_URL] again [secret HELIUS_RPC_URL]");
    expect(maskText(RPC.value, [RPC])).toBe("[secret HELIUS_RPC_URL]");
  });

  it("masks two values", () => {
    expect(maskText(`${GECKO.value} and ${RPC.value}.`, [RPC, GECKO])).toBe("[secret COINGECKO_API_KEY] and [secret HELIUS_RPC_URL].");
  });

  it("gives the same text when nothing matches, or with no pairs", () => {
    const text = "no value here: fake-rpc-value-000 (one short)";
    expect(maskText(text, [RPC, GECKO])).toBe(text);
    expect(maskText(text, [])).toBe(text);
    expect(maskText("", [RPC])).toBe("");
  });

  it("masks the longest value at one position (one value inside another)", () => {
    const short = { name: "TEST_SHORT", value: "fake-key-0001" };
    const long = { name: "TEST_LONG", value: "fake-key-0001-long-test" };
    expect(maskText(`a ${long.value} b ${short.value} c`, [short, long])).toBe("a [secret TEST_LONG] b [secret TEST_SHORT] c");
    expect(maskText(`a ${long.value} b`, [long, short])).toBe("a [secret TEST_LONG] b");
    // The short value inside the long one, not at its start: the scan from the left takes the first match.
    const inner = { name: "TEST_INNER", value: "0001-long-test" };
    expect(maskText(`x${long.value}`, [inner, long])).toBe("x[secret TEST_LONG]");
  });

  it("writes the name that sorts first for two secrets with the same value (Review Focus 3)", () => {
    const a = { name: "ALCHEMY_API_KEY", value: "fake-same-value-test" };
    const b = { name: "DUNE_API_KEY", value: "fake-same-value-test" };
    expect(maskText(`v=${a.value}`, [b, a])).toBe("v=[secret ALCHEMY_API_KEY]");
    expect(maskText(`v=${a.value}`, [a, b])).toBe("v=[secret ALCHEMY_API_KEY]");
  });

  it("works on exact text: regex characters, quotes, a backslash, non-ASCII (Review Focus 1)", () => {
    const re = { name: "TEST_REGEX", value: "fake.*+?^${}()|[]/\\-test" };
    const quoted = { name: "TEST_QUOTED", value: `fake-"quoted"-'test'` };
    const intl = { name: "TEST_INTL", value: "fake-ключ-値-ü-test" };
    const pairs = [re, quoted, intl];
    expect(maskText(`a ${re.value} b ${quoted.value} c ${intl.value} d`, pairs)).toBe(
      "a [secret TEST_REGEX] b [secret TEST_QUOTED] c [secret TEST_INTL] d",
    );
    // Text that a RegExp made of the value would match stays as it is.
    for (const text of ["fakeXXXX/-test", "fake.....+?^$-test", "fake-'quoted'-\"test\"", "fake-ключ-値-u-test"]) {
      expect(maskText(text, pairs)).toBe(text);
    }
  });

  it("never takes a value of less than 8 bytes as a pattern", () => {
    const seven = { name: "TEST_SEVEN", value: "fake-07" };
    expect(maskText("this is fake-07 text", [seven])).toBe("this is fake-07 text");
    expect(maskText("this is fake-08x text", [{ name: "TEST_EIGHT", value: "fake-08x" }])).toBe("this is [secret TEST_EIGHT] text");
    expect(maskText("x", [{ name: "TEST_EMPTY", value: "" }])).toBe("x");
    // 4 characters, 8 bytes: the store takes it (8 bytes or more), so the mask takes it.
    expect(maskText("a éééé b", [{ name: "TEST_WIDE", value: "éééé" }])).toBe("a [secret TEST_WIDE] b");
  });

  it("never scans a written token again", () => {
    const a = { name: "TEST_A", value: "fake-value-a1" };
    const tokenOfA = { name: "TEST_B", value: "[secret TEST_A]" };
    const partOfToken = { name: "TEST_C", value: "secret TEST_A" };
    expect(maskText(`x ${a.value} y`, [a, tokenOfA, partOfToken])).toBe("x [secret TEST_A] y");
  });

  it("a value that goes over itself leaves no rest: one token for the region", () => {
    const a = { name: "TEST_AAAA", value: "aaaaaaaa" };
    expect(maskText("aaaaaaaaaa", [a])).toBe("[secret TEST_AAAA]");
    expect(maskText("x aaaaaaaaaaaaaaaa y", [a])).toBe("x [secret TEST_AAAA] y");
    // Two places with text between them are two regions.
    expect(maskText("aaaaaaaa-aaaaaaaa", [a])).toBe("[secret TEST_AAAA]-[secret TEST_AAAA]");
    expect(byteByByte("x aaaaaaaaaaaaaaaa y", [a])).toBe("x [secret TEST_AAAA] y");
  });

  it("two values that go over each other in the text leave no end of the second one", () => {
    const head = { name: "TEST_HEAD", value: "fake-aaaa-bbbb" };
    const tail = { name: "TEST_TAIL", value: "bbbb-cccc-fake" };
    const text = "x fake-aaaa-bbbb-cccc-fake y"; // the two values share "bbbb"
    const want = "x [secret TEST_HEAD][secret TEST_TAIL] y";
    expect(maskText(text, [head, tail])).toBe(want);
    expect(maskText(text, [tail, head])).toBe(want);
    const n = Buffer.byteLength(text);
    for (let i = 0; i <= n; i++) {
      for (let j = i; j <= n; j++) expect(streamed(text, [head, tail], [i, j]), `cuts ${i} ${j}`).toBe(want);
    }
    expect(byteByByte(text, [head, tail])).toBe(want);
    // A chain of three, and the first value again after it: a token one time in one region.
    const third = { name: "TEST_THIRD", value: "fake-aaaa-zzzz" };
    const chain = "cccc-fake-aaaa-bbbb-cccc-fake-aaaa-zzzz";
    expect(maskText(chain, [head, tail, third])).toBe("cccc-[secret TEST_HEAD][secret TEST_TAIL][secret TEST_THIRD]");
    expect(byteByByte(chain, [head, tail, third])).toBe("cccc-[secret TEST_HEAD][secret TEST_TAIL][secret TEST_THIRD]");
  });
});

describe("createStreamMask", () => {
  const text = `head ${RPC.value} mid ${GECKO.value} tail`;
  const want = "head [secret HELIUS_RPC_URL] mid [secret COINGECKO_API_KEY] tail";

  it("masks a value cut at each possible chunk border", () => {
    const n = Buffer.byteLength(text);
    for (let i = 0; i <= n; i++) expect(streamed(text, [RPC, GECKO], [i]), `cut ${i}`).toBe(want);
  });

  it("masks with each two cuts, and with one byte at a time", () => {
    const n = Buffer.byteLength(text);
    for (let i = 0; i <= n; i++) {
      for (let j = i; j <= n; j++) expect(streamed(text, [RPC, GECKO], [i, j]), `cuts ${i} ${j}`).toBe(want);
    }
    expect(byteByByte(text, [RPC, GECKO])).toBe(want);
  });

  it("masks a non-ASCII value cut inside a character, and keeps the other bytes as they are", () => {
    const intl = { name: "TEST_INTL", value: "fake-ключ-値-test" };
    const t = `→ ${intl.value} ←`;
    const n = Buffer.byteLength(t);
    for (let i = 0; i <= n; i++) expect(streamed(t, [intl], [i]), `cut ${i}`).toBe("→ [secret TEST_INTL] ←");
  });

  it("gives the value at the end of an output with no newline through end()", () => {
    // The longest value (21 bytes) does not fit after "last line", so the 19-byte value waits.
    const m = createStreamMask([RPC, GECKO]);
    const first = m.push(Buffer.from(`last line ${RPC.value}`));
    expect(first.toString()).toBe("last line");
    expect(m.end().toString()).toBe(" [secret HELIUS_RPC_URL]");
  });

  it("decides a match at once when the longest value fits after it", () => {
    const m = createStreamMask([RPC]);
    expect(m.push(Buffer.from(`last line ${RPC.value}`)).toString()).toBe("last line [secret HELIUS_RPC_URL]");
    expect(m.end().length).toBe(0);
  });

  it("gives a kept part that is not a value through end(), as it is", () => {
    const m = createStreamMask([RPC]);
    const out = Buffer.concat([m.push(Buffer.from("tail fake-rpc-val")), m.end()]);
    expect(out.toString()).toBe("tail fake-rpc-val");
  });

  it("keeps back at most (longest value in bytes - 1) bytes", () => {
    const m = createStreamMask([RPC, GECKO]);
    const longest = Buffer.byteLength(GECKO.value);
    const out = m.push(Buffer.from("x".repeat(100)));
    expect(out.length).toBe(100 - (longest - 1));
    expect(m.push(Buffer.from("y")).toString()).toBe("x");
    expect(m.end().toString()).toBe("x".repeat(longest - 2) + "y");
  });

  it("gives each chunk at once and nothing at the end with no pairs", () => {
    const m = createStreamMask([{ name: "TEST_SEVEN", value: "fake-07" }]);
    expect(m.push(Buffer.from("fake-07 all")).toString()).toBe("fake-07 all");
    expect(m.end().length).toBe(0);
  });

  it("does not change bytes that are not text", () => {
    const bin = Buffer.from([0, 255, 254, 0x80, 10, 13, 0xc3]);
    const m = createStreamMask([RPC]);
    expect(Buffer.concat([m.push(bin), m.end()])).toEqual(bin);
  });

  it("gives the same result as maskText (Review Focus 1 and 3, one byte at a time)", () => {
    const pairs = [
      { name: "TEST_REGEX", value: "fake.*+?^${}()|[]/\\-test" },
      { name: "TEST_QUOTED", value: `fake-"quoted"-'test'` },
      { name: "TEST_INTL", value: "fake-ключ-値-ü-test" },
      { name: "DUNE_API_KEY", value: "fake-same-value-test" },
      { name: "ALCHEMY_API_KEY", value: "fake-same-value-test" },
      { name: "TEST_SHORT", value: "fake-key-0001" },
      { name: "TEST_LONG", value: "fake-key-0001-long-test" },
    ];
    const t = pairs.map((p, i) => `${i}:${p.value}`).join(" ") + " fake-key-0001-long fakeXXXX/-test end";
    const masked = maskText(t, pairs);
    expect(masked).toContain("[secret ALCHEMY_API_KEY]");
    expect(masked).not.toContain("DUNE_API_KEY");
    expect(masked).toContain("[secret TEST_LONG]");
    expect(masked).toContain("[secret TEST_SHORT]-long ");
    expect(byteByByte(t, pairs)).toBe(masked);
    expect(streamed(t, pairs, [])).toBe(masked);
  });
});

// A plain reference of the rule, on bytes, with no call into the module's finder. Each byte
// position, from the left: the values that are at this position, the longest first, then the name
// that sorts first. A value at or after the end of the region starts a new region with its token.
// A value that starts in the region and goes past its end makes the region longer, with its token
// when the region has none of this name. A byte that no region covers is written as it is. A value
// of less than 8 bytes is not a pattern.
function referenceMask(text: string, pairs: SecretPair[]): string {
  const buf = Buffer.from(text, "utf8");
  const pats = pairs
    .map((p) => ({ name: p.name, bytes: Buffer.from(p.value, "utf8") }))
    .filter((p) => p.bytes.length >= 8)
    .sort((a, b) => b.bytes.length - a.bytes.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: Buffer[] = [];
  let end = 0; // the first byte after the region
  let open = new Set<string>(); // the names that have a token in the region
  for (let i = 0; i < buf.length; i++) {
    for (const p of pats) {
      if (!buf.subarray(i, i + p.bytes.length).equals(p.bytes)) continue;
      const to = i + p.bytes.length;
      if (i >= end) open = new Set();
      else if (to <= end) continue;
      if (!open.has(p.name)) out.push(Buffer.from(`[secret ${p.name}]`, "utf8"));
      open.add(p.name);
      end = to;
    }
    if (i >= end) out.push(buf.subarray(i, i + 1));
  }
  return Buffer.concat(out).toString("utf8");
}

// The bytes of the text that no place of a value covers: what a mask must keep, and all it may keep.
function notCovered(text: string, pairs: SecretPair[]): string {
  const buf = Buffer.from(text, "utf8");
  const covered = new Uint8Array(buf.length);
  for (const p of pairs) {
    const v = Buffer.from(p.value, "utf8");
    if (v.length < 8) continue;
    for (let at = buf.indexOf(v); at !== -1; at = buf.indexOf(v, at + 1)) covered.fill(1, at, at + v.length);
  }
  return Buffer.from(buf.filter((_, i) => covered[i] === 0)).toString("utf8");
}

describe("createStreamMask against maskText", () => {
  it("gives a copy of the chunk when no value is a pattern", () => {
    const m = createStreamMask([{ name: "TEST_SHORT", value: "fake" }]);
    const chunk = Buffer.from("plain test text");
    const out = m.push(chunk);
    chunk.fill(0x58);
    expect(out.toString()).toBe("plain test text");
  });

  it("gives the result of maskText for random texts, values and cuts (fixed seed, 500 rounds)", () => {
    const rand = seeded(0x5ec7e7);
    const int = (n: number) => Math.floor(rand() * n);
    const pick = <T,>(xs: readonly T[]): T => xs[int(xs.length)];
    const chars = ["a", "b", "-", " ", "\n", "é", "値", "😀"]; // 1 to 4 bytes of UTF-8
    const word = (min: number, max: number) => Array.from({ length: min + int(max - min + 1) }, () => pick(chars)).join("");
    const part = (v: string) => { // a head or a tail of a value, cut between characters
      const cps = [...v];
      const k = 1 + int(cps.length - 1);
      return (rand() < 0.5 ? cps.slice(0, k) : cps.slice(-k)).join("");
    };
    let masked = 0;
    for (let round = 0; round < 500; round++) {
      const values: string[] = [];
      for (const n = 1 + int(4); values.length < n; ) {
        // Often the tail of a value is the head of the next one, so that the values overlap.
        values.push(values.length > 0 && rand() < 0.5 ? part(pick(values)) + word(1, 5) : word(3, 9));
      }
      const pairs: SecretPair[] = values.map((value, i) => ({ name: `TEST_${"ZYXW"[int(4)]}${i}`, value }));
      if (rand() < 0.3) pairs.push({ name: `TEST_${"ZA"[int(2)]}_SAME`, value: pick(values) }); // one value, two names
      const pieces = Array.from({ length: 1 + int(12) }, () => {
        const r = rand();
        return r < 0.4 ? pick(values) : r < 0.6 ? part(pick(values)) : word(0, 4);
      });
      const text = pieces.join("");
      const n = Buffer.byteLength(text);
      const cuts = Array.from({ length: int(5) }, () => int(n + 1)).sort((a, b) => a - b); // also inside a character
      const want = referenceMask(text, pairs);
      if (want !== text) masked++;
      expect(maskText(text, pairs), `text, round ${round}`).toBe(want);
      expect(streamed(text, pairs, cuts), `round ${round}`).toBe(want);
      // With the tokens taken out, the result is the text that no value covers: no part of a
      // value stays, and no other text goes. (No test text can hold a token: it has no "[".)
      expect(want.replace(/\[secret TEST_[A-Z0-9_]+\]/g, ""), `rest, round ${round}`).toBe(notCovered(text, pairs));
    }
    expect(masked).toBeGreaterThan(200);
  });

  it("masks 1 MiB with 100 values in 64 KiB chunks in under 2 s", () => {
    const pairs = Array.from({ length: 100 }, (_, i) => ({ name: `TEST_SPEED_${String(i).padStart(3, "0")}`, value: `fake-speed-value-${i}-test` }));
    const lines: string[] = [];
    for (let n = 0, size = 0; size < 1 << 20; n++) {
      // One value on each line; the other 99 values are not in the text, so a search for one of
      // them runs to the end of the buffer.
      const line = `line ${n} key=${pairs[0].value} end\n`;
      lines.push(line);
      size += line.length;
    }
    const text = lines.join("");
    const buf = Buffer.from(text);
    const started = performance.now();
    const m = createStreamMask(pairs);
    const out: Buffer[] = [];
    for (let i = 0; i < buf.length; i += 65536) out.push(m.push(buf.subarray(i, i + 65536)));
    out.push(m.end());
    const ms = performance.now() - started;
    expect(Buffer.concat(out).toString("utf8")).toBe(maskText(text, pairs));
    expect(ms).toBeLessThan(2000);
  }, 60_000);
});

describe("readPairsSync", () => {
  const dirWith = (text: string | null): string => {
    const dir = mkdtempSync(join(process.env.CHIEF_DATA_DIR ?? tmpdir(), "secret-pairs-"));
    if (text !== null) writeFileSync(join(dir, SECRETS_FILE), text, { mode: 0o600 });
    return dir;
  };

  it("reads each name and value of the file", () => {
    const rec = (value: unknown) => ({ value, note: "", createdAt: 1, changedAt: 1, changedBy: "device:test", usedAt: null, usedBy: null });
    const dir = dirWith(JSON.stringify({ v: 1, secrets: { [RPC.name]: rec(RPC.value), [GECKO.name]: rec(GECKO.value), TEST_BAD: rec(5) } }));
    expect(readPairsSync(dir)).toEqual([RPC, GECKO]);
  });

  it("readPairs: no file and no folder are a good read with no pair", () => {
    expect(readPairs(dirWith(null))).toEqual({ ok: true, pairs: [] });
    expect(readPairs(join(dirWith(null), "not-there"))).toEqual({ ok: true, pairs: [] });
    expect(readPairs(dirWith(`{"v":1,"secrets":{}}`))).toEqual({ ok: true, pairs: [] });
  });

  it("readPairs: a file that is there and is not the store's is not a good read, and the reason holds no text of the file", () => {
    for (const text of ["{ not json fake-rpc-value-0001", "", `{"v":2,"secrets":{}}`, `{"v":1,"secrets":[]}`, "null", "[]"]) {
      const r = readPairs(dirWith(text));
      expect(r, text).toEqual({ ok: false, why: expect.stringMatching(/^(not JSON|not the shape of the store)$/), pairs: [] });
    }
    // A record with no text value: the other records are still given.
    const rec = (value: unknown) => ({ value, note: "", createdAt: 1, changedAt: 1, changedBy: "device:test", usedAt: null, usedBy: null });
    const part = readPairs(dirWith(JSON.stringify({ v: 1, secrets: { [RPC.name]: rec(RPC.value), TEST_BAD: rec(5) } })));
    expect(part).toEqual({ ok: false, why: "a record with no value", pairs: [RPC] });
    // A read error that is not "no file": the file's name is a folder.
    const dir = dirWith(null);
    mkdirSync(join(dir, SECRETS_FILE));
    expect(readPairs(dir)).toEqual({ ok: false, why: "EISDIR", pairs: [] });
    expect(readPairsSync(dir)).toEqual([]);
  });

  it("gives [] with no file, no folder, or a file that does not parse", () => {
    expect(readPairsSync(dirWith(null))).toEqual([]);
    expect(readPairsSync(join(dirWith(null), "not-there"))).toEqual([]);
    for (const text of ["{ not json fake-rpc-value-0001", "", `{"v":2,"secrets":{}}`, `{"v":1,"secrets":[]}`, "null", "[]"]) {
      expect(readPairsSync(dirWith(text)), text).toEqual([]);
    }
  });
});

describe("the brief text (secret-brief.mjs)", () => {
  it("is the block of the spec, word for word, with the CLI in place of <cli>", () => {
    expect(secretsBrief("choibot")).toBe([
      "Secrets: the user keeps secrets (API keys, RPC addresses) in Settings › Secrets.",
      "`choibot secret list` shows the names and notes. `choibot secret run NAME [NAME…] -- <command>`",
      "runs the command with each NAME as an env variable. Use `$NAME` inside the command's script,",
      "or in `sh -c '…'` with single quotes: your own shell does not have the value. Never print a",
      "value, never write it to a file, a commit, a ticket or a message. If a secret is missing, ask",
      'for it in a question ticket with `"secret":{"name":"NAME"}`. Never ask for a value in the chat.',
    ].join("\n"));
    expect(secretsBrief("node bin/choibot.ts")).toContain("`node bin/choibot.ts secret list`");
    expect(secretsBrief("x")).not.toContain("<cli>");
  });

  it("has the widget line", () => {
    expect(widgetKeyLine("choibot")).toBe("for a key, start the work with `choibot secret run NAME -- …`");
  });

  it("holds no word of the refused list", () => {
    const text = `${secretsBrief("choibot")} ${widgetKeyLine("choibot")}`.toLowerCase();
    for (const w of ["sandbox", "container", "isolated", "encrypted", "vault", "safe"]) expect(text).not.toContain(w);
  });
});
