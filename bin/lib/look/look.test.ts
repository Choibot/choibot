// bin/lib/look/look.test.ts — `widget look` with no browser: what it says, that it runs nothing of the
// widget and writes nothing in its folder. The page it would show is built one time, so a change of the
// console that breaks it shows here. The pictures are for a machine with a Chromium.
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { envKey } from "../../../server/names.mjs";
import { KIT_EXAMPLE_DATA, KIT_EXAMPLE_PAGE } from "../../../server/widgets/kitGuide.js";
import { buildSite, look, places } from "./look.js";

const appDir = fileURLToPath(new URL("../../..", import.meta.url));
let root: string, dir: string, temp: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "look-cli-"));
  dir = join(root, "sales");
  temp = join(root, "temp");
  await mkdir(dir);
  await mkdir(temp);
  vi.stubEnv("TMPDIR", temp);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});
const left = async () => (await readdir(temp)).filter((n) => n.startsWith("look-"));

const put = (files: Record<string, string>) => Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text)));
async function run(env = {}) {
  const out: string[] = [];
  const code = await look({ folder: dir, appDir, env: { HOME: root, ...env }, out: (s) => out.push(s) });
  return { code, out };
}
const NO_BROWSER = "There is no Chromium on this machine. So there are no pictures; this is what the files show.";

describe("widget look with no Chromium", () => {
  it("says so in one line, then what the files show", async () => {
    await put({ "widget.html": KIT_EXAMPLE_PAGE, "meta.json": '{"kit":1}', "data.json": KIT_EXAMPLE_DATA });
    expect(await run()).toEqual({ code: 0, out: [NO_BROWSER, expect.stringMatching(/^No person has opened this page yet\./), "No fault found in the files."] });
    await put({ "widget.html": "<script>kit.page(</script>", "data.json": "{" });
    expect(await run()).toEqual({ code: 1, out: [NO_BROWSER, expect.any(String), "Faults:", "  data.json is not JSON: the page gets no data", expect.stringMatching(/^ {2}script 1 of widget\.html does not parse: /)] });
  });
  it("reads the report of the open page, not through a link", async () => {
    const report = JSON.stringify({ at: Date.now() + 5000, size: "box", width: 320, height: 180, theme: "light", faults: [{ kind: "empty", part: "area", n: 1 }] });
    await put({ "widget.html": KIT_EXAMPLE_PAGE, "meta.json": '{"kit":1}', "data.json": KIT_EXAMPLE_DATA, "faults.json": report });
    expect((await run()).out).toContain("  area 1: no value in it");
    await rm(join(dir, "faults.json"));
    await writeFile(join(root, "other"), report);
    await symlink(join(root, "other"), join(dir, "faults.json"));
    expect((await run()).out.join()).not.toContain("area 1");
  });
  it("a widget of parts: the empty places; the data of now is one point of the history", async () => {
    await put({ "parts.json": JSON.stringify({ parts: [{ type: "stats", items: [{ label: "A", from: "a" }] }, { type: "chart", from: "n", hours: 24 }] }), "data.json": '{"n":1}' });
    expect((await run()).out.slice(-3)).toEqual(["Faults:", '  part 1 (stats): no value at "a" in data.json', '  part 2 (chart): only 1 point at "n" in the last 24 h of the history']);
  });
  it("no data yet is a state, not a fault", async () => {
    await put({ "parts.json": JSON.stringify({ parts: [{ type: "chart", from: "n", hours: 24 }] }) });
    expect(await run()).toEqual({ code: 0, out: [NO_BROWSER, "There is no data.json: this is the state with no data.", "No fault found in the files."] });
  });
  it("a folder with no widget, and a file that is too big for the console", async () => {
    expect(await run()).toEqual({ code: 1, out: [`no widget.html or parts.json in ${dir}`] });
    await put({ "widget.html": "x".repeat(1024 * 1024 + 1) });
    expect(await run()).toEqual({ code: 1, out: ["widget.html is over 1 MB: the console does not read it"] });
  });
  it("runs nothing of the widget and writes nothing in its folder; its copy is gone after", async () => {
    await put({ "widget.html": "<p>x</p>", "data.json": '{"a":1}', refresh: `#!/bin/sh\necho ran > ${join(root, "ran")}\n` });
    await chmod(join(dir, "refresh"), 0o755);
    await utimes(dir, 1000, 1000);
    const before = await readdir(dir);
    expect((await run()).code).toBe(0);
    expect(await readdir(dir)).toEqual(before);
    expect((await stat(dir)).mtimeMs).toBe(1000_000);
    expect((await readdir(root)).sort()).toEqual(["sales", "temp"]);
    expect(await left()).toEqual([]);
  });
});

describe("widget look that gets no picture", () => {
  const program = async (text: string) => {
    await writeFile(join(root, "browser"), text);
    await chmod(join(root, "browser"), 0o755);
    return { [envKey("CHROMIUM")]: join(root, "browser") };
  };

  it("names the reason, says nothing of pictures and leaves no folder for them", async () => {
    await put({ "parts.json": JSON.stringify({ parts: [{ type: "text", value: "x" }] }), "data.json": "{}" });
    // It starts, and it opens no page.
    const env = await program(`#!${process.execPath}
let rest = "";
require("fs").createReadStream(null, { fd: 3 }).setEncoding("utf8").on("data", (t) => {
  const all = (rest + t).split("\\0"); rest = all.pop();
  for (const m of all.map((x) => JSON.parse(x))) require("fs").writeSync(4, JSON.stringify({ id: m.id, ...(m.method === "Browser.getVersion" ? { result: {} } : { error: { message: "no page today" } }) }) + "\\0");
});
`);
    expect(await run(env)).toEqual({ code: 1, out: ["Faults:", "  no picture: no page today"] });
    expect(await left()).toEqual([]);
  }, 30_000);

  it.each([["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const)("%s: the copy of the widget, the browser and its folder are gone", async (signal, code) => {
    await put({ "widget.html": "<p>x</p>", "data.json": '{"a":1}' });
    const env = await program(`#!/bin/sh\necho $$ > "${join(root, "pid")}"\nexec sleep 60\n`); // it gives no answer
    const child = spawn(process.execPath, ["--import", "tsx", "bin/choibot.ts", "widget", "look", dir], { cwd: appDir, stdio: "ignore", env: { PATH: process.env.PATH, HOME: root, TMPDIR: temp, ...env } as unknown as NodeJS.ProcessEnv });
    const ended = new Promise((done) => child.on("exit", done));
    const pid = await vi.waitFor(() => Number(/^\d+\n$/.exec(readFileSync(join(root, "pid"), "utf8"))![0]), { timeout: 25_000, interval: 50 });
    expect((await left()).map((n) => n.replace(/-\w+$/, "")).sort()).toEqual(["look-browser", "look-widget"]);
    child.kill(signal);
    expect(await ended).toBe(code);
    expect(await left()).toEqual([]);
    await vi.waitFor(() => expect(existsSync(`/proc/${pid}/cwd`)).toBe(false));
  }, 40_000);
});

describe("the page of the pictures", () => {
  it("is built from the console's own components, with its fonts", async () => {
    const site = await buildSite(appDir), js = site.get("/host.js")!.body.toString(), css = site.get("/host.css")!.body.toString();
    expect([...site.keys()].sort()).toEqual(["/Geist-Variable.woff2", "/GeistMono-Variable.woff2", "/host.css", "/host.js"]);
    for (const of of ["src/components/WidgetFrame.tsx", "src/components/PageView.tsx", "src/components/parts/PartsView.tsx", "src/lib/widgets.ts"]) expect(js).toContain(`// ${of}`);
    expect(css).toContain("--bg-0");
    const host = readFileSync(new URL("./host.tsx", import.meta.url), "utf8");
    expect(host).not.toMatch(/<iframe|srcDoc|sandbox|postMessage/);
  }, 30_000);
  it("names the view one time when both themes have the fault", () => {
    expect(places(["box-dark", "box-light", "page-390-dark"])).toBe("box, page-390-dark");
  });
});
