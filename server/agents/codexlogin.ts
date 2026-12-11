// server/agents/codexlogin.ts — the Codex sign-in, from Settings. No terminal: the console runs the
// "login" mode of the turn runner (runtimes/turn-runner.cjs, `codex login --device-auth`) on the
// workers' host (headless/wiring.ts codexRun) and shows the link and the code that it prints. The
// user opens the link, signs in on the vendor's page and types the code there. Codex writes its own
// auth.json in its folder (the runner's CODEX_HOME, ~/.codex-agents of the agents' account).
//
// The console never reads that file, and never writes the code or a token to a log, an event, a
// thread file or an error text: the code is only in the answer of the login route to the paired
// user. The run's own folder holds the runner's lines (the code too) until the end of the run:
// each end removes the run with its folder (wiring.ts codexRunEnd).
//
// The sign-in file lies in the home of the agents' account: each agent of that account can read it.
//
// RESTS ON THE DOCS, NOT ON A REAL RUN (test C1): the hosts of the link, the form of the code, the
// life of a device code (15 minutes), and the exit codes of `codex login`.
import { codexModelList } from "./models.js";
import { codexProgram, runnerArgs } from "./runtimes/codex.js";

export const LINK_MS = 15 * 60_000;
// No link after this time: the program does not answer.
const FIRST_MS = 30_000;
const STATUS_MS = 20_000;
// A status read is kept this long (the Settings page reads it at each open).
const STATUS_KEEP_MS = 60_000;

export type CodexLoginReason =
  | "off"          // no host for Codex workers on this console (wiring.ts is off)
  | "no-codex"     // the Codex program is not on the server
  | "no-answer"    // no link in time, or the run did not start
  | "expired"      // nobody signed in in time
  | "refused"      // the sign-in ended with an error after the link
  | "not-saved"    // Codex said yes, but its sign-in file was not written
  | "bad-link"     // the link is not an address of the vendor's sign-in page
  | "failed";

export type CodexLoginState =
  | { state: "idle" }
  | { state: "starting" }
  | { state: "waiting"; url: string; code: string; expiresAt: number }
  | { state: "done" }
  | { state: "failed"; reason: CodexLoginReason };

// The link is shown to the user as a link: only an HTTPS address of the vendor's sign-in page.
const LINK_HOSTS: ReadonlySet<string> = new Set(["auth.openai.com", "chatgpt.com"]);

export function codexLink(url: unknown): string | null {
  if (typeof url !== "string" || url.length > 2048) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && LINK_HOSTS.has(u.hostname) && !u.port && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
}

// The code that the user types on the vendor's page: two groups of letters and digits.
const CODE_RE = /^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/;
export const isDeviceCode = (v: unknown): v is string => typeof v === "string" && CODE_RE.test(v);

export type CodexSink = { line: (line: string) => void; exit: (code: number | null) => void };
// The run of one mode of the runner (wiring.ts codexRun and codexRunEnd). start: null when it runs,
// else why not.
export type CodexRun = {
  start: (args: string[], sink: CodexSink) => Promise<string | null>;
  end: () => Promise<void>;
};

export type CodexLoginDeps = {
  // The run on this console, or null: no host for Codex workers.
  run: () => CodexRun | null;
  // The Codex program. Default: codex.ts codexProgram.
  program?: () => { bin: string; pathDir: string | null; home?: string } | null;
  linkMs?: number;
  firstMs?: number;
  statusMs?: number;
  now?: () => number;
  log?: (s: string) => void;
  // A sign-in ended well.
  onDone?: () => void;
};

type LoginLine = { state: string; url?: unknown; code?: unknown; reason?: unknown; signedIn?: unknown; signedOut?: unknown; models?: unknown };

// A "login" line of the runner, or null. Any other line (and a line that is not JSON) is dropped.
export function loginLine(raw: string): LoginLine | null {
  try {
    const v = JSON.parse(raw) as Record<string, unknown> | null;
    return v && typeof v === "object" && v.type === "login" && typeof v.state === "string" ? (v as unknown as LoginLine) : null;
  } catch {
    return null;
  }
}

export class CodexLogin {
  private st: CodexLoginState = { state: "idle" };
  // The run that counts: lines and ends of an older one are dropped.
  private gen = 0;
  private running: CodexRun | null = null;
  private timer: NodeJS.Timeout | null = null;
  private waiters: (() => void)[] = [];
  // models: the menu of a Codex worker (codexModelList), from the same status line.
  private known: { signedIn: boolean; models: string[]; at: number } | null = null;
  private reading: Promise<boolean | null> | null = null;
  // Ends the wait of a status read or a sign-out now (stop()).
  private cut: (() => void) | null = null;
  // One step at a time: a start, a stop, a status read, a sign-out.
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private d: CodexLoginDeps) {}

  state(): CodexLoginState { return this.st; }

  // The sign-in, or a status read, runs now.
  busy(): boolean { return this.running !== null; }

  // Start the sign-in, and give its state when the link is there (or the start failed). A sign-in
  // that waits is kept, so a second press or a second device gets the same link. `fresh`: a new one.
  start(o: { fresh?: boolean } = {}): Promise<CodexLoginState> {
    return this.step(async () => {
      if (!o.fresh && (this.st.state === "starting" || this.st.state === "waiting")) return this.settled();
      await this.endRun();
      this.set({ state: "starting" });
      const g = await this.runMode("login", (gen, v) => this.onLogin(gen, v), (gen) => this.onLoginExit(gen));
      if (typeof g === "string") { this.set({ state: "failed", reason: g === "no-codex" || g === "off" ? g : "no-answer" }); return this.st; }
      this.log("sign-in started");
      // The link can come before the start returns: then its own timer (LINK_MS) stays.
      if (this.st.state === "starting") this.arm(g, this.d.firstMs ?? FIRST_MS, "no-answer");
      return this.settled();
    });
  }

  // End a sign-in that runs (the user closed the form, or the console stops). At once: a start that
  // waits for its link gives "idle"; the run ends after the step that runs now.
  stop(): Promise<void> {
    this.gen++;
    this.clearTimer();
    this.cut?.();
    if (this.st.state === "starting" || this.st.state === "waiting") this.set({ state: "idle" });
    return this.step(() => this.endRun());
  }

  // After a "done" or a "failed" that the page has shown.
  clear(): void {
    if (this.st.state === "done" || this.st.state === "failed") this.set({ state: "idle" });
  }

  // Signed in or not, as `codex login status` says it. Null: not known (no program, no host, no
  // answer). During a sign-in: the last answer.
  status(): Promise<boolean | null> {
    const now = (this.d.now ?? Date.now)();
    if (this.known && now - this.known.at < STATUS_KEEP_MS) return Promise.resolve(this.known.signedIn);
    if (this.running) return Promise.resolve(this.known?.signedIn ?? null);
    this.reading ??= this.step(async () => {
      if (this.running) return this.known?.signedIn ?? null;
      const v = await this.once("status", (l) => (l.state === "status" ? { signedIn: l.signedIn === true, models: codexModelList(l.models) } : undefined));
      if (v !== null) this.known = { ...v, at: (this.d.now ?? Date.now)() };
      return v?.signedIn ?? null;
    }).finally(() => { this.reading = null; });
    return this.reading;
  }

  // The models that the account lists, after "default" (the runner reads models_cache.json of the
  // Codex folder, as the agents' account, at a status read). Only "default" before a read, and
  // before the first turn of the account (Codex writes the file then).
  models(): string[] {
    return this.known?.models ?? codexModelList(null);
  }

  // `codex logout`. True: no sign-in is left.
  signOut(): Promise<boolean> {
    return this.step(async () => {
      await this.endRun();
      // A "done" of an earlier sign-in is old after a sign-out.
      if (this.st.state !== "idle") this.set({ state: "idle" });
      const v = await this.once("logout", (l) => (l.state === "signed-out" ? l.signedOut === true : undefined));
      this.known = v === true ? { signedIn: false, models: codexModelList(null), at: (this.d.now ?? Date.now)() } : null;
      this.log(v === true ? "signed out" : "the sign-out did not end the sign-in");
      return v === true;
    });
  }

  // ── the run ────────────────────────────────────────────────────────────────────────────────────

  private step<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // Starts one mode of the runner. Its generation, or why it did not start ("off", "no-codex", or
  // the host's reason).
  private async runMode(mode: "login" | "status" | "logout", on: (g: number, l: LoginLine) => void, onExit: (g: number) => void): Promise<number | string> {
    const run = this.d.run();
    if (!run) return "off";
    const prog = (this.d.program ?? codexProgram)();
    if (!prog) return "no-codex";
    const g = ++this.gen;
    this.running = run;
    const why = await run.start(runnerArgs(mode, { bin: prog.bin, ...(prog.pathDir ? { pathDir: prog.pathDir } : {}), ...(prog.home ? { home: prog.home } : {}) }), {
      line: (raw) => {
        if (g !== this.gen) return;
        const l = loginLine(raw);
        if (l) on(g, l);
      },
      exit: () => { if (g === this.gen) onExit(g); },
    });
    if (why === null) return g;
    if (this.gen === g) this.running = null;
    this.log(`the run did not start (${mode})`);
    return why;
  }

  // A status read or a sign-out: the first line that `want` takes, or null (no line in time, no run).
  private async once<T>(mode: "status" | "logout", want: (l: LoginLine) => T | undefined): Promise<T | null> {
    let done!: (v: T | null) => void;
    const result = new Promise<T | null>((r) => { done = r; });
    this.cut = () => done(null);
    const g = await this.runMode(mode, (_g, l) => { const v = want(l); if (v !== undefined) done(v); }, () => done(null));
    if (typeof g === "string") { this.cut = null; return null; }
    const t = setTimeout(() => done(null), this.d.statusMs ?? STATUS_MS);
    t.unref?.();
    const v = await result;
    clearTimeout(t);
    this.cut = null;
    if (this.gen === g) await this.endRun();
    return v;
  }

  private onLogin(g: number, l: LoginLine): void {
    if (g !== this.gen) return;
    if (l.state === "waiting") {
      if (this.st.state !== "starting") return;
      const url = codexLink(l.url);
      if (!url || !isDeviceCode(l.code)) { this.finish(g, "bad-link"); return; }
      const ms = this.d.linkMs ?? LINK_MS;
      this.set({ state: "waiting", url, code: l.code, expiresAt: (this.d.now ?? Date.now)() + ms });
      this.log("the sign-in link is on the page");
      this.arm(g, ms, "expired");
    } else if (l.state === "done") {
      this.clearTimer();
      this.known = { signedIn: true, models: codexModelList(null), at: (this.d.now ?? Date.now)() };
      this.set({ state: "done" });
      this.log("signed in");
      void this.step(() => this.endRunOf(g));
      this.d.onDone?.();
    } else if (l.state === "failed") {
      this.finish(g, l.reason === "refused" ? "refused" : l.reason === "not-saved" ? "not-saved" : "no-answer");
    }
  }

  private onLoginExit(g: number): void {
    if (this.st.state === "starting") this.finish(g, "no-answer");
    else if (this.st.state === "waiting") this.finish(g, "failed");
  }

  private finish(g: number, reason: CodexLoginReason): void {
    if (g !== this.gen) return;
    this.clearTimer();
    this.set({ state: "failed", reason });
    this.log(`ended: ${reason}`);
    void this.step(() => this.endRunOf(g));
  }

  private arm(g: number, ms: number, reason: CodexLoginReason): void {
    this.clearTimer();
    this.timer = setTimeout(() => { this.timer = null; this.finish(g, reason); }, ms);
    this.timer.unref?.();
  }

  // The run of generation g ends, with its folder (a newer run: nothing).
  private async endRunOf(g: number): Promise<void> {
    if (g === this.gen) await this.endRun();
  }

  private async endRun(): Promise<void> {
    this.gen++;
    this.clearTimer();
    const run = this.running;
    this.running = null;
    if (run) await run.end().catch(() => this.log("the end of the run failed"));
  }

  private settled(): Promise<CodexLoginState> {
    if (this.st.state !== "starting") return Promise.resolve(this.st);
    return new Promise((resolve) => {
      const done = () => { this.waiters = this.waiters.filter((w) => w !== done); resolve(this.st); };
      this.waiters.push(done);
    });
  }

  private set(next: CodexLoginState): void {
    this.st = next;
    if (next.state !== "starting") for (const w of [...this.waiters]) w();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // Never the code, the link or a line of the program.
  private log(what: string): void {
    (this.d.log ?? ((s: string) => console.warn(s)))(`[codex] ${what}`);
  }
}
