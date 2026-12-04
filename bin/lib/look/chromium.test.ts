// bin/lib/look/chromium.test.ts — which program `widget look` takes, how it starts it and what it gives it.
// The program of these tests is a small script that talks as a browser does.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { envKey } from "../../../server/names.mjs";
import { chromiumFlags, findChromium, startChromium } from "./chromium.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "look-test-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function program(path: string, text = "#!/bin/sh\n"): Promise<string> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
  await chmod(join(root, path), 0o755);
  return join(root, path);
}
const NAMED = envKey("CHROMIUM");

describe("findChromium", () => {
  it("the program that the env names wins, and a wrong name is not replaced by another", async () => {
    const own = await program("own/browser"), other = await program("bin/chromium");
    const env = { PATH: dirname(other), HOME: root };
    expect(findChromium({ ...env, [NAMED]: own })).toEqual({ path: own });
    expect(findChromium({ ...env, [NAMED]: join(root, "none") })).toEqual({ missing: `${NAMED} names a file that cannot run: ${join(root, "none")}` });
    expect(findChromium(env)).toEqual({ path: other });
  });
  it("a known name on the PATH comes before a download; the newest download wins", async () => {
    const store = join(root, ".cache/ms-playwright"), inside = "chrome-linux/chrome";
    await program(`.cache/ms-playwright/chromium-900/${inside}`);
    const newest = await program(`.cache/ms-playwright/chromium-1100/${inside}`);
    await program(`.cache/ms-playwright/firefox-2000/${inside}`);
    expect(findChromium({ HOME: root, PATH: join(root, "bin") })).toEqual({ path: newest });
    expect(findChromium({ HOME: "/none", PLAYWRIGHT_BROWSERS_PATH: store })).toEqual({ path: newest });
    const onPath = await program("bin/google-chrome");
    expect(findChromium({ HOME: root, PATH: join(root, "bin") })).toEqual({ path: onPath });
  });
  it("none: one plain line; a folder and a file that cannot run are none", async () => {
    await mkdir(join(root, "bin/chromium"), { recursive: true });
    await writeFile(join(root, "bin/google-chrome"), "text");
    expect(findChromium({ HOME: root, PATH: join(root, "bin") })).toEqual({ missing: "There is no Chromium on this machine" });
    expect(findChromium({})).toEqual({ missing: "There is no Chromium on this machine" });
  });
});

describe("startChromium", () => {
  // Answers each call with its own name. With `needs` it starts only without the sandbox.
  const browser = (needs = false) => `#!${process.execPath}
const fs = require("fs"), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(root, "seen"))}, JSON.stringify({ args, env: process.env }) + "\\n");
if (${needs} && !args.includes("--no-sandbox")) { console.error("[1:FATAL] No usable sandbox! Update your kernel"); process.exit(1); }
let rest = "";
fs.createReadStream(null, { fd: 3 }).setEncoding("utf8").on("data", (t) => {
  const all = (rest + t).split("\\0"); rest = all.pop();
  for (const m of all.map((x) => JSON.parse(x))) fs.writeSync(4, JSON.stringify({ id: m.id, result: { is: m.method } }) + "\\0" + JSON.stringify({ method: "Seen", params: {} }) + "\\0");
}).on("end", () => process.exit(0));
`;
  const seen = async () => (await readFile(join(root, "seen"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; env: Record<string, string> });
  const left = async () => (await readdir(tmpdir())).filter((n) => n.startsWith("look-browser-"));

  it("talks over the two pipes, opens no port, and gives no key to the program", async () => {
    const path = await program("chromium", browser()), events: string[] = [];
    const b = await startChromium(path, { PATH: process.env.PATH, HOME: root, SOME_TOKEN: "secret", ANTHROPIC_API_KEY: "secret" }, ["cdn.example"]);
    b.on((e) => events.push(e.method));
    expect(await b.send("Page.enable")).toEqual({ is: "Page.enable" });
    expect(events).toContain("Seen");
    const [{ args, env }] = await seen(), profile = args.find((a) => a.startsWith("--user-data-dir="))!.split("=")[1];
    expect(args).toContain("--remote-debugging-pipe");
    expect(args.join(" ")).not.toMatch(/remote-debugging-port|--no-sandbox|disable-web-security/);
    expect(args).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE cdn.example");
    expect(Object.keys(env).filter((k) => !k.startsWith("__")).sort()).toEqual(["HOME", "PATH", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"]);
    await b.close();
    expect(await left()).not.toContain(profile.split("/").at(-1));
    await expect(b.send("Page.enable")).rejects.toThrow("the browser is closed");
  });
  it("starts with the sandbox, and without it only when the machine does not allow one", async () => {
    const b = await startChromium(await program("chromium", browser(true)), { HOME: root }, []);
    expect(b.sandbox).toBe(false);
    await b.close();
    expect((await seen()).map((s) => s.args.includes("--no-sandbox"))).toEqual([false, true]);
  });
  it("a program that cannot start: its own line says why, one time", async () => {
    const path = await program("chromium", "#!/bin/sh\necho 'first' >&2\necho 'x: error while loading shared libraries: libnspr4.so' >&2\nexit 127\n");
    await expect(startChromium(path, {}, [])).rejects.toThrow("x: error while loading shared libraries: libnspr4.so");
    await expect(startChromium(join(root, "none"), {}, [])).rejects.toThrow("ENOENT");
  });
  it("the flags name each host that may be asked, and no other name is looked up", () => {
    const flags = chromiumFlags({ profile: "/p", hosts: ["a.example", "b.example"], sandbox: true });
    expect(flags).toContain("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE a.example, EXCLUDE b.example");
    expect(flags).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(flags.at(-1)).toBe("about:blank");
  });
});
