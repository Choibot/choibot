// server/agents/codexlogin.test.ts — the Codex sign-in of Settings (codexlogin.ts) with a made-up
// run of the turn runner: no program, no host, no network.
// rests on the docs, not on a real run (test C1-C8): the hosts of the link and the form of the code.
import { describe, it, expect, afterEach } from "vitest";
import { CodexLogin, LINK_MS, codexLink, isDeviceCode, loginLine, type CodexLoginDeps, type CodexSink } from "./codexlogin.js";
import { RUNNER_CODE } from "./runtimes/codex.js";

const URL_OK = "https://auth.openai.com/codex/device";
const CODE = "WXYZ-98765";
const flush = () => new Promise<void>((r) => setImmediate(r));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const line = (o: Record<string, unknown>) => JSON.stringify({ type: "login", ...o });

type Start = { args: string[]; sink: CodexSink };
function madeUpRun() {
  const r = {
    starts: [] as Start[], ends: 0, why: null as string | null,
    start: async (args: string[], sink: CodexSink) => { r.starts.push({ args, sink }); return r.why; },
    end: async () => { r.ends++; },
  };
  return r;
}

let open: CodexLogin[] = [];
afterEach(async () => {
  for (const l of open) await l.stop();
  open = [];
});

function rig(over: Partial<CodexLoginDeps> = {}) {
  const run = madeUpRun();
  const logs: string[] = [];
  const dones: number[] = [];
  let t = 1_000_000;
  const l = new CodexLogin({
    run: () => run, program: () => ({ bin: "/made-up/codex", pathDir: "/made-up/path" }),
    log: (s) => logs.push(s), now: () => t, onDone: () => dones.push(t), ...over,
  });
  open.push(l);
  const sink = () => run.starts.at(-1)!.sink;
  // The start, then the waiting line (after the run started, as the host gives it).
  const waiting = async (o: { fresh?: boolean; url?: unknown; code?: unknown } = {}) => {
    const p = l.start({ fresh: o.fresh });
    const n = run.starts.length;
    for (let i = 0; i < 20 && run.starts.length === n; i++) await flush();
    await flush();
    sink().line(line({ state: "waiting", url: "url" in o ? o.url : URL_OK, code: "code" in o ? o.code : CODE }));
    return p;
  };
  return { l, run, logs, dones, sink, waiting, tick: (ms: number) => { t += ms; }, now: () => t };
}
const noSecret = (logs: string[]) => {
  const all = logs.join("\n");
  expect(all).not.toContain(CODE);
  expect(all).not.toContain("openai.com");
  expect(all).not.toContain("chatgpt.com");
  for (const s of logs) expect(s.startsWith("[codex] ")).toBe(true);
};

describe("the link and the code", () => {
  it("codexLink: only https on the vendor's hosts, no port, no user, at most 2048 chars", () => {
    expect(codexLink(URL_OK)).toBe(URL_OK);
    expect(codexLink("https://chatgpt.com/device")).toBe("https://chatgpt.com/device");
    for (const bad of [
      "http://auth.openai.com/codex/device", "https://evil.example/device", "https://auth.openai.com.evil.example/x",
      "https://auth.openai.com:8443/x", "https://user:pw@auth.openai.com/x", "https://u@chatgpt.com/x", "javascript:alert(1)",
      `https://auth.openai.com/${"a".repeat(2048)}`, "not a link", 42, null, undefined,
    ]) expect(codexLink(bad)).toBeNull();
  });

  it("isDeviceCode and loginLine", () => {
    for (const ok of [CODE, "ABCD-1234", "ABCDE-12345"]) expect(isDeviceCode(ok)).toBe(true);
    for (const bad of ["abcd-1234", "ABC-1234", "ABCDEF-1234", "ABCD1234", " ABCD-1234", 1234, null]) expect(isDeviceCode(bad)).toBe(false);
    expect(loginLine(line({ state: "waiting", url: URL_OK }))).toEqual({ type: "login", state: "waiting", url: URL_OK });
    expect(loginLine(JSON.stringify({ type: "result" }))).toBeNull();
    expect(loginLine(JSON.stringify({ type: "login" }))).toBeNull();
    expect(loginLine("not json")).toBeNull();
    expect(loginLine("null")).toBeNull();
  });
});

describe("CodexLogin", () => {
  it("start: the login mode of the runner; the link and the code are shown; a second start gets the same sign-in; fresh starts a new one", async () => {
    const r = rig();
    const s = await r.waiting();
    expect(s).toEqual({ state: "waiting", url: URL_OK, code: CODE, expiresAt: r.now() + LINK_MS });
    expect(r.l.state()).toEqual(s);
    expect(r.l.busy()).toBe(true);
    const args = r.run.starts[0]!.args;
    expect(args.slice(0, 4)).toEqual(["-e", RUNNER_CODE, "--", "login"]);
    expect(JSON.parse(args[4]!)).toEqual({ bin: "/made-up/codex", pathDir: "/made-up/path" });
    expect(await r.l.start()).toBe(r.l.state());
    expect(r.run.starts).toHaveLength(1);
    // fresh: the old run ends, and its late lines are dropped.
    const old = r.sink();
    await r.waiting({ fresh: true, code: "ABCD-1234" });
    expect(r.run.ends).toBe(1);
    expect(r.run.starts).toHaveLength(2);
    expect(r.l.state()).toMatchObject({ state: "waiting", code: "ABCD-1234" });
    old.line(line({ state: "done" }));
    old.exit(0);
    expect(r.l.state()).toMatchObject({ state: "waiting", code: "ABCD-1234" });
    expect(r.logs).toEqual(["[codex] sign-in started", "[codex] the sign-in link is on the page", "[codex] sign-in started", "[codex] the sign-in link is on the page"]);
    noSecret(r.logs);
  });

  it("the program's home goes to the runner when the program gives one", async () => {
    const r = rig({ program: () => ({ bin: "/made-up/codex", pathDir: null, home: "/made-up/home" }) });
    await r.waiting();
    expect(JSON.parse(r.run.starts[0]!.args[4]!)).toEqual({ bin: "/made-up/codex", home: "/made-up/home" });
  });

  it("done: the state, onDone, the run ends; status is known (true) with no new run; clear gives idle", async () => {
    const r = rig();
    await r.waiting();
    r.sink().line(line({ state: "done" }));
    expect(r.l.state()).toEqual({ state: "done" });
    expect(r.dones).toHaveLength(1);
    await flush();
    expect(r.run.ends).toBe(1);
    expect(r.l.busy()).toBe(false);
    expect(await r.l.status()).toBe(true);
    expect(r.run.starts).toHaveLength(1);
    r.l.clear();
    expect(r.l.state()).toEqual({ state: "idle" });
    expect(r.logs).toContain("[codex] signed in");
    noSecret(r.logs);
  });

  it("bad-link: a foreign host, an http link, a port or a bad code ends the sign-in", async () => {
    for (const o of [{ url: "https://evil.example/device" }, { url: "http://auth.openai.com/codex/device" }, { url: "https://auth.openai.com:444/x" }, { code: "abc" }, { url: 7 }]) {
      const r = rig();
      expect(await r.waiting(o)).toEqual({ state: "failed", reason: "bad-link" });
      await flush();
      expect(r.run.ends).toBe(1);
      expect(r.logs).toContain("[codex] ended: bad-link");
      noSecret(r.logs);
    }
  });

  it("cancel: stop() gives idle at once and ends the run; a start that waits for its link gives idle", async () => {
    const r = rig();
    await r.waiting();
    const p = r.l.stop();
    expect(r.l.state()).toEqual({ state: "idle" });
    await p;
    expect(r.run.ends).toBe(1);
    expect(r.l.busy()).toBe(false);
    // A line of the stopped run is dropped.
    r.sink().line(line({ state: "done" }));
    expect(r.l.state()).toEqual({ state: "idle" });
    expect(r.dones).toEqual([]);

    const start = r.l.start();
    await flush();
    expect(r.l.state()).toEqual({ state: "starting" });
    await r.l.stop();
    expect(await start).toEqual({ state: "idle" });
    expect(r.run.ends).toBe(2);
  });

  it("the ends of the runner: not-saved, refused, another reason, and an exit before or after the link", async () => {
    const cases: Array<[Record<string, unknown> | "exit", string]> = [
      [{ state: "failed", reason: "not-saved" }, "not-saved"],
      [{ state: "failed", reason: "refused" }, "refused"],
      [{ state: "failed", reason: "no-code" }, "no-answer"],
      ["exit", "failed"],
    ];
    for (const [what, reason] of cases) {
      const r = rig();
      await r.waiting();
      if (what === "exit") r.sink().exit(1); else r.sink().line(line(what));
      expect(r.l.state()).toEqual({ state: "failed", reason });
      await flush();
      expect(r.run.ends).toBe(1);
      noSecret(r.logs);
    }
    // An exit with no link: no-answer.
    const r = rig();
    const p = r.l.start();
    for (let i = 0; i < 5; i++) await flush();
    r.sink().exit(1);
    expect(await p).toEqual({ state: "failed", reason: "no-answer" });
  });

  it("expired: no sign-in in linkMs; no-answer: no link in firstMs", async () => {
    const r = rig({ linkMs: 60 });
    await r.waiting();
    await sleep(150);
    expect(r.l.state()).toEqual({ state: "failed", reason: "expired" });
    expect(r.run.ends).toBe(1);
    expect(r.logs).toContain("[codex] ended: expired");

    const q = rig({ firstMs: 40 });
    expect(await q.l.start()).toEqual({ state: "failed", reason: "no-answer" });
    await flush();
    expect(q.run.ends).toBe(1);
  });

  it("the link waits linkMs, not firstMs, also when it comes before the start returns", async () => {
    const r = rig({ firstMs: 40, linkMs: 5_000 });
    r.run.start = async (args, sink) => {
      r.run.starts.push({ args, sink });
      sink.line(line({ state: "waiting", url: URL_OK, code: CODE }));
      return null;
    };
    expect(await r.l.start()).toMatchObject({ state: "waiting", code: CODE });
    await sleep(120);
    expect(r.l.state()).toMatchObject({ state: "waiting" });
  });

  it("a sign-out after a sign-in that ended well gives idle, not the old done", async () => {
    const r = rig();
    await r.waiting();
    r.sink().line(line({ state: "done" }));
    for (let i = 0; i < 5; i++) await flush();
    expect(r.l.state()).toEqual({ state: "done" });
    const p = r.l.signOut();
    for (let i = 0; i < 5; i++) await flush();
    r.sink().line(line({ state: "signed-out", signedOut: true }));
    expect(await p).toBe(true);
    expect(r.l.state()).toEqual({ state: "idle" });
  });

  it("the link waits linkMs, not firstMs, when it comes after the start", async () => {
    const r = rig({ firstMs: 40, linkMs: 5_000 });
    await r.waiting();
    await sleep(120);
    expect(r.l.state()).toMatchObject({ state: "waiting" });
  });

  it("no host gives off; no program gives no-codex; a run that does not start gives no-answer", async () => {
    const off = rig({ run: () => null });
    expect(await off.l.start()).toEqual({ state: "failed", reason: "off" });
    expect(await off.l.status()).toBeNull();
    const none = rig({ program: () => null });
    expect(await none.l.start()).toEqual({ state: "failed", reason: "no-codex" });
    const refused = rig();
    refused.run.why = "the host refused";
    expect(await refused.l.start()).toEqual({ state: "failed", reason: "no-answer" });
    expect(refused.l.busy()).toBe(false);
    expect(refused.logs).toEqual(["[codex] the run did not start (login)"]);
  });

  it("status: the status mode; the answer is kept 60 s; reads at the same time share one run; no answer gives null", async () => {
    const r = rig({ statusMs: 200 });
    const a = r.l.status();
    const b = r.l.status();
    for (let i = 0; i < 5; i++) await flush();
    expect(r.run.starts).toHaveLength(1);
    expect(r.run.starts[0]!.args[3]).toBe("status");
    r.sink().line(line({ state: "status", signedIn: false }));
    expect(await a).toBe(false);
    expect(await b).toBe(false);
    expect(r.run.ends).toBe(1);
    r.tick(59_000);
    expect(await r.l.status()).toBe(false);
    expect(r.run.starts).toHaveLength(1);
    r.tick(2_000);
    const c = r.l.status();
    for (let i = 0; i < 5; i++) await flush();
    expect(r.run.starts).toHaveLength(2);
    r.sink().line(line({ state: "status", signedIn: true }));
    expect(await c).toBe(true);
    // No answer in statusMs: null, the run ends, nothing is kept.
    r.tick(61_000);
    expect(await r.l.status()).toBeNull();
    expect(r.run.ends).toBe(3);
    expect(r.l.busy()).toBe(false);
  });

  it("models: \"default\" and the ids of the status line; a bad id or a bad list gives only \"default\"", async () => {
    const r = rig({ statusMs: 200 });
    expect(r.l.models()).toEqual(["default"]);
    const a = r.l.status();
    for (let i = 0; i < 5; i++) await flush();
    // The ids of the real models_cache.json of 2026-12-10 that the plan lists, as the runner sends them.
    r.sink().line(line({ state: "status", signedIn: true, models: ["gpt-6-luna", "gpt-5.6-luna", "default", "gpt-6-luna", "bad id", 7] }));
    expect(await a).toBe(true);
    expect(r.l.models()).toEqual(["default", "gpt-6-luna", "gpt-5.6-luna"]);
    r.tick(61_000);
    const b = r.l.status();
    for (let i = 0; i < 5; i++) await flush();
    r.sink().line(line({ state: "status", signedIn: true, models: "gpt-6-luna" }));
    expect(await b).toBe(true);
    expect(r.l.models()).toEqual(["default"]);
    r.tick(61_000);
    const c = r.l.status();
    for (let i = 0; i < 5; i++) await flush();
    r.sink().line(line({ state: "status", signedIn: true, models: Array.from({ length: 40 }, (_, i) => `m-${i}`) }));
    await c;
    expect(r.l.models()).toHaveLength(33);
  });

  it("status during a sign-in: the last known answer, with no new run", async () => {
    const r = rig();
    await r.waiting();
    expect(await r.l.status()).toBeNull();
    expect(r.run.starts).toHaveLength(1);
  });

  it("signOut: the logout mode; a sign-in that waits ends first; the status is false after it", async () => {
    const r = rig();
    await r.waiting();
    const p = r.l.signOut();
    for (let i = 0; i < 5; i++) await flush();
    expect(r.run.ends).toBe(1);
    expect(r.l.state()).toEqual({ state: "idle" });
    expect(r.run.starts.at(-1)!.args[3]).toBe("logout");
    r.sink().line(line({ state: "signed-out", signedOut: true }));
    expect(await p).toBe(true);
    expect(await r.l.status()).toBe(false);
    expect(r.run.starts).toHaveLength(2);
    expect(r.logs.at(-1)).toBe("[codex] signed out");

    const q = rig();
    const p2 = q.l.signOut();
    for (let i = 0; i < 5; i++) await flush();
    q.sink().line(line({ state: "signed-out", signedOut: false }));
    expect(await p2).toBe(false);
    expect(q.logs.at(-1)).toBe("[codex] the sign-out did not end the sign-in");
    noSecret([...r.logs, ...q.logs]);
  });
});
