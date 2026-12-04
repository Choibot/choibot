// server/chief/queue/files.test.ts — the name a ticket's file is saved under, the count of all
// tickets' files, and the one copy at a time.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyAgentFile } from "./media.js";
import { FILE_MAX_BYTES, FILES_MAX, FileLockTimeout, fileName, filesInUse, TICKET_FILES_MAX_BYTES, withFileLock } from "./files.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "chief-queue-files-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("fileName", () => {
  it("keeps the base name with only A-Z a-z 0-9 . _ -", () => {
    expect(fileName("out/post.mp4")).toBe("post.mp4");
    expect(fileName("/abs/My Video (final).mp4")).toBe("My_Video__final_.mp4");
    expect(fileName('a"b\r\nx;y.pdf')).toBe("a_b__x_y.pdf");
    expect(fileName("été.zip")).toBe("_t_.zip");
  });
  it("is never hidden, never empty and at most 100 characters, with its end kept", () => {
    expect(fileName(".env")).toBe("env");
    expect(fileName("...")).toBe("file");
    expect(fileName("")).toBe("file");
    const long = fileName(`${"a".repeat(300)}.mp4`);
    expect(long).toHaveLength(100);
    expect(long.endsWith(".mp4")).toBe(true);
  });
  it("the limits: four files of 50 MB; 1 GB for the files of all tickets", () => {
    expect([FILES_MAX, FILE_MAX_BYTES, TICKET_FILES_MAX_BYTES]).toEqual([4, 50 * 1024 * 1024, 1024 * 1024 * 1024]);
  });
});

describe("filesInUse", () => {
  it("sums the regular files of media/<id>/files/ only; no media folder is 0", async () => {
    const media = join(root, "media");
    expect(await filesInUse(media)).toBe(0);
    const put = (rel: string, bytes: number) => {
      mkdirSync(join(media, rel, ".."), { recursive: true });
      writeFileSync(join(media, rel), Buffer.alloc(bytes));
    };
    put("qaaaaaaaa/files/0", 10);
    put("qaaaaaaaa/files/1", 20);
    put("qaaaaaaaa/1.png", 100);
    put("qaaaaaaaa/page.html", 100);
    put("qaaaaaaaa/doc.md", 100);
    put("qbbbbbbbb/files/0", 5);
    put("qcccccccc/1.png", 100);
    put("stray", 100);
    writeFileSync(join(root, "big"), Buffer.alloc(1000));
    symlinkSync(join(root, "big"), join(media, "qbbbbbbbb", "files", "1")); // a link is not a regular file
    mkdirSync(join(media, "qbbbbbbbb", "files", "2"));
    expect(await filesInUse(media)).toBe(35);
  });
});

describe("withFileLock", () => {
  it("runs one fn at a time, in order", async () => {
    const seen: string[] = [];
    const step = (k: string) => withFileLock(async () => {
      seen.push(`${k} start`);
      await new Promise((r) => setTimeout(r, 5));
      seen.push(`${k} end`);
      return k;
    });
    expect(await Promise.all([step("a"), step("b"), step("c")])).toEqual(["a", "b", "c"]);
    expect(seen).toEqual(["a start", "a end", "b start", "b end", "c start", "c end"]);
  });

  it("a fn that throws ends its turn: the next fn runs at once", async () => {
    await expect(withFileLock(async () => { throw new Error("disk"); })).rejects.toThrow("disk");
    expect(await withFileLock(async () => "next", 50)).toBe("next");
  });

  it("a copy refused as changed while reading ends its turn", async () => {
    const cwd = join(root, "wt");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "grow.bin"), Buffer.alloc(100 * 1024));
    const r = await withFileLock(() => copyAgentFile({
      roots: [root], cwd, path: "grow.bin", maxBytes: 1024 * 1024, maxText: "1 MB", dest: join(root, "copy"), room: async () => null,
      onChunk: async () => { appendFileSync(join(cwd, "grow.bin"), "more"); },
    }));
    expect(r).toEqual({ ok: false, error: '"grow.bin": changed while reading' });
    expect(existsSync(join(root, "copy"))).toBe(false);
    expect(await withFileLock(async () => "next", 50)).toBe("next");
  });

  it("a caller that waits past waitMs gets FileLockTimeout and its fn never runs; the caller behind it still runs", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const seen: string[] = [];
    const holder = withFileLock(async () => { seen.push("holder"); await held; return "h"; });
    const late = vi.fn(async () => "late");
    const timedOut = withFileLock(late, 50);
    const behind = withFileLock(async () => { seen.push("behind"); return "b"; }, 5_000);
    const e = await timedOut.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(FileLockTimeout);
    expect(seen).toEqual(["holder"]); // the holder still holds: the caller behind waits for it
    release();
    expect(await holder).toBe("h");
    expect(await behind).toBe("b");
    expect(seen).toEqual(["holder", "behind"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(late).not.toHaveBeenCalled();
  });
});
