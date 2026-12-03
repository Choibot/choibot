// server/agents/claudemint.test.ts — the one Claude sign-in (piece S): `claude setup-token` in a
// terminal of the server. A fake terminal (the `ptySpawn` dep) plays what the command prints; one
// test runs the real node-pty with the fake `claude` of the isolated instance
// (scripts/chief-fake-claude.sh). The token and the e-mail here are made-up markers. No test
// reaches Claude, a helper or a login of this server.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type * as pty from "node-pty";
import * as ptyReal from "node-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeMint, CORE_SH, ENTER_MS, MINT_MS, sweepMintDirs, type ClaudeMintDeps, type MintState } from "./claudemint.js";
import type { MintRecord, TokenAccount } from "./onesignin.js";

// A made-up token that says so (the public-export scan reads the "FAKE" word).
const MARKER = "sk-ant-oat01-FAKE-MARKERxyzMARKERxyzMARKERxyzMARKERxyzMARKERxyz_-AB";
const MARKER_BUF = Buffer.from(MARKER);
const EMAIL = "marker-mint@example.invalid";
const LINK = "https://claude.ai/oauth/authorize?code=true&client_id=fake&state=mint-test";
const CODE = "good-code_123#state-456";
const OSC8 = (url: string, text: string) => `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\`;
const SCRIPT = resolve(__dirname, "../../scripts/chief-fake-claude.sh");

let dir: string;
let dataDir: string;
let made: ClaudeMint[];
let terms: FakeTerm[];

// What Claude Code 2.1.334 draws for a code that it refuses: it does not end, it waits for Enter.
const REFUSED = [
  "\u001b[38;5;211m\u2718\u001b[4GOAuth error: That code wasn't acc",
  "epted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.\u001b[39m\r\r\n",
  "\r\r\n\u001b[2G\u001b[38;5;153mPress\u001b[8G\u001b[1mEnter\u001b[22m to\u001b[17Gretry\u001b[39m\r\r\n",
];

// What the fake terminal does: at the start, and when a code is sent (typed in, then the Enter).
type Play = { start?: (t: FakeTerm) => void; code?: (t: FakeTerm, code: string) => void; slowKill?: boolean };
const linkAndPrompt = (t: FakeTerm) => t.send(`${OSC8(LINK, "Sign in")}\r\nUse the url below to sign in:\r\n${LINK}\r\n`, "Paste code here if prompted > ");
const echoAndToken = (t: FakeTerm, code: string) => { t.send(`${code}\r\n`, `\r\n${MARKER}\r\n`, "Store this token securely.\r\n"); t.exit(0); };

class FakeTerm {
  private data: ((d: Buffer) => void)[] = [];
  private exits: ((e: { exitCode: number }) => void)[] = [];
  readonly written: string[] = [];
  readonly kills: string[] = [];
  readonly chunks: Buffer[] = [];
  private ended = false;
  private typed = "";
  constructor(readonly file: string, readonly args: string[], readonly opts: pty.IPtyForkOptions & { encoding?: string | null }, private play: Play) {
    setImmediate(() => (play.start ?? linkAndPrompt)(this));
  }
  onData = (cb: (d: Buffer) => void) => { this.data.push(cb); return { dispose: () => {} }; };
  onExit = (cb: (e: { exitCode: number }) => void) => { this.exits.push(cb); return { dispose: () => {} }; };
  // As the real command: an Enter counts only as a write of its own. In one write with the code it
  // is a part of the typed text, and nothing is sent.
  write(d: string | Buffer): void {
    const s = String(d);
    this.written.push(s);
    if (s !== "\r") { this.typed += s.replace(/\r/g, ""); return; }
    const code = this.typed;
    this.typed = "";
    if (code) (this.play.code ?? echoAndToken)(this, code);
  }
  // A slow kill: the command ends only when the test says so.
  kill(sig?: string): void { this.kills.push(sig ?? "SIGHUP"); if (!this.play.slowKill) this.exit(143); }
  // Each part is one chunk, in order, after the current turn of the event loop.
  send(...parts: (string | Buffer)[]): void {
    setImmediate(() => {
      for (const p of parts) {
        if (this.ended) return;
        const b = Buffer.from(p);
        this.chunks.push(b);
        for (const cb of this.data) cb(b);
      }
    });
  }
  exit(code: number): void {
    setImmediate(() => {
      if (this.ended) return;
      this.ended = true;
      for (const cb of this.exits) cb({ exitCode: code });
    });
  }
}

type Seen = { calls: string[]; tokens: Buffer[]; same: boolean[]; records: { kind: string; r: MintRecord }[]; logs: string[] };

function mint(o: Partial<ClaudeMintDeps> & { play?: Play; storeOk?: Partial<Record<TokenAccount, boolean>> } = {}): { m: ClaudeMint; seen: Seen } {
  const seen: Seen = { calls: [], tokens: [], same: [], records: [], logs: [] };
  const { play = {}, storeOk = {}, ...deps } = o;
  const m = new ClaudeMint({
    dataDir,
    bin: "/bin/sh",
    env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" },
    ptySpawn: ((file: string, args: string[] | string, opts: pty.IPtyForkOptions) => {
      const t = new FakeTerm(file, args as string[], opts, play);
      terms.push(t);
      return t as unknown as pty.IPty;
    }) as typeof pty.spawn,
    store: async (a, token) => {
      seen.calls.push(`store ${a}`);
      seen.tokens.push(token);
      seen.same.push(token.equals(MARKER_BUF));
      return storeOk[a] ?? true;
    },
    who: async () => { seen.calls.push("who"); return { loggedIn: true, email: EMAIL, org: "Marker Org" }; },
    clearTokens: async () => { seen.calls.push("clear"); },
    logoutOld: async () => { seen.calls.push("logout"); },
    onDone: async (r) => { seen.calls.push("record"); seen.records.push({ kind: "done", r }); },
    onPartial: async (r) => { seen.calls.push("partial"); seen.records.push({ kind: "partial", r }); },
    log: (s) => seen.logs.push(s),
    now: () => 1_764_500_000_000,
    enterMs: 5,
    ...deps,
  });
  made.push(m);
  return { m, seen };
}

async function until(m: ClaudeMint, want: MintState["state"]): Promise<MintState> {
  for (let i = 0; i < 200; i++) {
    if (m.state().state === want) return m.state();
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`the mint did not reach "${want}": it is "${m.state().state}"`);
}
async function ended(m: ClaudeMint): Promise<MintState> {
  for (let i = 0; i < 200; i++) {
    if (m.state().state === "done" || m.state().state === "failed") return m.state();
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`the mint did not end: it is "${m.state().state}"`);
}
const mintDirs = (): string[] => readdirSync(dataDir).filter((n) => n.startsWith("mint-"));
const zero = (b: Buffer): boolean => b.every((x) => x === 0);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "claude-mint-"));
  dataDir = join(dir, "data");
  mkdirSync(dataDir);
  made = [];
  terms = [];
});
afterEach(() => {
  for (const m of made) m.stop();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("ClaudeMint", () => {
  it("mint: env has only the listed keys", async () => {
    const { m } = mint({ env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", SECRET: "x", CHOIBOT_AGENT_PASS: "y", CHIEF_FAKE_MINT_WRONG: "1", CLAUDE_CODE_OAUTH_TOKEN: "z" } });
    await m.start("lead-1");
    const t = terms[0];
    expect(t.file).toBe("/bin/sh");
    expect(t.args).toEqual(["-c", CORE_SH, "sh", "/bin/sh", "setup-token"]);
    expect(t.opts).toMatchObject({ encoding: null, cols: 400, rows: 50 });
    const env = t.opts.env as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual([
      "BROWSER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL", "CLAUDE_CONFIG_DIR",
      "HOME", "LANG", "PATH", "TERM", "TMPDIR", "XDG_RUNTIME_DIR",
    ]);
    expect(env).toMatchObject({
      PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", TERM: "xterm-256color", BROWSER: "/bin/true",
      CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    // One throwaway 0700 folder of the data dir holds the home, the config, the runtime and the temp dir.
    expect(env.HOME).toMatch(new RegExp(`^${dataDir}/mint-[0-9a-f]{16}$`));
    expect(statSync(env.HOME).mode & 0o777).toBe(0o700);
    for (const k of ["CLAUDE_CONFIG_DIR", "XDG_RUNTIME_DIR", "TMPDIR"]) expect(env[k].startsWith(`${env.HOME}/`), k).toBe(true);
    expect(statSync(env.XDG_RUNTIME_DIR).mode & 0o777).toBe(0o700);
    expect(t.opts.cwd).toBe(env.HOME);
  });

  it("mint: the link comes from OSC 8 and from the plain line", async () => {
    const osc = mint({ play: { start: (t) => t.send(`${OSC8(LINK, "Sign in to Claude")}\r\n`, "Paste code here > ") } });
    expect(await osc.m.start("lead-1")).toEqual({ state: "waiting", account: "lead-1", url: LINK, expiresAt: 1_764_500_000_000 + MINT_MS, one: true });
    // The plain line, in two chunks: a link that is not yet whole is not shown.
    const plain = mint({ play: { start: (t) => t.send("Use the url below to sign in:\r\n\u001b[1mhttps://claude.ai/oauth/auth", "orize?code=true&client_id=fake&state=mint-test\u001b[22m\r\n") } });
    expect(await plain.m.start("lead-1")).toMatchObject({ state: "waiting", url: LINK });
  });

  it("mint: a link to another host is refused", async () => {
    const evil = "https://claude.ai.evil.test/oauth/authorize?x=1";
    const { m } = mint({ firstMs: 60, play: { start: (t) => t.send(`${OSC8(evil, "Sign in")}\r\n${evil}\r\nhttp://claude.ai/x\r\n`) } });
    expect(await m.start("lead-1")).toEqual({ state: "failed", account: "lead-1", reason: "no-answer", one: true });
    expect(mintDirs()).toEqual([]);
  });

  it("mint: done stores chief first, then agent, then who, then the record, then logout", async () => {
    const { m, seen } = mint();
    await m.start("lead-1");
    expect(m.submit(CODE)).toEqual({ state: "checking", account: "lead-1", one: true });
    expect(await until(m, "done")).toEqual({ state: "done", account: "lead-1", email: EMAIL, plan: null, org: "Marker Org", one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "who", "record", "logout"]);
    expect(seen.same).toEqual([true, true]);
    expect(seen.records).toEqual([{ kind: "done", r: { mintedAt: 1_764_500_000_000, setOn: { chief: true, agent: true } } }]);
    expect(m.busyWith()).toBeNull();
  });

  it("mint: the Enter is a write of its own, ENTER_MS after the code", async () => {
    const { m, seen } = mint({ enterMs: undefined });
    await m.start("lead-1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      m.submit(CODE);
      vi.advanceTimersByTime(ENTER_MS - 1);
      expect(terms[0].written).toEqual([CODE]);
      vi.advanceTimersByTime(1);
      expect(terms[0].written).toEqual([CODE, "\r"]);
    } finally { vi.useRealTimers(); }
    await until(m, "done");
    expect(seen.same).toEqual([true, true]);
    expect(terms[0].written).toEqual([CODE, "\r"]);
  });

  it("mint: no Enter when the run ended or changed after the code", async () => {
    const { m } = mint({ enterMs: undefined });
    await m.start("lead-1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The user closed the form, and a new sign-in started.
      m.submit(CODE);
      m.stop();
      await m.start("lead-1");
      vi.advanceTimersByTime(ENTER_MS * 2);
      expect(terms.map((t) => t.written)).toEqual([[CODE], []]);
      // The command ended by itself.
      m.submit(CODE);
      terms[1].exit(1);
      await new Promise((r) => setImmediate(r));
      expect(m.state()).toMatchObject({ state: "failed", reason: "not-read" });
      vi.advanceTimersByTime(ENTER_MS * 2);
      expect(terms.map((t) => t.written)).toEqual([[CODE], [CODE]]);
    } finally { vi.useRealTimers(); }
  });

  it("mint: a token that comes in two chunks is stored whole, never a part", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n`, MARKER.slice(0, 40), `${MARKER.slice(40)}\r\n`); t.exit(0); } } });
    await m.start("lead-1");
    m.submit(CODE);
    await until(m, "done");
    expect(seen.same).toEqual([true, true]);
  });

  it("mint: who fails and logout fails: still done, with no e-mail", async () => {
    const { m, seen } = mint({ who: async () => { throw new Error("no answer"); }, logoutOld: async () => { throw new Error("no"); } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "done")).toMatchObject({ email: null, org: null, plan: null, one: true });
    expect(seen.records.map((r) => r.kind)).toEqual(["done"]);
  });

  it("mint: Claude says the token is not signed in → both cleared, no record, no logout, failed not-read", async () => {
    const { m, seen } = mint({ who: async () => { seen.calls.push("who"); return { loggedIn: false, email: null, org: null }; } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toEqual({ state: "failed", account: "lead-1", reason: "not-read", one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "who", "clear"]);
    expect(seen.records).toEqual([]);
    expect(seen.logs).toContain("[accounts] Claude one sign-in the token is not signed in");
    expect(m.busyWith()).toBeNull();
    // A clear that fails: still failed, with one line, and still no record and no logout.
    const bad = mint({ who: async () => ({ loggedIn: false, email: null, org: null }), clearTokens: async () => { throw new Error("no"); } });
    await bad.m.start("lead-1");
    bad.m.submit(CODE);
    expect(await until(bad.m, "failed")).toMatchObject({ reason: "not-read" });
    expect(bad.seen.calls).toEqual(["store chief", "store agent"]);
    expect(bad.seen.logs).toContain("[accounts] Claude one sign-in the token was not cleared");
  });

  it("mint: no answer from Claude (loggedIn null) is not a no → done, with no e-mail", async () => {
    const { m, seen } = mint({ who: async () => { seen.calls.push("who"); return { loggedIn: null, email: null, org: null }; } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "done")).toEqual({ state: "done", account: "lead-1", email: null, plan: null, org: null, one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "who", "record", "logout"]);
  });

  it("mint: a failed record keeps the old sign-ins", async () => {
    const { m, seen } = mint({ onDone: async () => { seen.calls.push("record"); throw new Error("disk full"); } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toEqual({ state: "failed", account: "lead-1", reason: "not-saved", one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "who", "record"]);
  });

  it("mint: the agent store fails → the chief keeps its token", async () => {
    const { m, seen } = mint({ storeOk: { agent: false } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toEqual({ state: "failed", account: "lead-1", reason: "helpers-not-saved", one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "partial"]);
    expect(seen.records).toEqual([{ kind: "partial", r: { mintedAt: 1_764_500_000_000, setOn: { chief: true, agent: false } } }]);
  });

  it("mint: the chief store fails → nothing else", async () => {
    const { m, seen } = mint({ storeOk: { chief: false } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toEqual({ state: "failed", account: "lead-1", reason: "not-saved", one: true });
    expect(seen.calls).toEqual(["store chief"]);
    expect(seen.records).toEqual([]);
  });

  it("mint: a store that throws is a store that failed", async () => {
    const { m, seen } = mint({ store: async () => { throw new Error("helper gone"); } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toMatchObject({ reason: "not-saved" });
    expect(seen.records).toEqual([]);
  });

  it("mint: a code with the token shape is never taken", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n`, `${code}\r\n`); t.exit(0); } } });
    await m.start("lead-1");
    expect(m.submit(MARKER).state).toBe("checking");
    expect(await until(m, "failed")).toMatchObject({ reason: "not-read" });
    expect(seen.calls).toEqual([]);
  });

  it("mint: a code that holds the token shape is never taken, even with no echo", async () => {
    const code = `xy${MARKER}#state-1`;
    const { m, seen } = mint({ play: { code: (t) => { t.send(`\u001b[2K${MARKER}#st`, "ate-1\r\n"); t.exit(0); } } });
    await m.start("lead-1");
    m.submit(code);
    expect(await until(m, "failed")).toMatchObject({ reason: "not-read" });
    expect(seen.calls).toEqual([]);
  });

  it("mint: token split by a colour code is not stored", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n${MARKER.slice(0, 40)}\u001b[2m${MARKER.slice(40)}\u001b[0m\r\n`); } } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toMatchObject({ reason: "not-read" });
    expect(seen.calls).toEqual([]);
    expect(terms[0].kills.length).toBe(1);
  });

  it("mint: a token cut by the PTY exit is not stored", async () => {
    // A part of the token, then the end (no line end); a token, then an escape code that is not
    // whole; a token, then a whole escape code and no line end.
    for (const tail of [MARKER.slice(0, 40), `${MARKER}\u001b[`, `${MARKER}\u001b]8;;`, `${MARKER}\u001b[0m`]) {
      const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n`, tail); t.exit(0); } } });
      await m.start("lead-1");
      m.submit(CODE);
      expect(await until(m, "failed"), JSON.stringify(tail.slice(40))).toMatchObject({ reason: "not-read" });
      expect(seen.calls).toEqual([]);
    }
  });

  it("mint: a token with another byte after it is not stored", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n${MARKER}+rest\r\n`); t.exit(0); } } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toMatchObject({ reason: "not-read" });
    expect(seen.calls).toEqual([]);
  });

  it("mint: a prefix split by a colour code makes no string", async () => {
    const body = MARKER.slice("sk-ant-oat01-".length);
    // The wrong-code words are there too: "wrong-code" would show that the text was made.
    // The whole body; the body with "oat01-" split too; a short part ("2mnt-oat01-FAKE-MA" is a
    // run of under TOKEN_BODY.min body bytes: only "oat01-" shows it).
    for (const tok of [`sk-a\u001b[2mnt-oat01-${body}`, `sk-a\u001b[2mnt-oa\u001b[0mt01-${body}`, `sk-a\u001b[2mnt-oat01-${body.slice(0, 7)}`]) {
      const made: string[] = [];
      const real = Buffer.prototype.toString;
      const spy = vi.spyOn(Buffer.prototype, "toString").mockImplementation(function (this: Buffer, ...a: unknown[]) {
        const r = (real as (...x: unknown[]) => string).apply(this, a);
        made.push(r);
        return r;
      });
      const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n${tok}\r\nThat code wasn't accepted.\r\n`); t.exit(1); } } });
      await m.start("lead-1");
      m.submit(CODE);
      const end = await until(m, "failed");
      spy.mockRestore();
      expect(end).toMatchObject({ reason: "not-read" });
      expect(seen.calls).toEqual([]);
      expect(made.filter((x) => x.includes(body.slice(0, 7)) || x.includes("oat01-"))).toEqual([]);
    }
  });

  it("mint: a token in colour, with a reset after it, is read", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n\u001b[1m${MARKER}\u001b[22m\u001b[39m\r\n`); t.exit(0); } } });
    await m.start("lead-1");
    m.submit(CODE);
    await until(m, "done");
    expect(seen.same).toEqual([true, true]);
  });

  it("mint: a wrong code ends with wrong-code; with a token part in the output it is not-read", async () => {
    const wrong = (extra: string) => mint({ play: { code: (t, code) => { t.send(`${code}\r\n${extra}OAuth error: That code wasn't accepted.\r\n`); t.exit(1); } } });
    const a = wrong("");
    await a.m.start("lead-1");
    a.m.submit(CODE);
    expect(await until(a.m, "failed")).toMatchObject({ reason: "wrong-code" });
    // A made-up part that says so, too short to be a token.
    const b = wrong("sk-ant-oat01-fake\r\n");
    await b.m.start("lead-1");
    b.m.submit(CODE);
    expect(await until(b.m, "failed")).toMatchObject({ reason: "not-read" });
    expect([...a.seen.calls, ...b.seen.calls]).toEqual([]);
  });

  it("mint: a refusal with no exit ends the try at once with wrong-code; with a token part it is not-read", async () => {
    // checkMs is the real limit here: only the words can end the try in time.
    const a = mint({ play: { code: (t) => t.send("\u001b[8A\u001b[1C* Finishing sign-i\u001b[21G\u2026\u001b[K", ...REFUSED) } });
    await a.m.start("lead-1");
    a.m.submit(CODE);
    expect(await until(a.m, "failed")).toEqual({ state: "failed", account: "lead-1", reason: "wrong-code", one: true });
    expect(terms[0].kills).toEqual(["SIGTERM"]);
    expect(mintDirs()).toEqual([]);
    const b = mint({ play: { code: (t) => t.send("sk-ant-oat01-fake\r\n", ...REFUSED) } });
    await b.m.start("lead-1");
    b.m.submit(CODE);
    expect(await until(b.m, "failed")).toMatchObject({ reason: "not-read" });
    expect([...a.seen.calls, ...b.seen.calls]).toEqual([]);
  });

  it("mint: no token in checkMs is not-read", async () => {
    const { m } = mint({ checkMs: 60, play: { code: (t, code) => t.send(`${code}\r\nWorking…\r\n`) } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await until(m, "failed")).toMatchObject({ reason: "not-read" });
    expect(terms[0].kills.length).toBe(1);
  });

  it("mint: the terminal ends before the link → no-answer; no Claude program → no-claude", async () => {
    const a = mint({ play: { start: (t) => { t.send("Error\r\n"); t.exit(1); } } });
    expect(await a.m.start("lead-1")).toMatchObject({ state: "failed", reason: "no-answer" });
    const b = mint({ bin: join(dir, "no-such-claude") });
    expect(await b.m.start("lead-1")).toMatchObject({ state: "failed", reason: "no-claude" });
    expect(terms.length).toBe(1);
    expect(mintDirs()).toEqual([]);
  });

  it("mint: submit refuses a text that is not a code, and a code with no mint", async () => {
    const { m } = mint();
    expect(m.submit(CODE)).toEqual({ state: "refused", why: "no-login" });
    await m.start("lead-1");
    expect(m.submit("two words")).toEqual({ state: "refused", why: "bad-code" });
    expect(m.state().state).toBe("waiting");
  });

  it("mint: the temp folder is gone after done, failed, expired and stop", async () => {
    // done
    const done = mint();
    await done.m.start("lead-1");
    expect(mintDirs().length).toBe(1);
    done.m.submit(CODE);
    await until(done.m, "done");
    expect(mintDirs()).toEqual([]);
    // failed
    const failed = mint({ storeOk: { chief: false } });
    await failed.m.start("lead-1");
    failed.m.submit(CODE);
    await until(failed.m, "failed");
    expect(mintDirs()).toEqual([]);
    // expired
    const expired = mint({ mintMs: 80 });
    await expired.m.start("lead-1");
    expect(mintDirs().length).toBe(1);
    expect(await until(expired.m, "failed")).toMatchObject({ reason: "expired" });
    expect(mintDirs()).toEqual([]);
    expired.m.clear();
    expect(expired.m.state()).toEqual({ state: "idle" });
    // stop
    const stopped = mint();
    await stopped.m.start("lead-1");
    expect(mintDirs().length).toBe(1);
    stopped.m.stop();
    expect(stopped.m.state()).toEqual({ state: "idle" });
    expect(mintDirs()).toEqual([]);
    expect(terms.at(-1)!.kills.length).toBe(1);
  });

  it("mint: a folder that the command writes again after the end is removed at its exit", async () => {
    let home = "";
    const { m } = mint({
      play: {
        start: (t) => { home = (t.opts.env as Record<string, string>).HOME; linkAndPrompt(t); },
        // The command writes into its folder as it ends (after the console removed it).
        code: (t, code) => { t.send(`${code}\r\nworking\r\n`); },
        slowKill: true,
      },
      checkMs: 40,
    });
    await m.start("lead-1");
    m.submit(CODE);
    await until(m, "failed");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", ".claude.json"), "{}");
    terms[0].exit(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(existsSync(home)).toBe(false);
  });

  it("mint: a second start makes no second PTY", async () => {
    const { m } = mint();
    const [a, b] = await Promise.all([m.start("lead-1"), m.start("agent-2")]);
    expect(a).toMatchObject({ state: "waiting", account: "lead-1" });
    expect(b).toEqual(a);
    // A second device, another account id: the same link, one mint for all.
    expect(await m.start("agent-3")).toEqual(a);
    expect(m.busyWith()).toBe("lead-1");
    expect(terms.length).toBe(1);
    // fresh while waiting: the old terminal ends first.
    const c = await m.start("lead-1", { fresh: true });
    expect(c).toMatchObject({ state: "waiting" });
    expect(terms.length).toBe(2);
    expect(terms[0].kills.length).toBe(1);
    expect(mintDirs().length).toBe(1);
  });

  it("mint: a start while checking is busy", async () => {
    const { m } = mint({ play: { code: () => {} } });
    await m.start("lead-1");
    m.submit(CODE);
    expect(await m.start("lead-1")).toEqual({ state: "refused", why: "busy" });
    expect(await m.start("lead-1", { fresh: true })).toEqual({ state: "refused", why: "busy" });
    expect(m.busyWith()).toBe("lead-1");
    expect(terms.length).toBe(1);
  });

  it("mint: the Buffers are zero after the end", async () => {
    const { m, seen } = mint({ play: { code: (t, code) => { t.send(`${code}\r\n`, MARKER.slice(0, 30), `${MARKER.slice(30)}\r\n`, "more\r\n"); t.exit(0); } } });
    await m.start("lead-1");
    m.submit(CODE);
    await until(m, "done");
    expect(terms[0].chunks.length).toBeGreaterThan(3);
    for (const c of terms[0].chunks) expect(zero(c)).toBe(true);
    expect(seen.tokens.length).toBe(2);
    for (const tk of seen.tokens) expect(tk.length > 0 && zero(tk)).toBe(true);
  });

  it("mint: the marker is in no log line", async () => {
    const out: string[] = [];
    for (const k of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(" ")); });
    const runs = [
      mint(),
      mint({ storeOk: { agent: false } }),
      mint({ play: { code: (t, code) => t.send(`${code}\r\n${MARKER.slice(0, 40)}\u001b[2m${MARKER.slice(40)}\r\n`) } }),
      mint({ play: { code: (t, code) => { t.send(`${code}\r\nThat code wasn't accepted\r\n`); t.exit(1); } } }),
    ];
    // One run with the default log (console.warn).
    runs.push(mint({ log: undefined }));
    for (const { m } of runs) {
      await m.start("lead-1");
      m.submit(CODE);
    }
    for (const { m } of runs) await ended(m);
    const lines = [...out, ...runs.flatMap((r) => r.seen.logs)];
    expect(lines.length).toBeGreaterThan(5);
    for (const l of lines) {
      expect(l).not.toContain("sk-ant-");
      expect(l).not.toContain("MARKERxyz");
      expect(l).not.toContain(EMAIL);
      expect(l).not.toContain(CODE);
      expect(l).not.toContain(LINK);
    }
  });
});

describe("sweepMintDirs", () => {
  it("sweepMintDirs removes mint folders and nothing else", async () => {
    mkdirSync(join(dataDir, "mint-0123456789abcdef", ".claude"), { recursive: true });
    writeFileSync(join(dataDir, "mint-0123456789abcdef", ".claude", ".credentials.json"), "{}");
    mkdirSync(join(dataDir, "mint-fedcba9876543210"));
    mkdirSync(join(dataDir, "chief"));
    writeFileSync(join(dataDir, "claude-token.json"), "{}");
    writeFileSync(join(dataDir, "mint-note"), "a file, not a folder");
    const outside = join(dir, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "x");
    symlinkSync(outside, join(dataDir, "mint-link"));
    // A folder with another name shape is not a mint's: it stays, with what is in it.
    for (const n of ["mint-notes", "mint-0123456789ABCDEF", "mint-0123456789abcde", "mint-0123456789abcdef0", "xmint-0123456789abcdef"]) {
      mkdirSync(join(dataDir, n));
      writeFileSync(join(dataDir, n, "keep"), "x");
    }
    expect(await sweepMintDirs(dataDir)).toBe(2);
    expect(readdirSync(dataDir).sort()).toEqual([
      "chief", "claude-token.json", "mint-0123456789ABCDEF", "mint-0123456789abcde", "mint-0123456789abcdef0", "mint-link", "mint-note", "mint-notes", "xmint-0123456789abcdef",
    ]);
    expect(existsSync(join(dataDir, "mint-notes", "keep"))).toBe(true);
    expect(existsSync(join(outside, "keep"))).toBe(true);
    expect(await sweepMintDirs(join(dir, "no-such-dir"))).toBe(0);
  });
});

describe("real PTY", () => {
  // The fake `claude` of the isolated instance at <tmp>/bin/claude, its knobs in <tmp>/fake-claude.env.
  function realMint(knobs: string): { m: ClaudeMint; seen: Seen } {
    mkdirSync(join(dir, "bin"));
    const bin = join(dir, "bin", "claude");
    copyFileSync(SCRIPT, bin);
    chmodSync(bin, 0o755);
    writeFileSync(join(dir, "fake-claude.env"), `CHIEF_FAKE_MINT_TOKEN=${MARKER}\n${knobs}`);
    return mint({ bin, env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, ptySpawn: undefined, enterMs: undefined, checkMs: 5_000, firstMs: 5_000 });
  }

  it("real PTY: the fake setup-token gives the marker to store", async () => {
    const { m, seen } = realMint("");
    expect(await m.start("lead-1")).toMatchObject({ state: "waiting", url: "https://claude.ai/oauth/authorize?code=true&client_id=fake-instance&state=fake-mint" });
    m.submit(CODE);
    expect(await until(m, "done")).toMatchObject({ state: "done", email: EMAIL, one: true });
    expect(seen.calls).toEqual(["store chief", "store agent", "who", "record", "logout"]);
    expect(seen.same).toEqual([true, true]);
    expect(mintDirs()).toEqual([]);
  });

  it("real PTY: the sign-in command starts with a core limit of 1 byte (soft and hard)", async () => {
    mkdirSync(join(dir, "bin"));
    const bin = join(dir, "bin", "claude");
    writeFileSync(bin, '#!/bin/sh\ngrep "Max core file size" /proc/self/limits\nsleep 2\n');
    chmodSync(bin, 0o755);
    let text = "";
    const spy = ((...a: Parameters<typeof pty.spawn>) => {
      const p = ptyReal.spawn(...a);
      p.onData((d: unknown) => { text += Buffer.from(d as Buffer).toString(); });
      return p;
    }) as typeof pty.spawn;
    const { m } = mint({ bin, env: { PATH: process.env.PATH, LANG: "C.UTF-8" }, ptySpawn: spy, firstMs: 5_000 });
    await m.start("lead-1");
    for (let i = 0; i < 50 && !text.includes("bytes"); i++) await new Promise((r) => setTimeout(r, 100));
    m.stop();
    expect(text).toMatch(/Max core file size\s+1\s+1\s+bytes/);
  });

  it("one log line when the command runs with another core limit, and the sign-in goes on", async () => {
    const row = (soft: string, hard: string) => `Limit  Soft Limit  Hard Limit  Units\nMax core file size        ${soft}                    ${hard}                    bytes     \nMax processes  1  1  processes\n`;
    const logs = async (limits: string | null) => {
      const pids: number[] = [];
      const spawn = ((file: string, args: string[], opts: pty.IPtyForkOptions) =>
        Object.assign(new FakeTerm(file, args, opts, {}), { pid: 4242 })) as unknown as typeof pty.spawn;
      const { m, seen } = mint({ ptySpawn: spawn, limitsOf: (pid) => { pids.push(pid); return limits; } });
      await m.start("lead-1");
      m.submit(CODE);
      expect(await until(m, "done")).toMatchObject({ state: "done" });
      expect(pids).toEqual([4242]);
      return seen.logs.filter((l) => l.includes("core limit"));
    };
    for (const [soft, hard] of [["0", "0"], ["0", "unlimited"], ["1", "unlimited"]]) {
      expect(await logs(row(soft, hard)), `${soft} ${hard}`).toEqual(["[accounts] Claude one sign-in runs with no core limit of 1 byte: a crash of Claude now could give the token to another program"]);
    }
    expect(await logs(row("1", "1"))).toEqual([]);
    expect(await logs(null)).toEqual([]);
  });

  it("real PTY: the knobs of the env file give a wrong code and a split token", async () => {
    const wrong = realMint("CHIEF_FAKE_MINT_WRONG=1\n");
    await wrong.m.start("lead-1");
    wrong.m.submit(CODE);
    expect(await until(wrong.m, "failed")).toMatchObject({ reason: "wrong-code" });
    rmSync(join(dir, "bin"), { recursive: true });
    const split = realMint("CHIEF_FAKE_MINT_SPLIT=1\n");
    await split.m.start("lead-1");
    split.m.submit(CODE);
    expect(await until(split.m, "failed")).toMatchObject({ reason: "not-read" });
    expect([...wrong.seen.calls, ...split.seen.calls]).toEqual([]);
    expect(mintDirs()).toEqual([]);
  });
});
