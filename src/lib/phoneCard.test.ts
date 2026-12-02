// src/lib/phoneCard.test.ts — the card of "Add your phone": when it asks for a code, when it
// shows the account site's frame, when it makes a new picture, and when it goes to the account page.
import { describe, expect, it } from "vitest";
import {
  acceptMessage, FRAME_HEIGHT, frameSrc, MAX_PICTURES, newCard, nextCard, PASSKEY_MS, READY_MS, wayB,
  type CardAct, type CardEvent, type CardState,
} from "./phoneCard";

const ACCOUNT = "https://app.example.test/";
const ORIGIN = "https://app.example.test";

// Every event in order: the last state and the acts of all steps.
function run(s: CardState, ...events: CardEvent[]): { s: CardState; act: CardAct[] } {
  const act: CardAct[] = [];
  for (const e of events) {
    const r = nextCard(s, e);
    s = r.s;
    act.push(...r.act);
  }
  return { s, act };
}
const minted = (account: string | null = ACCOUNT): CardEvent => ({ kind: "minted", code: "ABCD-EFGH", ttlMs: 300_000, account });
const msg = (step: "ready" | "opened" | "approved" | "expired" | "page"): CardEvent => ({ kind: "message", step });
const ended = (why: string): CardEvent => ({ kind: "message", step: "ended", why });
// A card of a hosted console with its frame mounted, before "ready".
const mounted = (): CardState => run(newCard(false), { kind: "open" }, minted()).s;
// The same, after "ready": the picture shows.
const shown = (): CardState => run(mounted(), msg("ready")).s;

describe("the numbers of the contract", () => {
  it("has the wait for the frame, the pictures of one set and the heights of the frame", () => {
    expect(READY_MS).toBe(4000);
    expect(MAX_PICTURES).toBe(3);
    expect(FRAME_HEIGHT).toEqual({ picture: 300, digits: 133, finish: 33 });
    expect(PASSKEY_MS).toBe(600_000);
  });
});

describe("when the card asks for a code and mounts a frame", () => {
  it("a hidden tab mints no code and mounts no frame", () => {
    const r = run(newCard(true), { kind: "open" });
    expect(r.act).toEqual([]);
    expect(r.s).toMatchObject({ at: "wait", open: true, frame: false, pictures: 0, code: null });
    // The tab shows: one code, then one frame.
    const v = nextCard(r.s, { kind: "visible" });
    expect(v.act).toEqual(["mint"]);
    const m = nextCard(v.s, minted());
    expect(m.act).toEqual(["mountFrame", "startReadyTimer"]);
    expect(m.s).toMatchObject({ at: "wait", frame: true, pictures: 1, code: "ABCD-EFGH", account: ACCOUNT });
  });

  it("a closed step mints no code", () => {
    const s = newCard(false);
    expect(s.open).toBe(false);
    for (const e of [{ kind: "visible" }, { kind: "hidden" }, { kind: "showNew" }, { kind: "codeEnd" }, { kind: "readyTimeout" }, msg("expired")] as CardEvent[]) {
      expect(nextCard(s, e).act, e.kind).toEqual([]);
    }
    expect(run(s, { kind: "hidden" }, { kind: "visible" }).act).toEqual([]);
    // The press opens it: one code.
    expect(nextCard(s, { kind: "open" }).act).toEqual(["mint"]);
  });

  it("an open and visible card asks for one code only", () => {
    const r = run(newCard(false), { kind: "open" }, { kind: "open" }, { kind: "hidden" }, { kind: "visible" });
    expect(r.act).toEqual(["mint"]);
  });

  it("the tab hides while the code is made: the frame mounts when the tab shows", () => {
    const r = run(newCard(false), { kind: "open" }, { kind: "hidden" }, minted());
    expect(r.act).toEqual(["mint"]);
    // The picture counts when its frame mounts, not before.
    expect(r.s).toMatchObject({ at: "wait", frame: false, code: "ABCD-EFGH", pictures: 0 });
    const v = nextCard(r.s, { kind: "visible" });
    expect(v.act).toEqual(["mountFrame", "startReadyTimer"]);
    expect(v.s).toMatchObject({ frame: true, pictures: 1 });
  });

  it("a console with no account address draws its own picture: no frame and no timer", () => {
    const r = run(newCard(false), { kind: "open" }, minted(null));
    expect(r.act).toEqual(["mint"]);
    expect(r.s).toMatchObject({ at: "picture", frame: false, account: null, code: "ABCD-EFGH", pictures: 1 });
    // No frame: a frame message and the frame's timer do nothing.
    expect(run(r.s, { kind: "readyTimeout" }, msg("page"), msg("expired")).act).toEqual([]);
  });

  it("a code that could not be made stops the card at the press", () => {
    const r = run(newCard(false), { kind: "open" }, { kind: "mintFailed" });
    // No new code came: the card asks to cancel, so that no code stays good with no picture.
    expect(r.act).toEqual(["mint", "cancelCode"]);
    expect(r.s).toMatchObject({ at: "again", why: "no-code", code: null, frame: false, minting: false });
    expect(nextCard(r.s, { kind: "showNew" }).act).toEqual(["mint"]);
    // No request was on its way: nothing to do.
    expect(nextCard(r.s, { kind: "mintFailed" })).toEqual({ s: r.s, act: [] });
  });

  it("a new code that could not be made after a wrong number: the old code is cancelled", () => {
    const r = run(shown(), msg("opened"), ended("wrong-number"), { kind: "mintFailed" });
    expect(r.act).toEqual(["mint", "cancelCode"]);
    expect(r.s).toMatchObject({ at: "again", why: "no-code", code: null });
    // The same when the step closed before the answer.
    const closed = run(shown(), msg("opened"), ended("not-mine"), { kind: "close" }, { kind: "mintFailed" });
    expect(closed.act).toEqual(["mint", "cancelCode"]);
    expect(closed.s).toMatchObject({ open: false, minting: false });
  });
});

describe("the steps that the frame says", () => {
  it("ready shows the picture and stops the timer; opened and approved change the step", () => {
    const ready = nextCard(mounted(), msg("ready"));
    expect(ready.act).toEqual(["stopReadyTimer"]);
    expect(ready.s.at).toBe("picture");
    const opened = nextCard(ready.s, msg("opened"));
    expect(opened).toMatchObject({ s: { at: "digits" }, act: [] });
    const approved = nextCard(opened.s, msg("approved"));
    expect(approved).toMatchObject({ s: { at: "finish" }, act: [] });
    expect(approved.s.key).toBe(ready.s.key);
  });

  it("a stopped request ends the picture: a press makes the next one", () => {
    const r = nextCard(shown(), ended("stopped"));
    expect(r.act).toEqual(["cancelCode"]);
    expect(r.s).toMatchObject({ at: "again", why: "stopped", frame: false, code: null });
    const again = nextCard(r.s, { kind: "showNew" });
    expect(again.act).toEqual(["mint"]);
    expect(again.s).toMatchObject({ at: "wait", pictures: 0, why: null });
  });
});

describe("a new picture by itself", () => {
  it("renewal waits while hidden and starts when visible", () => {
    const r = run(shown(), { kind: "hidden" }, msg("expired"));
    expect(r.act).toEqual([]);
    expect(r.s).toMatchObject({ at: "wait", frame: false, pictures: 1 });
    // A second cause while hidden asks for nothing more.
    expect(nextCard(r.s, { kind: "codeEnd" }).act).toEqual([]);
    const v = nextCard(r.s, { kind: "visible" });
    expect(v.act).toEqual(["mint"]);
    const m = nextCard(v.s, minted());
    expect(m.act).toEqual(["mountFrame", "startReadyTimer"]);
    expect(m.s).toMatchObject({ pictures: 2, frame: true });
    expect(m.s.key).not.toBe(r.s.key);
  });

  it("a mounted frame stays while hidden", () => {
    const before = shown();
    const r = nextCard(before, { kind: "hidden" });
    expect(r.act).toEqual([]);
    expect(r.s).toMatchObject({ at: "picture", frame: true, key: before.key, code: before.code, hidden: true });
    // The phone goes on while the tab is hidden: the steps come in, and the frame is the same one.
    const on = run(r.s, msg("opened"), msg("approved"), { kind: "visible" });
    expect(on.act).toEqual([]);
    expect(on.s).toMatchObject({ at: "finish", frame: true, key: before.key });
  });

  it("the code's time ends before the phone opened the picture: a new picture", () => {
    for (const s of [mounted(), shown(), run(newCard(false), { kind: "open" }, minted(null)).s]) {
      const r = nextCard(s, { kind: "codeEnd" });
      expect(r.act.filter((a) => a !== "stopReadyTimer")).toEqual(["mint"]);
      expect(r.s).toMatchObject({ at: "wait", frame: false, code: null });
    }
    // After "opened" the frame says the end itself.
    const opened = run(shown(), msg("opened")).s;
    expect(nextCard(opened, { kind: "codeEnd" })).toEqual({ s: opened, act: [] });
    const approved = run(opened, msg("approved")).s;
    expect(nextCard(approved, { kind: "codeEnd" })).toEqual({ s: approved, act: [] });
  });

  it("the 4th picture needs a press", () => {
    let s = shown();
    const acts: CardAct[] = [];
    for (let n = 2; n <= MAX_PICTURES; n++) {
      const r = run(s, msg("expired"), minted(), msg("ready"));
      acts.push(...r.act);
      s = r.s;
      expect(s).toMatchObject({ at: "picture", pictures: n });
    }
    expect(acts.filter((a) => a === "mint")).toHaveLength(MAX_PICTURES - 1);
    // The 3rd picture ends: no code by itself.
    const end = nextCard(s, msg("expired"));
    expect(end.act).toEqual([]);
    expect(end.s).toMatchObject({ at: "again", frame: false, code: null, pictures: MAX_PICTURES });
    expect(run(end.s, { kind: "codeEnd" }, { kind: "hidden" }, { kind: "visible" }, { kind: "readyTimeout" }).act).toEqual([]);
    // The press starts a new set of 3.
    const press = run(end.s, { kind: "showNew" }, minted());
    expect(press.act).toEqual(["mint", "mountFrame", "startReadyTimer"]);
    expect(press.s).toMatchObject({ at: "wait", pictures: 1, frame: true });
  });

  it("the same limit holds for the picture that the console draws", () => {
    let s = run(newCard(false), { kind: "open" }, minted(null)).s;
    for (let n = 2; n <= MAX_PICTURES; n++) s = run(s, { kind: "codeEnd" }, minted(null)).s;
    expect(s).toMatchObject({ at: "picture", pictures: MAX_PICTURES });
    expect(nextCard(s, { kind: "codeEnd" })).toMatchObject({ s: { at: "again" }, act: [] });
  });

  it("a wrong number or not-mine gives a new picture that counts in the 3", () => {
    for (const why of ["wrong-number", "not-mine"]) {
      const opened = run(shown(), msg("opened")).s;
      const r = nextCard(opened, ended(why));
      expect(r.act, why).toEqual(["mint"]);
      expect(r.s, why).toMatchObject({ at: "wait", why, frame: false });
      const next = run(r.s, minted(), msg("ready")).s;
      // The line of the wrong number stays with the new picture.
      expect(next, why).toMatchObject({ at: "picture", pictures: 2, why });
    }
    // 3 pictures, each with a wrong number: the 3rd one ends the set, and its code is cancelled.
    let s = shown();
    s = run(s, ended("wrong-number"), minted(), msg("ready")).s;
    s = run(s, ended("not-mine"), minted(), msg("ready")).s;
    expect(s.pictures).toBe(3);
    const end = nextCard(s, ended("wrong-number"));
    expect(end.act).toEqual(["cancelCode"]);
    expect(end.s).toMatchObject({ at: "again", why: "wrong-number", code: null });
  });

  it("a code that ends before its frame mounts is not one of the 3", () => {
    const two = run(shown(), msg("expired"), minted(), msg("ready")).s;
    expect(two.pictures).toBe(2);
    // The next code comes while the tab is hidden, and its time ends there.
    const r = run(two, msg("expired"), { kind: "hidden" }, minted(), { kind: "codeEnd" });
    expect(r.act).toEqual(["mint"]);
    expect(r.s).toMatchObject({ at: "wait", pictures: 2, owed: "picture", code: null });
    // The tab shows: the 3rd picture comes by itself.
    const v = run(r.s, { kind: "visible" }, minted());
    expect(v.act).toEqual(["mint", "mountFrame", "startReadyTimer"]);
    expect(v.s).toMatchObject({ frame: true, pictures: 3 });
  });

  it("a wrong number while hidden cancels the code and waits with the new picture", () => {
    const r = run(shown(), { kind: "hidden" }, ended("wrong-number"));
    expect(r.act).toEqual(["cancelCode"]);
    expect(r.s).toMatchObject({ at: "wait", code: null, frame: false });
    expect(nextCard(r.s, { kind: "visible" }).act).toEqual(["mint"]);
  });
});

describe("the way through the account page (B)", () => {
  it("no ready in 4 s goes to B", () => {
    const r = nextCard(mounted(), { kind: "readyTimeout" });
    expect(r.act).toEqual(["goB"]);
    expect(r.s).toMatchObject({ at: "b", frame: false, code: "ABCD-EFGH", account: ACCOUNT });
    // After "ready" the timer's end changes nothing.
    const ready = shown();
    expect(nextCard(ready, { kind: "readyTimeout" })).toEqual({ s: ready, act: [] });
    // The frame says that it cannot do the step: B at once.
    expect(nextCard(shown(), msg("page"))).toMatchObject({ s: { at: "b", frame: false }, act: ["goB"] });
    expect(nextCard(mounted(), msg("page")).act).toEqual(["stopReadyTimer", "goB"]);
  });

  it("the B timer waits while hidden", () => {
    const hidden = run(mounted(), { kind: "hidden" }, { kind: "readyTimeout" });
    expect(hidden.act).toEqual([]);
    expect(hidden.s).toMatchObject({ at: "wait", frame: true });
    // Visible again and still no "ready": B.
    const b = nextCard(hidden.s, { kind: "visible" });
    expect(b.act).toEqual(["goB"]);
    expect(b.s.at).toBe("b");
    // "ready" came while hidden: no B when the tab shows.
    const late = run(hidden.s, msg("ready"), { kind: "visible" });
    expect(late.act).toEqual([]);
    expect(late.s).toMatchObject({ at: "picture", frame: true });
    // "page" while hidden: B when the tab shows, not before.
    const page = run(shown(), { kind: "hidden" }, msg("page"));
    expect(page.act).toEqual([]);
    expect(nextCard(page.s, { kind: "visible" })).toMatchObject({ s: { at: "b" }, act: ["goB"] });
  });

  it("close stops timers and asks to cancel", () => {
    const r = nextCard(mounted(), { kind: "close" });
    expect(r.act).toEqual(["stopReadyTimer", "cancelCode"]);
    expect(r.s).toMatchObject({ open: false, frame: false, code: null, pictures: 0 });
    // Nothing is left that could start a request or leave the page.
    expect(run(r.s, { kind: "readyTimeout" }, { kind: "codeEnd" }, msg("expired"), msg("page"), { kind: "hidden" }, { kind: "visible" }).act).toEqual([]);
    // With the picture on the page: no timer runs, the code is cancelled.
    expect(nextCard(shown(), { kind: "close" }).act).toEqual(["cancelCode"]);
    // A new picture was owed (hidden): the close drops it.
    const owed = run(shown(), { kind: "hidden" }, msg("expired"), { kind: "close" });
    expect(run(owed.s, { kind: "visible" }).act).toEqual([]);
    // The B decision was owed (hidden): the close drops it and cancels the code.
    const owedB = run(mounted(), { kind: "hidden" }, { kind: "readyTimeout" }, { kind: "close" });
    expect(owedB.act).toEqual(["cancelCode"]);
    expect(nextCard(owedB.s, { kind: "visible" }).act).toEqual([]);
    // No code is open: nothing to cancel.
    expect(nextCard(nextCard(shown(), ended("stopped")).s, { kind: "close" }).act).toEqual([]);
  });

  it("the frame says nothing after the phone opened the picture: the picture stops and the code is cancelled", () => {
    const opened = run(shown(), msg("opened")).s;
    const r = nextCard(opened, { kind: "openedTimeout" });
    expect(r.act).toEqual(["cancelCode"]);
    expect(r.s).toMatchObject({ at: "again", open: true, frame: false, ready: false, opened: false, code: null, owed: null, why: "stopped" });
    // A second end, a picture the phone did not open, a closed card: nothing.
    expect(nextCard(r.s, { kind: "openedTimeout" }).act).toEqual([]);
    expect(nextCard(shown(), { kind: "openedTimeout" }).act).toEqual([]);
    expect(nextCard(nextCard(opened, { kind: "close" }).s, { kind: "openedTimeout" }).act).toEqual([]);
    // The phone is in: the end stays.
    const added = nextCard(opened, { kind: "added" }).s;
    expect(nextCard(added, { kind: "openedTimeout" }).s).toBe(added);
  });

  it("a code that comes after the close is cancelled, and a new open asks for its own", () => {
    const closed = run(newCard(false), { kind: "open" }, { kind: "close" });
    expect(closed.act).toEqual(["mint"]);
    const late = nextCard(closed.s, minted());
    expect(late.act).toEqual(["cancelCode"]);
    expect(late.s).toMatchObject({ open: false, code: null, frame: false });
    expect(nextCard(late.s, { kind: "open" }).act).toEqual(["mint"]);
  });

  it("B does not cancel the code", () => {
    const b = nextCard(mounted(), { kind: "readyTimeout" }).s;
    const r = nextCard(b, { kind: "close" });
    expect(r.act).toEqual([]);
    expect(r.s.open).toBe(false);
    // The person comes back from the account page: the card waits for the device list, with no new code.
    const came = nextCard(newCard(false), { kind: "back" });
    expect(came.act).toEqual([]);
    const back = came.s;
    expect(back).toMatchObject({ at: "b", open: true, frame: false, code: null });
    // A card with a picture of its own goes on with it.
    const own = shown();
    expect(nextCard(own, { kind: "back" })).toEqual({ s: own, act: [] });
    expect(run(back, { kind: "open" }, { kind: "hidden" }, { kind: "visible" }, { kind: "codeEnd" }, { kind: "readyTimeout" }).act).toEqual([]);
    expect(nextCard(back, { kind: "close" }).act).toEqual([]);
    expect(nextCard(back, { kind: "added" }).s.at).toBe("added");
    expect(nextCard(back, { kind: "showNew" }).act).toEqual(["mint"]);
  });

  it("the B address comes from the start settings, not from a message", () => {
    expect(wayB("https://app.example.test/", "ABCD-EFGH", 120000, "setup")).toBe("https://app.example.test/phone#code=ABCD-EFGH&left=120000&back=setup");
    expect(wayB(ACCOUNT, "ABCD-EFGH", 99_999.9, "settings")).toBe("https://app.example.test/phone#code=ABCD-EFGH&left=99999&back=settings");
    // A "page" message with an address is no message of the contract.
    const frame = {};
    expect(acceptMessage({ origin: ORIGIN, source: frame, data: { step: "page", to: "https://other.example.test/phone" } }, ORIGIN, frame)).toBeNull();
    // The reducer takes the step name only: the account address is the one that came with the code.
    const r = nextCard(shown(), { kind: "message", step: "page", why: "https://other.example.test/" });
    expect(r.act).toEqual(["goB"]);
    expect(r.s.account).toBe(ACCOUNT);
    expect(wayB(r.s.account!, r.s.code!, 1000, "setup").startsWith(`${ACCOUNT}phone#`)).toBe(true);
  });
});

describe("the end", () => {
  it("added wins in every state", () => {
    const again = nextCard(shown(), ended("stopped")).s;
    const states: Record<string, CardState> = {
      minting: run(newCard(false), { kind: "open" }).s,
      mounted: mounted(),
      picture: shown(),
      digits: run(shown(), msg("opened")).s,
      finish: run(shown(), msg("opened"), msg("approved")).s,
      again,
      betweenPictures: run(shown(), msg("expired")).s,
      owedWhileHidden: run(shown(), { kind: "hidden" }, msg("expired")).s,
      b: nextCard(mounted(), { kind: "readyTimeout" }).s,
      back: nextCard(newCard(false), { kind: "back" }).s,
      ownPicture: run(newCard(false), { kind: "open" }, minted(null)).s,
    };
    for (const [name, s] of Object.entries(states)) {
      const r = nextCard(s, { kind: "added" });
      expect(r.s, name).toMatchObject({ at: "added", frame: false, code: null });
      // The code is used: nothing to cancel, no request, no way out of the page.
      expect(r.act.filter((a) => a !== "stopReadyTimer"), name).toEqual([]);
      // Nothing that comes later takes the end away.
      const later = run(r.s, minted(), msg("expired"), ended("wrong-number"), msg("page"), { kind: "codeEnd" }, { kind: "readyTimeout" }, { kind: "showNew" },
        { kind: "mintFailed" }, { kind: "back" }, { kind: "hidden" }, { kind: "visible" }, { kind: "open" });
      expect(later.s.at, name).toBe("added");
      expect(later.act.filter((a) => a !== "cancelCode"), name).toEqual([]);
    }
    // A frame that waits for "ready": its timer stops.
    expect(nextCard(mounted(), { kind: "added" }).act).toEqual(["stopReadyTimer"]);
    // A code that was on its way when the phone came in is cancelled, and makes no picture.
    const late = run(states.betweenPictures, { kind: "added" }, minted());
    expect(late.act).toEqual(["cancelCode"]);
    expect(late.s).toMatchObject({ at: "added", frame: false, code: null });
    // The card closes after the end: nothing to cancel.
    expect(nextCard(nextCard(shown(), { kind: "added" }).s, { kind: "close" }).act).toEqual([]);
  });
});

describe("a closed step and the device list", () => {
  it("added on a closed step changes nothing: the press opens it as before", () => {
    const s = newCard(false);
    expect(nextCard(s, { kind: "added" })).toEqual({ s, act: [] });
    const closedAgain = run(shown(), { kind: "close" }).s;
    const r = run(closedAgain, { kind: "added" }, { kind: "open" });
    expect(r.act).toEqual(["mint"]);
    expect(r.s).toMatchObject({ open: true, at: "wait" });
  });
});

describe("the frame's address", () => {
  it("is the frame page of the account site with the code, the time left and the theme", () => {
    expect(frameSrc(ACCOUNT, "ABCD-EFGH", 299_000, "dark")).toBe("https://app.example.test/phone/frame#code=ABCD-EFGH&left=299000&theme=dark");
    expect(frameSrc(ACCOUNT, "0123-VWXZ", 1234.9, "light")).toBe("https://app.example.test/phone/frame#code=0123-VWXZ&left=1234&theme=light");
    // The time left is whole ms from 1 to 300000.
    expect(frameSrc(ACCOUNT, "ABCD-EFGH", -5, "dark")).toContain("&left=1&");
    expect(frameSrc(ACCOUNT, "ABCD-EFGH", 0.4, "dark")).toContain("&left=1&");
    expect(frameSrc(ACCOUNT, "ABCD-EFGH", 900_000, "dark")).toContain("&left=300000&");
    expect(wayB(ACCOUNT, "ABCD-EFGH", 900_000, "setup")).toContain("&left=300000&");
  });

  it("theme is not part of the frame key", () => {
    // The state has no theme, and no event carries one: a change of theme cannot change the key.
    const s = shown();
    expect(Object.keys(s)).not.toContain("theme");
    const events: CardEvent[] = [{ kind: "hidden" }, { kind: "visible" }, msg("ready"), msg("opened"), msg("approved"), { kind: "codeEnd" }, { kind: "readyTimeout" }];
    let cur = s;
    for (const e of events) {
      cur = nextCard(cur, e).s;
      expect(cur.key, e.kind).toBe(s.key);
    }
    // Only a new picture has a new key; its address takes the theme of that moment.
    const next = run(s, msg("expired"), minted()).s;
    expect(next.key).not.toBe(s.key);
    const dark = frameSrc(ACCOUNT, "ABCD-EFGH", 1000, "dark"), light = frameSrc(ACCOUNT, "ABCD-EFGH", 1000, "light");
    expect(light).toBe(dark.replace("theme=dark", "theme=light"));
    // A card that opens again never uses the key of a frame that was there before.
    const reopened = run(s, { kind: "close" }, { kind: "open" }, minted()).s;
    expect(reopened.key).toBeGreaterThan(s.key);
  });
});

describe("which messages the card takes", () => {
  const frame = { name: "current" };
  const take = (data: unknown, origin = ORIGIN, source: unknown = frame, current: unknown = frame) => acceptMessage({ origin, source, data }, ORIGIN, current);

  it("takes each message of the contract from the account site's frame", () => {
    for (const step of ["ready", "opened", "approved", "expired", "page"]) expect(take({ step })).toEqual({ step });
    for (const why of ["wrong-number", "not-mine", "stopped"]) expect(take({ step: "ended", why })).toEqual({ step: "ended", why });
  });

  it("a message from another origin or another window does nothing", () => {
    expect(take({ step: "ready" }, "https://other.example.test")).toBeNull();
    expect(take({ step: "ready" }, "https://app.example.test.other.test")).toBeNull();
    expect(take({ step: "ready" }, "http://app.example.test")).toBeNull();
    expect(take({ step: "ready" }, "https://app.example.test/")).toBeNull();
    expect(take({ step: "ready" }, "null")).toBeNull();
    expect(take({ step: "ready" }, "")).toBeNull();
    expect(take({ step: "ready" }, ORIGIN, { name: "other" })).toBeNull();
    expect(take({ step: "ready" }, ORIGIN, null)).toBeNull();
    // No frame on the page: no message counts, also one with no source.
    expect(take({ step: "ready" }, ORIGIN, null, null)).toBeNull();
    expect(acceptMessage({ origin: ORIGIN, source: undefined, data: { step: "ready" } }, ORIGIN, undefined)).toBeNull();
    // No account address: nothing counts.
    expect(acceptMessage({ origin: "", source: frame, data: { step: "ready" } }, "", frame)).toBeNull();
    expect(acceptMessage({ origin: "null", source: frame, data: { step: "ready" } }, "null", frame)).toBeNull();
  });

  it("a message from the old frame does nothing", () => {
    // A new picture is a new frame: the window of the frame before it is not the source any more.
    const old = { name: "old" }, cur = { name: "new" };
    const before = run(shown(), msg("expired"), minted(), msg("ready")).s;
    const late = acceptMessage({ origin: ORIGIN, source: old, data: { step: "opened" } }, ORIGIN, cur);
    expect(late).toBeNull();
    expect(acceptMessage({ origin: ORIGIN, source: old, data: { step: "page" } }, ORIGIN, cur)).toBeNull();
    expect(acceptMessage({ origin: ORIGIN, source: old, data: { step: "ended", why: "wrong-number" } }, ORIGIN, cur)).toBeNull();
    // The same message from the frame of now counts.
    const now = acceptMessage({ origin: ORIGIN, source: cur, data: { step: "opened" } }, ORIGIN, cur);
    expect(now).toEqual({ step: "opened" });
    expect(nextCard(before, { kind: "message", ...now! }).s.at).toBe("digits");
    // Between two frames (the old one is gone, the new code is not there yet) no step counts.
    const between = run(shown(), msg("expired")).s;
    expect(nextCard(between, msg("opened"))).toEqual({ s: between, act: [] });
    expect(nextCard(between, msg("page"))).toEqual({ s: between, act: [] });
  });

  it("the frame's height: a whole number from 24 to 400 comes with the step; another value or none, the step alone", () => {
    expect(take({ step: "opened", height: 150 })).toEqual({ step: "opened", height: 150 });
    expect(take({ step: "ready", height: 24 })).toEqual({ step: "ready", height: 24 });
    expect(take({ step: "ended", why: "stopped", height: 400 })).toEqual({ step: "ended", why: "stopped", height: 400 });
    for (const height of ["150", 150.5, -150, 0, 23, 401, 5000, NaN, Infinity, null, true, [150], undefined]) {
      expect(take({ step: "opened", height }), String(height)).toStrictEqual({ step: "opened" });
    }
    expect(take({ step: "opened" })).toStrictEqual({ step: "opened" });
    // Another origin or another window: no step and no height.
    expect(take({ step: "opened", height: 150 }, "https://other.example.test")).toBeNull();
    expect(take({ step: "opened", height: 150 }, ORIGIN, { name: "other" })).toBeNull();
    expect(take({ step: "opened", height: 150, x: 1 })).toBeNull();
  });

  it("a message with an extra key or an unknown step does nothing", () => {
    const bad: unknown[] = [
      { step: "ready", x: 1 }, { step: "ready", why: "stopped" }, { step: "page", to: "https://app.example.test/phone" },
      { step: "ended", why: "wrong-number", x: 1 }, { step: "ended" }, { step: "ended", why: "other" }, { step: "ended", why: 1 }, { why: "stopped" },
      { step: "done" }, { step: "READY" }, { step: "" }, { step: 1 }, { step: null }, { step: ["ready"] }, {}, { type: "ready" },
      null, undefined, "ready", 1, true, ["ready"], [{ step: "ready" }], JSON.stringify({ step: "ready" }),
      Object.create({ step: "ready" }), new (class { step = "ready"; })(), { step: "ready", [Symbol("x")]: 1 },
    ];
    for (const data of bad) expect(take(data), String(JSON.stringify(data))).toBeNull();
    // A step name that the reducer does not know changes nothing either.
    const s = shown();
    expect(nextCard(s, { kind: "message", step: "done" as "ready" })).toEqual({ s, act: [] });
    // An end with no known cause is a stop: no new picture by itself.
    expect(nextCard(s, { kind: "message", step: "ended", why: "other" })).toMatchObject({ s: { at: "again", why: "stopped" }, act: ["cancelCode"] });
  });
});
