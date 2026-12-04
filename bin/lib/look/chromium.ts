// bin/lib/look/chromium.ts — finds a Chromium on this machine and talks to it. No package and no open
// port: the program starts with --remote-debugging-pipe, so only this process can give it orders (file
// descriptors 3 and 4; each message is JSON and ends with a zero byte).
import { spawn } from "node:child_process";
import { accessSync, constants, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { envKey, envRead } from "../../../server/names.mjs";
import { onLeave, tempFolder } from "./leave.js";

type Env = Record<string, string | undefined>;

export const CHROMIUM_KEY = "CHROMIUM";
const NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome-headless-shell"];
// The folders of one download of Playwright's browsers. Only the program is used, never its package.
const INSIDE = [
  "chrome-headless-shell-linux64/chrome-headless-shell", "chrome-headless-shell-linux-arm64/chrome-headless-shell",
  "chrome-linux/headless_shell", "chrome-linux64/chrome", "chrome-linux/chrome",
];

const runnable = (p: string): boolean => {
  try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; }
};
const names = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

// The first that is there: the program that the env names (and then no other), a known name on the PATH,
// the newest one that Playwright downloaded for this account.
export function findChromium(env: Env): { path: string } | { missing: string } {
  const named = envRead(env, CHROMIUM_KEY);
  if (named) return runnable(named) ? { path: named } : { missing: `${envKey(CHROMIUM_KEY)} names a file that cannot run: ${named}` };
  for (const dir of (env.PATH ?? "").split(delimiter).filter((d) => d.startsWith("/"))) {
    for (const name of NAMES) if (runnable(join(dir, name))) return { path: join(dir, name) };
  }
  const store = env.PLAYWRIGHT_BROWSERS_PATH?.startsWith("/") ? env.PLAYWRIGHT_BROWSERS_PATH : env.HOME ? join(env.HOME, ".cache/ms-playwright") : "";
  const build = (n: string): number => Number(/^chromium(?:_headless_shell)?-(\d+)$/.exec(n)?.[1] ?? 0);
  const found = store ? names(store).filter(build).sort((a, b) => build(b) - build(a)).flatMap((n) => INSIDE.map((i) => join(store, n, i))).find(runnable) : undefined;
  return found ? { path: found } : { missing: "There is no Chromium on this machine" };
}

// Addresses that this browser may ask for; no name of another host is looked up at all.
export function chromiumFlags(o: { profile: string; hosts: string[]; sandbox: boolean }): string[] {
  return [
    "--headless", "--remote-debugging-pipe", `--user-data-dir=${o.profile}`,
    `--host-resolver-rules=${["MAP * ~NOTFOUND", ...o.hosts.map((h) => `EXCLUDE ${h}`)].join(", ")}`,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync", "--disable-component-update",
    "--disable-background-networking", "--disable-dev-shm-usage", "--hide-scrollbars", "--mute-audio",
    // A page's script can send by WebRTC past each rule for names and requests: not from here.
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    ...(o.sandbox ? [] : ["--no-sandbox"]),
    "about:blank",
  ];
}

// What the program gets of this process's env: no key and no token of the agent.
const PASS = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "LD_LIBRARY_PATH", "FONTCONFIG_FILE", "FONTCONFIG_PATH", "XDG_DATA_DIRS"];

export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };
export type Browser = {
  send<T = Record<string, unknown>>(method: string, params?: object, sessionId?: string): Promise<T>;
  on(fn: (ev: CdpEvent) => void): void;
  close(): Promise<void>;
  sandbox: boolean;
};

const START_MS = 20_000;
const CALL_MS = 30_000;

async function start(path: string, env: Env, hosts: string[], sandbox: boolean): Promise<Browser> {
  const folder = tempFolder("look-browser-"), profile = folder.path;
  const pass = Object.fromEntries(PASS.flatMap((k) => (env[k] ? [[k, env[k]]] : [])));
  const child = spawn(path, chromiumFlags({ profile, hosts, sandbox }), {
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], detached: true,
    env: { ...pass, XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile } as unknown as NodeJS.ProcessEnv,
  });
  // The whole group: the program starts others.
  const kill = () => { if (child.pid !== undefined) try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone already */ } };
  const killed = onLeave(kill);
  const orders = child.stdio[3] as Writable, answers = child.stdio[4] as Readable;
  const waiting = new Map<number, { ok: (v: never) => void; no: (e: Error) => void }>();
  const listeners: ((ev: CdpEvent) => void)[] = [];
  let said = "", rest = "", seq = 0, gone: Error | null = null;

  const end = (why: string) => {
    gone ??= new Error(why);
    for (const w of waiting.values()) w.no(gone);
    waiting.clear();
  };
  (child.stderr as Readable).setEncoding("utf8").on("data", (t: string) => { said = (said + t).slice(-4000); });
  child.on("error", (e) => end(e.message));
  // "close", not "exit": by then all that the program wrote has been read.
  const closed = new Promise<void>((done) => child.on("close", () => { end(reason(said)); done(); }));
  child.on("error", () => { /* no process: nothing to wait for */ });
  orders.on("error", () => { /* the program is gone: "close" says why */ });
  answers.on("error", () => {});
  answers.setEncoding("utf8").on("data", (t: string) => {
    const texts = (rest + t).split("\0");
    rest = texts.pop() ?? "";
    for (const text of texts) {
      const m = JSON.parse(text) as { id?: number; result?: never; error?: { message?: string } } & CdpEvent;
      if (m.id === undefined) { for (const fn of listeners) fn(m); continue; }
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.no(new Error(m.error.message ?? "the browser refused a call"));
      else w?.ok(m.result as never);
    }
  });

  const browser: Browser = {
    sandbox,
    on: (fn) => void listeners.push(fn),
    send: (method, params = {}, sessionId) => new Promise((ok, no) => {
      if (gone) { no(gone); return; }
      const id = ++seq;
      const timer = setTimeout(() => { waiting.delete(id); no(new Error(`the browser gave no answer to ${method}`)); }, method === "Browser.getVersion" ? START_MS : CALL_MS);
      waiting.set(id, { ok: (v) => { clearTimeout(timer); ok(v); }, no: (e) => { clearTimeout(timer); no(e); } });
      orders.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    }),
    async close() {
      end("the browser is closed");
      kill();
      if (child.pid !== undefined) await closed;
      killed();
      try { folder.remove(); } catch { /* one more try when the process ends */ }
    },
  };
  try {
    await browser.send("Browser.getVersion");
  } catch (e) {
    await browser.close();
    throw e;
  }
  return browser;
}

// The one line of the program's own words that says why it ended.
function reason(said: string): string {
  const lines = said.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /shared librar|sandbox/i.test(l)) ?? lines.find((l) => /fatal|error/i.test(l)) ?? lines.at(-1);
  return line ? line.slice(0, 300) : "it ended with no message";
}

// With the browser's own sandbox first. Many servers do not let a normal account make one; only then
// without it. The pages it opens are the caller's own widget, with the caller's own rights.
export async function startChromium(path: string, env: Env, hosts: string[]): Promise<Browser> {
  try {
    return await start(path, env, hosts, true);
  } catch (e) {
    if (!/sandbox/i.test(e instanceof Error ? e.message : "")) throw e;
    return start(path, env, hosts, false);
  }
}
