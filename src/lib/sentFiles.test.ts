// src/lib/sentFiles.test.ts — the upload paths at the end of a sent message, and only those.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import * as server from "../../server/agents/upload";
import { NEW_NAMES, OLD_NAMES } from "../../server/names.mjs";
import { PICTURE_EXTS, REPO_FOLDERS, splitSent } from "./sentFiles";
import { FILE_EXTS, insertPaths } from "./upload";

const ID = "agent-1";
const PIC = ".choibot/uploads/screenshot-1764750000000-0.png";
const PDF = ".choibot/uploads/file-1764750000000-1.pdf";
const FULL = `/srv/homes/uploads/${ID}/screenshot-1764750000000-2.webp`;
const split = (text: string, id = ID) => splitSent(text, id);
const stays = (text: string, id = ID) => expect(split(text, id)).toEqual({ text, files: [] });

describe("the names are the server's", () => {
  const dir = mkdtempSync(join(tmpdir(), "sent-files-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("the folders and the extensions", () => {
    expect(new Set(REPO_FOLDERS)).toEqual(new Set([NEW_NAMES.repoFolder, OLD_NAMES.repoFolder]));
    expect(PICTURE_EXTS).toEqual(Object.values(server.EXT_BY_TYPE));
  });
  it("the form of a name: the page takes a name if, and only if, the server does", () => {
    const exts = [...Object.values(server.EXT_BY_TYPE), ...server.FILE_EXTS, "svg", "html", "jpeg", "PNG", ""];
    const names = ["screenshot", "file", "shot"].flatMap((stem) => exts.flatMap((ext) => ["1-1", "1", "a-1", "1-1-1"].map((n) => `${stem}-${n}.${ext}`)));
    for (const n of names) expect([n, split(`.choibot/uploads/${n}`).files[0]?.picture]).toEqual([n, server.uploadName(n)?.picture]);
  });
  it("each path that an upload gives, sent with the box's own spacing", async () => {
    for (const ext of [...Object.values(server.EXT_BY_TYPE), ...server.FILE_EXTS]) {
      const path = await server.saveAgentUpload({ id: ID, worktree: dir, repo: dir }, Buffer.from("x"), ext);
      const picture = !server.FILE_EXTS.has(ext);
      const want = { path, name: path.split("/").pop(), picture, label: picture ? "Sent picture" : `${ext.toUpperCase()} ${server.VIDEO_EXTS.has(ext) ? "video" : "file"}` };
      expect(split(insertPaths("look", 4, 4, [path]).text)).toEqual({ text: "look", files: [want] });
    }
  });
});

describe("splitSent", () => {
  it("a relative path of both folder names, and the full path of this agent's folder", () => {
    expect(split(`Look at this ${PIC}`)).toEqual({
      text: "Look at this",
      files: [{ path: PIC, name: "screenshot-1764750000000-0.png", picture: true, label: "Sent picture" }],
    });
    expect(split(`Read ${PDF}`)).toEqual({
      text: "Read", files: [{ path: PDF, name: "file-1764750000000-1.pdf", picture: false, label: "PDF file" }],
    });
    expect(split(`See ${FULL}`).files).toEqual([{ path: FULL, name: "screenshot-1764750000000-2.webp", picture: true, label: "Sent picture" }]);
  });
  it("two or more paths keep their order; any white space is between them and after them", () => {
    const got = split(`Line one\nLine two\n\n${PIC}  ${PDF}\n${FULL} \n`);
    expect(got.text).toBe("Line one\nLine two");
    expect(got.files.map((f) => f.path)).toEqual([PIC, PDF, FULL]);
  });
  it("only paths: no text is left", () => {
    expect(split(PIC)).toMatchObject({ text: "", files: [{ path: PIC }] });
    expect(split(`\n ${PIC} ${PDF}`)).toMatchObject({ text: "", files: [{ path: PIC }, { path: PDF }] });
  });
  it("a path in the middle stays text, also with one at the end", () => {
    stays(`Compare ${PIC} with the page`);
    expect(split(`Compare ${PIC} with ${PDF}`)).toMatchObject({ text: `Compare ${PIC} with`, files: [{ path: PDF }] });
  });
  it("something that touches the path: it stays text", () => {
    for (const t of [`See ${PIC}.`, `See ${PIC},`, `See (${PIC})`, `See"${PIC}"`, `x${PIC}`, `See ./${PIC}`, `See ${PIC}\n[image]`]) stays(t);
  });
  it("a name that the server does not write: it stays text", () => {
    for (const n of [
      "screenshot-1.png", "screenshot-1-1.svg", "screenshot-1-1.jpeg", "screenshot-1-1.PNG", "screenshot-1-1.pdf", "screenshot-a-1.png",
      "file-1-1.png", "file-1-1.exe", "file-1-1.pdf.exe", "shot-1-1.png", "screenshot-1-1.png?x=1", "notes.txt", "",
    ]) stays(`See .choibot/uploads/${n}`.trimEnd());
  });
  it("another folder: it stays text", () => {
    const n = "screenshot-1-1.png";
    for (const d of [".other/uploads", ".choibot/previews", ".choibot/uploads/x", "uploads", `uploads/${ID}`, "/srv/homes/uploads", "/srv/homes/uploads/agent-2",
      `/srv/homes/previews/${ID}`, `https://x.example/uploads/${ID}`, "/srv/repo/.choibot/uploads", "../.choibot/uploads"]) stays(`See ${d}/${n}`);
  });
  it("a text with no path is the same text, with its white space", () => {
    for (const t of ["", " ", "Hello ", "/compact", "\n\nx\n"]) stays(t);
  });
  it("a long text costs one walk", () => {
    const at = performance.now();
    stays("a ".repeat(16_000));
    stays(" ".repeat(32_000));
    stays("/".repeat(32_000));
    stays(`.choibot/uploads/screenshot-${"1".repeat(32_000)}`);
    stays(`${"1-".repeat(16_000)}.png`);
    expect(split(`${PIC} `.repeat(700)).files).toHaveLength(700);
    expect(performance.now() - at).toBeLessThan(500);
  });
});
