// server/chief/backlog/ideas.test.ts — the store of the user's ideas: one JSON file in a temp dir.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TITLE_MAX } from "../work/ops.js";
import { IDEA_ERR, IDEA_ID_RE, IDEA_MAX, IDEAS_FILE, IDEAS_MAX, IdeaStore, type Idea } from "./ideas.js";

let dir: string;
let file: string;
let clock: number;
let onChange: ReturnType<typeof vi.fn>;
let store: IdeaStore;
const onDisk = (): { ideas: Idea[] } => JSON.parse(readFileSync(file, "utf8")) as { ideas: Idea[] };
const isIdea = (r: Idea | { error: string }): Idea => {
  if ("error" in r) throw new Error(r.error);
  return r;
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ideas-"));
  file = join(dir, IDEAS_FILE);
  clock = 1_000;
  onChange = vi.fn();
  store = new IdeaStore({ file, onChange, now: () => clock });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("IdeaStore", () => {
  it("the file name is backlog-ideas.json", () => {
    expect(IDEAS_FILE).toBe("backlog-ideas.json");
  });

  it("a missing file reads as no ideas, and a read writes nothing", async () => {
    expect(await store.list()).toEqual([]);
    expect(() => statSync(file)).toThrow();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("add: the text trimmed, an id i + 8 of [0-9a-z], at = updatedAt = now; the file holds it (0600)", async () => {
    const idea = isIdea(await store.add("  Try the new layout  "));
    expect(idea).toEqual({ id: expect.stringMatching(/^i[0-9a-z]{8}$/), text: "Try the new layout", at: 1_000, updatedAt: 1_000 });
    expect(IDEA_ID_RE.test(idea.id)).toBe(true);
    expect(onDisk()).toEqual({ ideas: [idea] });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("an idea is one line: a newline and a run of spaces become one space", async () => {
    expect(isIdea(await store.add("one\n\ntwo   three")).text).toBe("one two three");
  });

  it("list: newest first", async () => {
    const a = isIdea(await store.add("first"));
    clock = 2_000;
    const b = isIdea(await store.add("second"));
    clock = 3_000;
    const c = isIdea(await store.add("third"));
    expect((await store.list()).map((i) => i.id)).toEqual([c.id, b.id, a.id]);
  });

  it("the text: 1 to IDEA_MAX characters after the trim (one work title: 120), else an error and no write", async () => {
    expect(IDEA_MAX).toBe(TITLE_MAX);
    expect(IDEA_MAX).toBe(120);
    expect(IDEA_ERR.text).toBe("an idea is 1 to 120 characters");
    for (const bad of ["", "   ", "\n\t", "x".repeat(121)]) expect(await store.add(bad), JSON.stringify(bad.slice(0, 10))).toEqual({ error: IDEA_ERR.text });
    expect(onChange).not.toHaveBeenCalled();
    expect(() => statSync(file)).toThrow();
    expect(isIdea(await store.add("x".repeat(120))).text).toHaveLength(120);
    expect(isIdea(await store.add(` ${"y".repeat(120)} `)).text).toHaveLength(120);
  });

  it(`at most ${IDEAS_MAX} ideas: the next add is refused, and a delete makes room`, async () => {
    expect(IDEAS_MAX).toBe(200);
    const ideas: Idea[] = Array.from({ length: 199 }, (_, n) => ({ id: `i${String(n).padStart(8, "0")}`, text: `idea ${n}`, at: n, updatedAt: n }));
    writeFileSync(file, JSON.stringify({ ideas }));
    const last = isIdea(await store.add("the 200th"));
    expect(await store.list()).toHaveLength(200);
    expect(await store.add("the 201st")).toEqual({ error: IDEA_ERR.full });
    expect(await store.list()).toHaveLength(200);
    expect(await store.remove(last.id)).toBe(true);
    isIdea(await store.add("room again"));
  });

  it("set: a new text and updatedAt; at stays", async () => {
    const idea = isIdea(await store.add("old"));
    clock = 5_000;
    const next = isIdea(await store.set(idea.id, "  new text "));
    expect(next).toEqual({ id: idea.id, text: "new text", at: 1_000, updatedAt: 5_000 });
    expect(onDisk().ideas).toEqual([next]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("set: an unknown id or a bad text is an error, and nothing is written", async () => {
    const idea = isIdea(await store.add("keep"));
    onChange.mockClear();
    expect(await store.set("i00000000", "x")).toEqual({ error: IDEA_ERR.none });
    expect(await store.set(idea.id, " ")).toEqual({ error: IDEA_ERR.text });
    expect(await store.set(idea.id, "z".repeat(121))).toEqual({ error: IDEA_ERR.text });
    expect(onDisk().ideas).toEqual([idea]);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("remove: true once, then false; only that idea goes", async () => {
    const a = isIdea(await store.add("a"));
    const b = isIdea(await store.add("b"));
    onChange.mockClear();
    expect(await store.remove(a.id)).toBe(true);
    expect(await store.remove(a.id)).toBe(false);
    expect(await store.list()).toEqual([b]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("a torn file reads as no ideas; the next add keeps its bytes as .bad, then writes a good file", async () => {
    const torn = '{"ideas": [{"id": "i0000';
    const logs: string[] = [];
    store = new IdeaStore({ file, onChange, now: () => clock, log: (s) => { logs.push(s); } });
    writeFileSync(file, torn);
    expect(await store.list()).toEqual([]);
    // A read writes nothing: the torn file is still there, no copy yet.
    expect(readFileSync(file, "utf8")).toBe(torn);
    expect(existsSync(`${file}.bad`)).toBe(false);
    const idea = isIdea(await store.add("after the tear"));
    expect(onDisk()).toEqual({ ideas: [idea] });
    expect(readFileSync(`${file}.bad`, "utf8")).toBe(torn);
    expect(logs).toEqual([`[backlog] the old ideas file did not read: it is kept as ${IDEAS_FILE}.bad`]);
    // The next write reads a good file: the copy stays as it is.
    const next = isIdea(await store.add("one more"));
    expect(onDisk().ideas).toEqual([idea, next]);
    expect(readFileSync(`${file}.bad`, "utf8")).toBe(torn);
    expect(logs).toHaveLength(1);
  });

  it("a file of a wrong shape is kept as .bad too before a write; a refused change keeps the file", async () => {
    writeFileSync(file, '{"ideas": "x"}');
    expect(await store.add(" ")).toEqual({ error: IDEA_ERR.text });
    expect(await store.remove("i00000000")).toBe(false);
    expect(readFileSync(file, "utf8")).toBe('{"ideas": "x"}');
    expect(existsSync(`${file}.bad`)).toBe(false);
    store = new IdeaStore({ file, onChange, now: () => clock, log: () => {} });
    isIdea(await store.add("new"));
    expect(readFileSync(`${file}.bad`, "utf8")).toBe('{"ideas": "x"}');
  });

  it("removeIf: the idea goes only when its text and updatedAt are the ones that were read", async () => {
    const idea = isIdea(await store.add("as read"));
    clock = 2_000;
    const changed = isIdea(await store.set(idea.id, "changed"));
    onChange.mockClear();
    expect(await store.removeIf(idea)).toBe(false);
    expect(await store.removeIf({ ...changed, text: "as read" })).toBe(false);
    expect(await store.list()).toEqual([changed]);
    expect(onChange).not.toHaveBeenCalled();
    expect(await store.removeIf(changed)).toBe(true);
    expect(await store.list()).toEqual([]);
    expect(await store.removeIf(changed)).toBe(false);
  });

  it("a file of a wrong shape reads as no ideas; a bad entry is left out", async () => {
    for (const text of ["null", "[]", '{"ideas": "x"}', "42"]) {
      writeFileSync(file, text);
      expect(await store.list(), text).toEqual([]);
    }
    const good: Idea = { id: "iabcdefgh", text: "good", at: 1, updatedAt: 1 };
    writeFileSync(file, JSON.stringify({ ideas: [good, null, { id: "bad", text: "x", at: 1, updatedAt: 1 }, { id: "i12345678", text: 5, at: 1, updatedAt: 1 }] }));
    expect(await store.list()).toEqual([good]);
  });

  it("adds at the same time all land (one chain for the file)", async () => {
    const out = await Promise.all(Array.from({ length: 12 }, (_, n) => store.add(`idea ${n}`)));
    expect(out.every((r) => !("error" in r))).toBe(true);
    expect(await store.list()).toHaveLength(12);
    expect(new Set((await store.list()).map((i) => i.id)).size).toBe(12);
  });
});
