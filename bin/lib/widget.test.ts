import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWidget } from "./widget.js";
import { envKey } from "../../server/names.mjs";
import { partsReference } from "../../server/widgets/reference.js";
import { checkParts } from "../../server/widgets/parts.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "widget-cli-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function run(sub: string | undefined, rest: string[] = [], env: Record<string, string | undefined> = {}, more: Partial<Parameters<typeof runWidget>[2]> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runWidget(sub, rest, { env, appDir: root, out: (s) => out.push(s), err: (s) => err.push(s), ...more });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const GOOD = JSON.stringify({ parts: [{ type: "text", value: "hi", style: "body" }] });
const BAD = JSON.stringify({ parts: [{ type: "stats", items: [] }] });

describe("widget parts / html", () => {
  it("parts prints the parts rules", async () => {
    const r = await run("parts");
    expect(r.code).toBe(0);
    for (const w of ["columns", "span", "spark", "A grid of `columns`; on a phone or in a small box, one column.", "form: area (the default), line (no fill), or bars", "bar: true draws each number", "The look of a page: ", "Last step: widget look <id>."]) expect(r.out).toContain(w);
    for (const w of ["buttons {items:[{label, action, args?}]}", "form    {action, submit, fields:", "acts?:", "Actions: \"action\" names a file in actions/.", "No secret fields."]) {
      expect(r.out).toContain(w);
    }
    expect(r.out).not.toContain("PR 2");
  });
  it("the example in the parts text passes the check", () => {
    const t = partsReference();
    const a = t.indexOf("Example");
    const body = t.slice(t.indexOf("\n", a) + 1, t.indexOf("data.json:"));
    const c = checkParts(JSON.parse(body));
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.parts.every((p) => p.ok)).toBe(true);
  });
  it("html prints the frame API and the chrome entry", async () => {
    const r = await run("html");
    expect(r.code).toBe(0);
    expect(r.out).toContain("choibot.setState");
    expect(r.out).toContain("chrome");
    expect(r.out).toContain("A parts.json in the same folder wins");
  });
  it("no sub or an unknown sub: usage, exit 2", async () => {
    for (const sub of [undefined, "nope"]) {
      const r = await run(sub);
      expect(r.code).toBe(2);
      expect(r.err.split("\n")).toHaveLength(4);
    }
  });
});

describe("widget check", () => {
  it("a good folder is ok", async () => {
    await writeFile(join(root, "parts.json"), GOOD);
    const r = await run("check", [root]);
    expect(r).toEqual({ code: 0, out: "ok", err: "" });
  });
  it("a bad part prints the first problem, exit 1", async () => {
    await writeFile(join(root, "parts.json"), BAD);
    const r = await run("check", [root]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^part 1 \(stats\): /);
  });
  it("a file over 64 KB is the size problem", async () => {
    await writeFile(join(root, "parts.json"), " ".repeat(65537));
    const r = await run("check", [root]);
    expect(r).toMatchObject({ code: 1, out: "parts.json: over 64 KB" });
  });
  it("no parts.json: exit 1", async () => {
    const r = await run("check", [root]);
    expect(r).toMatchObject({ code: 1, out: `no parts.json in ${root}` });
  });
  it("a folder named parts.json: the not-readable problem, as the console shows it, exit 1", async () => {
    await mkdir(join(root, "parts.json"));
    await writeFile(join(root, "widget.html"), "<p>x</p>");
    const r = await run("check", [root]);
    expect(r).toMatchObject({ code: 1, out: "parts.json: missing or not readable\nwidget.html is ignored: parts.json is there." });
  });
  it("a link named parts.json: the not-readable problem; the file it points to is never read", async () => {
    const other = await mkdtemp(join(tmpdir(), "widget-cli-other-"));
    try {
      await writeFile(join(other, "good.json"), GOOD);
      await symlink(join(other, "good.json"), join(root, "parts.json"));
      expect(await run("check", [root])).toMatchObject({ code: 1, out: "parts.json: missing or not readable" });
      // A link to nowhere: the same.
      await rm(join(root, "parts.json"));
      await symlink(join(other, "nope.json"), join(root, "parts.json"));
      expect(await run("check", [root])).toMatchObject({ code: 1, out: "parts.json: missing or not readable" });
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
  it("a read error is its own line, never no parts.json", async () => {
    const r = await run("check", [root], {}, { readParts: async () => { throw new Error("EIO"); } });
    expect(r).toMatchObject({ code: 1, out: `cannot read parts.json in ${root}` });
  });
  it("a bad parts.json and widget.html: the problem, then the ignored line", async () => {
    await writeFile(join(root, "parts.json"), BAD);
    await writeFile(join(root, "widget.html"), "<p>x</p>");
    const r = await run("check", [root]);
    expect(r.code).toBe(1);
    const lines = r.out.split("\n");
    expect(lines[0]).toMatch(/^part 1 \(stats\): /);
    expect(lines[1]).toBe("widget.html is ignored: parts.json is there.");
  });
  it("both files: ok and the ignored line", async () => {
    await writeFile(join(root, "parts.json"), GOOD);
    await writeFile(join(root, "widget.html"), "<p>x</p>");
    const r = await run("check", [root]);
    expect(r).toMatchObject({ code: 0, out: "ok\nwidget.html is ignored: parts.json is there." });
  });
  it("an id with no AGENT_ID: exit 2", async () => {
    const r = await run("check", ["rate-x"], { WIDGETS_DATA_DIR: root });
    expect(r.code).toBe(2);
    expect(r.err).toContain("widget check /path/to/folder");
  });
  it("a bad id: exit 2", async () => {
    const r = await run("check", ["Bad Id"], { [envKey("AGENT_ID")]: "a1" });
    expect(r.code).toBe(2);
    expect(r.err).toBe("Give a widget id or a folder: widget check <id>");
  });
  it("an id resolves to <WIDGETS_DATA_DIR>/<agent>/<id>", async () => {
    await mkdir(join(root, "a1", "rate-x"), { recursive: true });
    await writeFile(join(root, "a1", "rate-x", "parts.json"), GOOD);
    expect(await run("check", ["rate-x"], { WIDGETS_DATA_DIR: root, [envKey("AGENT_ID")]: "a1" })).toMatchObject({ code: 0, out: "ok" });
    expect(await run("check", ["rate-x"], { WIDGETS_DATA_DIR: root, CHOIBOT_AGENT_ID: "a1" })).toMatchObject({ code: 0, out: "ok" });
  });
  it("WIDGETS_DATA_DIR comes from the settings file when the env has none", async () => {
    const data = join(root, "wd");
    await mkdir(join(data, "a1", "w"), { recursive: true });
    await writeFile(join(data, "a1", "w", "parts.json"), GOOD);
    await writeFile(join(root, ".env"), `OTHER=1\nWIDGETS_DATA_DIR=${data}\n`);
    const r = await run("check", ["w"], { [envKey("AGENT_ID")]: "a1" });
    expect(r).toEqual({ code: 0, out: "ok", err: "" });
  });
  it("WIDGETS_DATA_DIR in the env wins over the settings file", async () => {
    const good = join(root, "env-dir");
    await mkdir(join(good, "a1", "w"), { recursive: true });
    await writeFile(join(good, "a1", "w", "parts.json"), GOOD);
    await writeFile(join(root, ".env"), `WIDGETS_DATA_DIR=${join(root, "other")}\n`);
    const r = await run("check", ["w"], { [envKey("AGENT_ID")]: "a1", WIDGETS_DATA_DIR: good });
    expect(r).toEqual({ code: 0, out: "ok", err: "" });
  });
});

describe("widget check: actions", () => {
  const PARTS = JSON.stringify({
    parts: [
      { type: "state", from: "state", acts: [{ label: "Restart", action: "restart" }] },
      { type: "buttons", items: [{ label: "Restart", action: "restart" }, { label: "Clear cache", action: "clear-cache" }] },
      { type: "form", action: "deploy", submit: "Deploy", fields: [{ name: "env", label: "Env", kind: "choice", options: ["a"] }] },
      // A wrong part: its action does not count.
      { type: "buttons", items: [{ label: "Merge", action: "other" }] },
    ],
  });
  const note = (name: string) => `actions/${name} is not an executable file: a press cannot run it.`;
  async function script(name: string, mode: number) {
    await mkdir(join(root, "actions"), { recursive: true });
    await writeFile(join(root, "actions", name), "#!/bin/sh\necho '{}'\n");
    await chmod(join(root, "actions", name), mode);
  }

  it("one note per declared action with no executable file, after the problem; the exit code does not change", async () => {
    await writeFile(join(root, "parts.json"), PARTS);
    await script("restart", 0o755);
    await script("clear-cache", 0o644);
    const r = await run("check", [root]);
    expect(r.code).toBe(1);
    expect(r.out.split("\n")).toEqual([
      'part 4 (buttons): items.0.label: the console uses the word "merge"',
      note("clear-cache"),
      note("deploy"),
    ]);
  });
  it("all actions there: ok and no note", async () => {
    await writeFile(join(root, "parts.json"), JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Restart", action: "restart" }] }] }));
    await script("restart", 0o700);
    expect(await run("check", [root])).toEqual({ code: 0, out: "ok", err: "" });
  });
  it("uses the rule of a press: a link inside the folder is fine; a link out, a folder or a missing file gets the note", async () => {
    const items = ["a", "b", "c", "d"].map((n) => ({ label: n.toUpperCase(), action: n }));
    await writeFile(join(root, "parts.json"), JSON.stringify({ parts: [{ type: "buttons", items: items.slice(0, 3) }, { type: "buttons", items: items.slice(3) }] }));
    await script("real", 0o755);
    await symlink(join(root, "actions", "real"), join(root, "actions", "a"));
    const outside = await mkdtemp(join(tmpdir(), "widget-cli-out-"));
    try {
      await writeFile(join(outside, "run"), "#!/bin/sh\n");
      await chmod(join(outside, "run"), 0o755);
      await symlink(join(outside, "run"), join(root, "actions", "b"));
      await mkdir(join(root, "actions", "c"));
      expect(await run("check", [root])).toEqual({ code: 0, out: ["ok", note("b"), note("c"), note("d")].join("\n"), err: "" });
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
  it("widget.html and a missing action: the ignored line, then the note", async () => {
    await writeFile(join(root, "parts.json"), JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "A", action: "a" }] }] }));
    await writeFile(join(root, "widget.html"), "<p>x</p>");
    expect(await run("check", [root])).toMatchObject({ code: 0, out: ["ok", "widget.html is ignored: parts.json is there.", note("a")].join("\n") });
  });
});

describe("widget look", () => {
  const looks = () => { const seen: string[] = []; return { seen, look: async (o: { folder: string }) => { seen.push(o.folder); return 0; } }; };
  it("takes a folder or the id of this agent's widget, as the check does", async () => {
    const l = looks();
    expect((await run("look", [root], {}, l)).code).toBe(0);
    await run("look", ["sales"], { [envKey("AGENT_ID")]: "a1", WIDGETS_DATA_DIR: root }, l);
    expect(l.seen).toEqual([root, join(root, "a1", "sales")]);
    expect(await run("look", ["sales"], {}, l)).toMatchObject({ code: 2, err: "Give the widget folder: widget look /path/to/folder" });
    expect((await run("look", [], {}, l)).err).toBe("Give a widget id or a folder: widget look <id>");
  });
  it("a parts.json with a problem: the line of the check, no picture", async () => {
    const l = looks();
    await writeFile(join(root, "parts.json"), BAD);
    const r = await run("look", [root], {}, l);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^part 1 \(stats\): /);
    expect(l.seen).toEqual([]);
    await writeFile(join(root, "parts.json"), GOOD);
    expect(await run("look", [root], {}, l)).toEqual({ code: 0, out: "", err: "" });
    expect(l.seen).toEqual([root]);
  });
  it("says what the check says of the files, then makes the pictures", async () => {
    const l = looks();
    await writeFile(join(root, "parts.json"), JSON.stringify({ parts: [{ type: "buttons", items: [{ label: "Go", action: "go" }] }] }));
    await writeFile(join(root, "widget.html"), "<p>x</p>");
    expect(await run("look", [root], {}, l)).toEqual({
      code: 0, err: "", out: "widget.html is ignored: parts.json is there.\nactions/go is not an executable file: a press cannot run it.",
    });
    expect(l.seen).toEqual([root]);
  });
});
