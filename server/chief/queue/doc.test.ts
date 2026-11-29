// server/chief/queue/doc.test.ts — the reader of a doc item's document, on real temp folders: each
// file it must refuse gives { ok: false } with one line that says why.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DOC_MAX_BYTES, readDoc } from "./doc.js";

let root: string;
let cwd: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "chief-queue-doc-"));
  cwd = join(root, "agent");
  mkdirSync(cwd);
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const read = (path: string) => readDoc({ roots: [root], cwd, path });
const refused = async (path: string): Promise<string> => {
  const r = await read(path);
  if (r.ok) throw new Error(`${path} was read`);
  expect(r.error).not.toMatch(/\n/);
  return r.error;
};

describe("readDoc", () => {
  it("reads a UTF-8 Markdown file of the agent's folder: its base name and its text", async () => {
    mkdirSync(join(cwd, "notes"));
    writeFileSync(join(cwd, "notes", "plan.md"), "# Plan\n\nÜber · 東京 · ok\n");
    expect(await read("notes/plan.md")).toEqual({ ok: true, doc: { name: "plan.md", text: "# Plan\n\nÜber · 東京 · ok\n" } });
    expect(await read(join(cwd, "notes", "plan.md"))).toEqual({ ok: true, doc: { name: "plan.md", text: "# Plan\n\nÜber · 東京 · ok\n" } });
  });
  it("a file of exactly 300 KB is read", async () => {
    writeFileSync(join(cwd, "full.md"), "a".repeat(DOC_MAX_BYTES));
    const r = await read("full.md");
    expect(r.ok && r.doc.text.length).toBe(DOC_MAX_BYTES);
  });

  it("a link to a file inside the folder", async () => {
    writeFileSync(join(cwd, "real.md"), "# Real");
    symlinkSync(join(cwd, "real.md"), join(cwd, "x.md"));
    expect(await refused("x.md")).toBe('"x.md": is a symlink');
  });
  it("a link to a file outside the folder", async () => {
    writeFileSync(join(root, "secret.md"), "# Secret");
    symlinkSync(join(root, "secret.md"), join(cwd, "x.md"));
    expect(await refused("x.md")).toBe('"x.md": outside the agent folder');
  });
  it("../x.md", async () => {
    writeFileSync(join(root, "x.md"), "# Outside");
    expect(await refused("../x.md")).toBe('"../x.md": outside the agent folder');
  });
  it("a folder named x.md", async () => {
    mkdirSync(join(cwd, "x.md"));
    expect(await refused("x.md")).toBe('"x.md": not a regular file');
  });
  it("a FIFO", async () => {
    execFileSync("mkfifo", [join(cwd, "x.md")]);
    expect(await refused("x.md")).toBe('"x.md": not a regular file');
  });
  it("an empty file, and one of white space only", async () => {
    writeFileSync(join(cwd, "x.md"), "");
    expect(await refused("x.md")).toBe('"x.md": is empty');
    writeFileSync(join(cwd, "y.md"), " \n\t\n");
    expect(await refused("y.md")).toBe('"y.md": is empty');
  });
  it("300 KB + 1 byte", async () => {
    writeFileSync(join(cwd, "x.md"), "a".repeat(DOC_MAX_BYTES + 1));
    expect(await refused("x.md")).toBe('"x.md": larger than 300 KB (the limit of a document)');
  });
  it("the bytes ff fe", async () => {
    writeFileSync(join(cwd, "x.md"), Buffer.from([0xff, 0xfe, 0x23, 0x00]));
    expect(await refused("x.md")).toBe('"x.md": is not UTF-8 text');
  });
  it("x.txt, and any other name that does not end in .md", async () => {
    for (const name of ["x.txt", "x.MD", "x.md.txt", "x.markdown", "xmd"]) {
      writeFileSync(join(cwd, name), "# Text");
      expect(await refused(name)).toBe(`${JSON.stringify(name)}: is not a .md file`);
    }
  });
  it("a name with other characters than A-Z a-z 0-9 space _ . -, or longer than 128 before .md, is refused before the read", async () => {
    const why = "the file name may use only A-Z, a-z, 0-9, space, _ . - and at most 128 of them before .md";
    for (const name of ["a\nb.md", "a\rb.md", "x‮gpj.md", "‏a.md", "é.md", 'a"b.md', "a;b.md", "a\tb.md", ".md", `${"a".repeat(129)}.md`]) {
      writeFileSync(join(cwd, name), "# Text");
      expect(await refused(name)).toBe(`${JSON.stringify(name)}: ${why}`);
    }
    // No read at all: the helper of strong protection is never asked.
    const asked: string[] = [];
    const asAgent = async (abs: string): Promise<Buffer> => { asked.push(abs); return Buffer.from("# X"); };
    expect((await readDoc({ roots: [root], cwd, path: "a\nb.md", asAgent })).ok).toBe(false);
    expect(asked).toEqual([]);
  });
  it("a name of the allowed characters is read", async () => {
    for (const name of ["My notes 2.md", "a-b_c.d.md", "..md", `${"a".repeat(128)}.md`]) {
      writeFileSync(join(cwd, name), "# Text");
      expect(await read(name)).toEqual({ ok: true, doc: { name, text: "# Text" } });
    }
  });
  it("a missing file, and a folder outside the agent roots", async () => {
    expect(await refused("none.md")).toBe('"none.md": not found');
    const elsewhere = mkdtempSync(join(tmpdir(), "chief-queue-doc-out-"));
    try {
      writeFileSync(join(elsewhere, "x.md"), "# X");
      expect(await readDoc({ roots: [root], cwd: elsewhere, path: "x.md" })).toEqual({ ok: false, error: "agent folder outside the agent roots" });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("strong protection: the read goes through the helper, inside the folder by the path's text", async () => {
    const asked: string[] = [];
    const asAgent = async (abs: string, max: number): Promise<Buffer> => {
      asked.push(`${abs} ${max}`);
      if (abs.endsWith("big.md")) throw new Error("larger than the limit");
      return abs.endsWith("bad.md") ? Buffer.from([0xff, 0xfe]) : Buffer.from("# Helper");
    };
    const r = (path: string) => readDoc({ roots: [root], cwd, path, asAgent });
    expect(await r("a.md")).toEqual({ ok: true, doc: { name: "a.md", text: "# Helper" } });
    expect(await r("../a.md")).toEqual({ ok: false, error: '"../a.md": outside the agent folder' });
    expect(await r("a.txt")).toEqual({ ok: false, error: '"a.txt": is not a .md file' });
    expect(await r("big.md")).toEqual({ ok: false, error: '"big.md": larger than 300 KB (the limit of a document)' });
    expect(await r("bad.md")).toEqual({ ok: false, error: '"bad.md": is not UTF-8 text' });
    expect(asked).toEqual([`${join(cwd, "a.md")} ${DOC_MAX_BYTES}`, `${join(cwd, "big.md")} ${DOC_MAX_BYTES}`, `${join(cwd, "bad.md")} ${DOC_MAX_BYTES}`]);
  });
});
