// The hold of a Claude agent with no sign-in (one sign-in mode, piece S): the kept token status,
// the account of an agent, the sign line of the helper and the start after a hold.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "./store.js";
import type { TokenAccount } from "./onesignin.js";
import { NO_SIGN_IN_LINES, noSignInLine } from "./loginwords.mjs";
import { ClaudeHold, STATUS_KEEP_MS, UNKNOWN_KEEP_MS, accountOfAgent, holdStarter } from "./claudehold.js";

const SELF = process.getuid?.() ?? 1000;
// Strong protection with the second account (chiefaccount.ts runsAsChief).
const ON = {
  CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: String(SELF + 1),
  CHIEF_PERSISTENT_UID: String(SELF + 2), AGENT_CLAUDE_CONFIG_DIR: "/home/agent/.claude", AGENT_CHIEF_CLAUDE_CONFIG_DIR: "/home/chief/.claude",
  AGENT_CHIEF_DTACH_DIR: "/run/dtach-chief", AGENT_DTACH_DIR: "/run/dtach",
};
const stub = (env: Record<string, string>) => { for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v); };
const WORKER = "0b9c5a4e-7f1d-4c2a-9e3b-1d2c3b4a5f6e";
const flush = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

// A status reader that counts its calls and answers what `answer` says now.
function reader(answer: () => boolean | null | Promise<boolean | null>) {
  const calls: TokenAccount[] = [];
  return { calls, status: async (a: TokenAccount) => { calls.push(a); return answer(); } };
}

describe("ClaudeHold", () => {
  it("claudehold: an answer is kept 60 s, no answer 5 s", async () => {
    expect(STATUS_KEEP_MS).toBe(60_000);
    expect(UNKNOWN_KEEP_MS).toBe(5_000);
    let t = 1_000;
    let answer: boolean | null = true;
    const r = reader(() => answer);
    const hold = new ClaudeHold({ status: r.status, now: () => t });
    expect(await hold.tokenSet("agent")).toBe(true);
    t += STATUS_KEEP_MS - 1;
    answer = false;
    expect(await hold.tokenSet("agent")).toBe(true); // kept
    expect(r.calls).toEqual(["agent"]);
    t += 1;
    expect(await hold.tokenSet("agent")).toBe(false); // read again
    expect(await hold.signedOut("agent")).toBe(true);
    expect(r.calls).toEqual(["agent", "agent"]);

    // No answer: kept 5 s only.
    answer = null;
    t += STATUS_KEEP_MS;
    expect(await hold.signedOut("agent")).toBe(false);
    t += UNKNOWN_KEEP_MS - 1;
    answer = true;
    expect(await hold.tokenSet("agent")).toBe(false); // the kept "no answer"
    expect(r.calls).toHaveLength(3);
    t += 1;
    expect(await hold.tokenSet("agent")).toBe(true);
    expect(r.calls).toHaveLength(4);
  });

  it("claudehold: no answer is neither set nor signed out", async () => {
    const hold = new ClaudeHold({ status: async () => null });
    expect(await hold.tokenSet("chief")).toBe(false);
    expect(await hold.signedOut("chief")).toBe(false);
    // A read that fails is no answer too.
    const failing = new ClaudeHold({ status: async () => { throw new Error("helper"); } });
    expect(await failing.tokenSet("agent")).toBe(false);
    expect(await failing.signedOut("agent")).toBe(false);
    const thrown = new ClaudeHold({ status: () => { throw new Error("sync"); } });
    expect(await thrown.signedOut("agent")).toBe(false);
  });

  it("claudehold: set and none are known answers, each account has its own", async () => {
    const r = reader(() => true);
    const hold = new ClaudeHold({ status: async (a) => { r.calls.push(a); return a === "chief"; } });
    expect(await hold.tokenSet("chief")).toBe(true);
    expect(await hold.signedOut("chief")).toBe(false);
    expect(await hold.tokenSet("agent")).toBe(false);
    expect(await hold.signedOut("agent")).toBe(true);
    expect(r.calls).toEqual(["chief", "agent"]);
  });

  it("claudehold: forget drops what is kept; two reads at once make one call", async () => {
    let answer: boolean | null = false;
    const r = reader(() => answer);
    const hold = new ClaudeHold({ status: r.status });
    expect(await Promise.all([hold.signedOut("agent"), hold.signedOut("agent")])).toEqual([true, true]);
    expect(r.calls).toHaveLength(1);
    answer = true;
    hold.forget();
    expect(await hold.tokenSet("agent")).toBe(true);
    expect(r.calls).toHaveLength(2);
  });

  it("claudehold: a read that started before forget is not kept", async () => {
    let release!: (v: boolean | null) => void;
    let calls = 0;
    const hold = new ClaudeHold({
      status: () => { calls++; return calls === 1 ? new Promise((res) => { release = res; }) : Promise.resolve(true); },
    });
    const old = hold.tokenSet("agent");
    await flush();
    hold.forget();
    // A read after forget does not wait for the old one, and gets a new answer.
    expect(await hold.tokenSet("agent")).toBe(true);
    release(false);
    expect(await old).toBe(false);
    expect(await hold.tokenSet("agent")).toBe(true); // the old "none" was not kept
    expect(calls).toBe(2);
  });
});

describe("accountOfAgent", () => {
  it("a persistent id of the second account is chief; a worker is agent", () => {
    stub(ON);
    expect(accountOfAgent("lead-app")).toBe("chief");
    expect(accountOfAgent("fleet-master")).toBe("chief");
    expect(accountOfAgent("coordinator")).toBe("chief");
    expect(accountOfAgent(WORKER)).toBe("agent");
  });

  it("with no second account, every agent is agent", () => {
    stub({ ...ON, CHIEF_PERSISTENT_UID: "" });
    expect(accountOfAgent("lead-app")).toBe("agent");
  });
});

describe("noSignInLine", () => {
  it("the two lines, verbatim", () => {
    expect(NO_SIGN_IN_LINES).toEqual(["no Claude sign-in for this account", "the Claude sign-in of this account cannot be read"]);
  });

  it("noSignInLine: both lines, with a colour code and the helper prefix", () => {
    for (const line of NO_SIGN_IN_LINES) {
      expect(noSignInLine(line)).toBe(true);
      expect(noSignInLine(`choibot-agent-exec: ${line}`)).toBe(true);
      expect(noSignInLine(`\x1b[31mchoibot-agent-exec: ${line}\x1b[0m`)).toBe(true);
      expect(noSignInLine(`\x1b[1;31m${line}\x1b[K`)).toBe(true);
      expect(noSignInLine(`  ${line}  `)).toBe(true);
      // Any line of the tail, with any line end; dtach's last line after it.
      expect(noSignInLine(`Starting...\r\nchoibot-agent-exec: ${line}\r\n\r\n[EOF - dtach terminating]\r\n`)).toBe(true);
      expect(noSignInLine(`a\n${line}\nb`)).toBe(true);
      expect(noSignInLine(`a\r${line}\rb`)).toBe(true);
    }
  });

  it("a line inside other text is not the sign", () => {
    expect(noSignInLine("echo no Claude sign-in for this account now")).toBe(false);
    expect(noSignInLine("$ echo no Claude sign-in for this account")).toBe(false);
    expect(noSignInLine("no Claude sign-in for this account.")).toBe(false);
    expect(noSignInLine("other-tool: no Claude sign-in for this account")).toBe(false);
    expect(noSignInLine("choibot-agent-exec: choibot-agent-exec: no Claude sign-in for this account")).toBe(false);
    expect(noSignInLine("No Claude sign-in for this account")).toBe(false);
    expect(noSignInLine("choibot-agent-exec: ")).toBe(false);
    expect(noSignInLine("")).toBe(false);
    expect(noSignInLine("Not logged in · Please run /login")).toBe(false);
  });
});

describe("holdStarter (onHold)", () => {
  // starts: the ids that mayStart was asked for. started: the ids that start() got.
  function deps(rec: AgentRecord | null | (() => Promise<AgentRecord | null>), o: { may?: boolean; now?: () => number } = {}) {
    const order: string[] = [];
    const gets: string[] = [];
    const starts: string[] = [];
    const started: string[] = [];
    const held: string[] = [];
    const d = {
      hold: { forget: () => { order.push("forget"); } },
      chiefWait: {
        mayStart: async (id: string) => { order.push("mayStart"); starts.push(id); return o.may ?? false; },
        hold: (id: string) => { order.push("hold"); held.push(id); },
      },
      get: async (id: string) => { gets.push(id); return typeof rec === "function" ? rec() : rec; },
      start: async (id: string) => { order.push("start"); started.push(id); },
      ...(o.now ? { now: o.now } : {}),
    };
    return { d, order, gets, starts, started, held };
  }
  const lead = (extra: Partial<AgentRecord> = {}): AgentRecord => ({ id: "lead-app", kind: "lead", status: "done", ...extra } as AgentRecord);

  it("onHold: a removed lead is not started", async () => {
    stub(ON);
    const t = deps(lead({ removedAt: 5 }));
    holdStarter(t.d)("lead-app");
    await flush();
    expect(t.order).toEqual(["forget"]);
    expect(t.gets).toEqual(["lead-app"]);
    expect(t.starts).toEqual([]);
  });

  it("a closed lead, or one with no record, is not started either", async () => {
    stub(ON);
    for (const rec of [lead({ closedAt: 5 }), null]) {
      const t = deps(rec);
      holdStarter(t.d)("lead-app");
      await flush();
      expect(t.order).toEqual(["forget"]);
      expect(t.starts).toEqual([]);
    }
  });

  it("a lead that is there waits in ChiefWait (after the status is dropped)", async () => {
    stub(ON);
    const t = deps(lead());
    holdStarter(t.d)("lead-app");
    await flush();
    expect(t.order).toEqual(["forget", "mayStart"]);
    expect(t.starts).toEqual(["lead-app"]);
  });

  it("onHold: the token is back before the hold → one start", async () => {
    stub(ON);
    const t = deps(lead(), { may: true });
    holdStarter(t.d)("lead-app");
    await flush();
    expect(t.order).toEqual(["forget", "mayStart", "start"]);
    expect(t.started).toEqual(["lead-app"]);
    expect(t.held).toEqual([]);
  });

  it("onHold: a second 78 soon after that start waits, no second start", async () => {
    stub(ON);
    let now = 1_000;
    const t = deps(lead(), { may: true, now: () => now });
    const onHold = holdStarter(t.d);
    onHold("lead-app");
    await flush();
    now += STATUS_KEEP_MS - 1;
    onHold("lead-app"); // the token file is there, but its launch still finds none
    await flush();
    expect(t.started).toEqual(["lead-app"]);
    expect(t.starts).toEqual(["lead-app"]); // no second status read
    expect(t.held).toEqual(["lead-app"]);
    expect(t.order).toEqual(["forget", "mayStart", "start", "forget", "hold"]);
    // Another lead is its own case; after the time, a start may come again.
    onHold("lead-web");
    await flush();
    expect(t.started).toEqual(["lead-app", "lead-web"]);
    now += 1;
    onHold("lead-app");
    await flush();
    expect(t.started).toEqual(["lead-app", "lead-web", "lead-app"]);
    expect(t.held).toEqual(["lead-app"]);
  });

  it("onHold: two 78s of one lead at the same time → one start, the other waits", async () => {
    stub(ON);
    let open: (v: boolean) => void = () => {};
    const t = deps(lead(), { now: () => 1_000 });
    t.d.chiefWait.mayStart = async (id: string) => { t.order.push("mayStart"); t.starts.push(id); return new Promise<boolean>((r) => { open = r; }); };
    const onHold = holdStarter(t.d);
    onHold("lead-app");
    onHold("lead-app"); // the second exit comes while the first one asks mayStart
    await flush();
    open(true);
    await flush();
    expect(t.started).toEqual(["lead-app"]);
    expect(t.starts).toEqual(["lead-app"]);
    expect(t.held).toEqual(["lead-app"]);
  });

  it("onHold: no start after mayStart (no, or a throw) keeps no start time", async () => {
    stub(ON);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let may: boolean | Error = false;
      const t = deps(lead(), { now: () => 1_000 });
      t.d.chiefWait.mayStart = async (id: string) => { t.starts.push(id); if (may instanceof Error) throw may; return may; };
      const onHold = holdStarter(t.d);
      for (const v of [false, new Error("wait"), true]) {
        may = v;
        onHold("lead-app");
        await flush();
      }
      // Each hold asked mayStart (no start time was kept), and only the last one started.
      expect(t.starts).toEqual(["lead-app", "lead-app", "lead-app"]);
      expect(t.started).toEqual(["lead-app"]);
      expect(t.held).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it("a removed lead soon after a start is neither held nor started", async () => {
    stub(ON);
    let rec: AgentRecord = lead();
    const t = deps(() => Promise.resolve(rec), { may: true, now: () => 5 });
    const onHold = holdStarter(t.d);
    onHold("lead-app");
    await flush();
    rec = lead({ removedAt: 6 });
    onHold("lead-app");
    await flush();
    expect(t.started).toEqual(["lead-app"]);
    expect(t.held).toEqual([]);
  });

  it("a worker: only the status is dropped (its record waits for the sign-in)", async () => {
    stub(ON);
    const t = deps({ id: WORKER, status: "done" } as AgentRecord);
    holdStarter(t.d)(WORKER);
    await flush();
    expect(t.order).toEqual(["forget"]);
    expect(t.starts).toEqual([]);
    expect(t.started).toEqual([]);
  });

  it("never throws and leaves no unhandled rejection: a failed read, a failed forget", async () => {
    stub(ON);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const t = deps(async () => { throw new Error("disk"); });
      expect(() => holdStarter(t.d)("lead-app")).not.toThrow();
      const bad = deps(lead());
      bad.d.hold.forget = () => { throw new Error("forget"); };
      bad.d.chiefWait.mayStart = async () => { throw new Error("wait"); };
      expect(() => holdStarter(bad.d)("lead-app")).not.toThrow();
      const failStart = deps(lead(), { may: true });
      failStart.d.start = async () => { throw new Error("spawn"); };
      expect(() => holdStarter(failStart.d)("lead-app")).not.toThrow();
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
      expect(t.starts).toEqual([]);
      expect(warn.mock.calls.map((c) => `${String(c[0])} ${String(c[1])}`).sort()).toEqual([
        "[hold] lead-app: the start after the sign-in failed: disk",
        "[hold] lead-app: the start after the sign-in failed: spawn",
        "[hold] lead-app: the start after the sign-in failed: wait",
        "[hold] lead-app: the status could not be dropped: forget",
      ]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
