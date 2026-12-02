// src/lib/phoneCard.ts — the card of "Add your phone" as one pure step function: when it asks for
// a code, when it mounts the account site's frame, when it makes a new picture by itself, and when
// it goes to the account page (way B). No DOM, no clock, no request: the card component does each
// act that a step gives back. A console with no account address uses the same steps with no frame.

// How long a mounted frame may take to say "ready" before the card goes to the account page.
export const READY_MS = 4000;
// The pictures of one set: after them the next one needs a press.
export const MAX_PICTURES = 3;
// After the phone opened the picture, the frame says the end itself. When it says nothing for the
// code's time left and this time for the passkey on the phone (its page stopped), the picture ends.
export const PASSKEY_MS = 10 * 60_000;
// The frame's height (px) for each of its steps while the frame did not say its own height: about
// 12 px under the last line (digits: the plain state), the same at 1280 and 390 wide.
export const FRAME_HEIGHT = { picture: 300, digits: 133, finish: 33 } as const;
// The frame's own height (its "height", px) counts only as a whole number in this range.
const FRAME_MIN = 24, FRAME_MAX = 400;
// The longest life of a code (server/chief/adddevice.ts): the "left" of an address is never more.
const LEFT_MAX_MS = 300_000;

export type FrameStep = "ready" | "opened" | "approved" | "expired" | "page" | "ended";
export type EndWhy = "wrong-number" | "not-mine" | "stopped";
// A message of the frame, exactly as the account site sends it. height: the frame's content height.
export type FrameMessage = ({ step: Exclude<FrameStep, "ended"> } | { step: "ended"; why: EndWhy }) & { height?: number };

export type CardAt = "wait" | "picture" | "digits" | "finish" | "again" | "added" | "b";

export type CardState = {
  // What the card shows. "wait": a code or the frame is on its way. "picture" / "digits" /
  // "finish": the steps of one picture. "again": the press "Show a new picture". "added": the
  // phone is in the device list. "b": the person is on the account page, or came back from it
  // (the card waits for the device list, with no code of its own).
  at: CardAt;
  // The step is open on the page.
  open: boolean;
  // The document is hidden (another tab, a locked screen).
  hidden: boolean;
  // The pictures of this set so far (1..MAX_PICTURES while a picture shows; 0 before the first).
  // A picture counts when its frame mounts: a code that ends in a hidden document is not one.
  pictures: number;
  // The frame's key: it changes only with a new picture, and never goes back.
  key: number;
  // The code of the picture of now, or null.
  code: string | null;
  // The account address that came with that code; null on a console with no account site.
  account: string | null;
  // A frame is on the page.
  frame: boolean;
  // That frame said its first step.
  ready: boolean;
  // The phone opened the picture: from here the frame says the end itself.
  opened: boolean;
  // A request for a code is on its way.
  minting: boolean;
  // What waits for a visible document: a new code, the frame of a code that is there, or way B.
  owed: null | "picture" | "frame" | "b";
  // Why the last picture ended: an EndWhy, "no-code" (the code could not be made), or null.
  why: string | null;
};

export type CardEvent =
  | { kind: "open" }
  | { kind: "visible" | "hidden" }
  // The answer of the code request. `account` is the account address of the answer (null or absent: none).
  | { kind: "minted"; code: string; ttlMs: number; account?: string | null }
  | { kind: "mintFailed" }
  | { kind: "message"; step: FrameStep; why?: string }
  | { kind: "codeEnd" }
  | { kind: "readyTimeout" }
  // The frame said nothing for the code's time left and PASSKEY_MS after the phone opened the picture.
  | { kind: "openedTimeout" }
  | { kind: "added" }
  | { kind: "showNew" }
  // The person came back from the account page (lib/phoneBack): the card opens at "b", with no new code.
  | { kind: "back" }
  | { kind: "close" };

export type CardAct = "mint" | "mountFrame" | "startReadyTimer" | "stopReadyTimer" | "goB" | "cancelCode";

type Out = { s: CardState; act: CardAct[] };

// A closed card. `hidden`: the document is hidden now.
export function newCard(hidden: boolean): CardState {
  return {
    at: "wait", open: false, hidden, pictures: 0, key: 0, code: null, account: null,
    frame: false, ready: false, opened: false, minting: false, owed: null, why: null,
  };
}

const same = (s: CardState): Out => ({ s, act: [] });
// The wait for "ready" runs: a frame is mounted, it said nothing, and the wait did not end.
const timerRuns = (s: CardState): boolean => s.frame && !s.ready && s.owed !== "b";
// The steps of one picture: only here the code's time and the frame's words count.
const onPicture = (s: CardState): boolean => s.at === "wait" || s.at === "picture" || s.at === "digits" || s.at === "finish";

// Ask for a code now, or when the document shows. A request that is on its way is the one.
function ask(s: CardState): Out {
  if (s.minting) return same({ ...s, owed: null });
  if (s.hidden) return same({ ...s, owed: "picture" });
  return { s: { ...s, owed: null, minting: true }, act: ["mint"] };
}

// The picture of now ended. `live`: its code is still good on the console (the frame said the
// end; the code's time did not). A new code takes the place of the old one, so only an end with
// no request right after it asks to cancel.
function renew(s: CardState, why: string | null, live: boolean): Out {
  const act: CardAct[] = timerRuns(s) ? ["stopReadyTimer"] : [];
  const n: CardState = { ...s, frame: false, ready: false, opened: false, code: null, owed: null, why };
  if (s.pictures >= MAX_PICTURES) return { s: { ...n, at: "again" }, act: live ? [...act, "cancelCode"] : act };
  const next = ask({ ...n, at: "wait" });
  return { s: next.s, act: [...act, ...(live && next.act.length === 0 ? ["cancelCode" as const] : []), ...next.act] };
}

// To the account page: now, or when the document shows.
function toB(s: CardState): Out {
  if (s.hidden) return same({ ...s, owed: "b" });
  return { s: { ...s, at: "b", frame: false, owed: null }, act: ["goB"] };
}

function onMessage(s: CardState, step: FrameStep, why: string | undefined): Out {
  if (!s.open || !s.frame || !onPicture(s)) return same(s);
  if (!["ready", "opened", "approved", "expired", "page", "ended"].includes(step)) return same(s);
  // The first step of a frame ends the wait for "ready", and a way B that the wait asked for.
  const act: CardAct[] = timerRuns(s) ? ["stopReadyTimer"] : [];
  const n: CardState = s.ready ? s : { ...s, ready: true, owed: null };
  const out = (o: Out): Out => ({ s: o.s, act: [...act, ...o.act] });
  switch (step) {
    case "ready": return out(same(n.at === "wait" ? { ...n, at: "picture" } : n));
    case "opened": return out(same(n.at === "wait" || n.at === "picture" ? { ...n, at: "digits", opened: true } : n));
    case "approved": return out(same(n.at === "finish" ? n : { ...n, at: "finish", opened: true }));
    case "expired": return out(renew(n, null, false));
    case "page": return out(toB(n));
    case "ended":
      if (why === "wrong-number" || why === "not-mine") return out(renew(n, why, true));
      return out({ s: { ...n, at: "again", frame: false, opened: false, code: null, owed: null, why: "stopped" }, act: ["cancelCode"] });
  }
}

export function nextCard(s: CardState, e: CardEvent): Out {
  // The phone is in the list: only a close takes that away. A code that comes now has no use.
  if (s.at === "added" && e.kind !== "close") {
    if (e.kind === "minted") return { s: { ...s, minting: false }, act: ["cancelCode"] };
    if (e.kind === "mintFailed") return same({ ...s, minting: false });
    if (e.kind === "hidden" || e.kind === "visible") return same({ ...s, hidden: e.kind === "hidden" });
    return same(s);
  }
  switch (e.kind) {
    case "open":
      if (s.open) return same(s);
      return ask({ ...s, open: true, at: "wait", pictures: 0, why: null });
    case "hidden":
      // A mounted frame stays: the phone can go on while the document is hidden.
      return same({ ...s, hidden: true });
    case "visible": {
      const n: CardState = { ...s, hidden: false };
      if (!n.open || n.owed === null) return same(n);
      if (n.owed === "picture") return ask(n);
      if (n.owed === "frame") return { s: { ...n, owed: null, frame: true, pictures: n.pictures + 1 }, act: ["mountFrame", "startReadyTimer"] };
      return toB(n);
    }
    case "minted": {
      // Nobody waits for this code (the card closed): it must not stay good.
      if (!s.open || !s.minting) return { s: { ...s, minting: false }, act: ["cancelCode"] };
      const n: CardState = {
        ...s, minting: false, key: s.key + 1, code: e.code, account: e.account ?? null,
        frame: false, ready: false, opened: false, owed: null,
      };
      if (n.account === null) return same({ ...n, at: "picture", pictures: s.pictures + 1 });
      // The frame waits for a visible document, and the picture counts when it mounts.
      if (n.hidden) return same({ ...n, at: "wait", owed: "frame" });
      return { s: { ...n, at: "wait", frame: true, pictures: s.pictures + 1 }, act: ["mountFrame", "startReadyTimer"] };
    }
    case "mintFailed": {
      if (!s.minting) return same(s);
      // No new code came. The code of a picture that the frame ended (a new one did not take its
      // place) must not stay good.
      const n: CardState = { ...s, minting: false };
      if (!n.open || n.at !== "wait") return { s: n, act: ["cancelCode"] };
      return { s: { ...n, at: "again", owed: null, why: "no-code" }, act: ["cancelCode"] };
    }
    case "message":
      return onMessage(s, e.step, e.why);
    case "codeEnd":
      // After the phone opened the picture, the frame says the end itself.
      if (!s.open || s.code === null || s.opened || (s.at !== "wait" && s.at !== "picture")) return same(s);
      return renew(s, null, false);
    case "readyTimeout":
      if (!s.open || !timerRuns(s)) return same(s);
      return toB(s);
    case "openedTimeout":
      // The frame's page stopped after the phone opened the picture: no end comes from it.
      if (!s.open || !s.frame || !s.opened || !onPicture(s)) return same(s);
      return { s: { ...s, at: "again", frame: false, ready: false, opened: false, code: null, owed: null, why: "stopped" }, act: ["cancelCode"] };
    case "added":
      // A closed step stays as it is: its press must open it.
      if (!s.open) return same(s);
      return {
        s: { ...s, at: "added", frame: false, ready: false, opened: false, code: null, owed: null, why: null },
        act: timerRuns(s) ? ["stopReadyTimer"] : [],
      };
    case "showNew":
      if (!s.open || (s.at !== "again" && s.at !== "b")) return same(s);
      return ask({ ...s, at: "wait", pictures: 0, frame: false, ready: false, opened: false, code: null, owed: null, why: null });
    case "back":
      // Only a closed card: a card with a picture of its own goes on with it.
      return same(s.open ? s : { ...s, open: true, at: "b", pictures: 0, why: null });
    case "close": {
      const act: CardAct[] = timerRuns(s) ? ["stopReadyTimer"] : [];
      // On way B the person needs the code on the account page: it stays.
      if (s.code !== null && s.at !== "b") act.push("cancelCode");
      return { s: { ...newCard(s.hidden), key: s.key, minting: s.minting }, act };
    }
  }
}

const SIMPLE_STEPS: readonly unknown[] = ["ready", "opened", "approved", "expired", "page"];
const END_WHYS: readonly unknown[] = ["wrong-number", "not-mine", "stopped"];

// The message of a "message" event, or null when it is not one of the frame of now: the origin is
// the account site's, the source is that frame's window, and the data is exactly one message of
// the contract (a plain object with no other key but "height", which comes with the step only as a
// whole number from FRAME_MIN to FRAME_MAX). `accountOrigin` has no "/" at its end
// (`new URL(account).origin`); `frame` is the frame's `contentWindow`.
export function acceptMessage(e: { origin: string; source: unknown; data: unknown }, accountOrigin: string, frame: unknown): FrameMessage | null {
  if (frame === null || frame === undefined) return null;
  if (accountOrigin === "" || accountOrigin === "null") return null;
  if (e.origin !== accountOrigin || e.source !== frame) return null;
  const d = e.data;
  if (typeof d !== "object" || d === null || Array.isArray(d)) return null;
  const proto: unknown = Object.getPrototypeOf(d);
  if (proto !== Object.prototype && proto !== null) return null;
  const keys = Reflect.ownKeys(d).filter((k) => k !== "height");
  const { step, why, height } = d as { step?: unknown; why?: unknown; height?: unknown };
  const h = typeof height === "number" && Number.isInteger(height) && height >= FRAME_MIN && height <= FRAME_MAX ? { height } : {};
  if (keys.length === 1 && keys[0] === "step") {
    return SIMPLE_STEPS.includes(step) ? { step: step as Exclude<FrameStep, "ended">, ...h } : null;
  }
  if (keys.length === 2 && keys.includes("step") && keys.includes("why") && step === "ended") {
    return END_WHYS.includes(why) ? { step: "ended", why: why as EndWhy, ...h } : null;
  }
  return null;
}

// The time left as an address carries it: whole ms from 1 to the longest life of a code.
const left = (ms: number): number => Math.min(LEFT_MAX_MS, Math.max(1, Math.floor(ms) || 1));

// The frame's address. `account` ends with "/" (the account address of the code's answer).
export function frameSrc(account: string, code: string, leftMs: number, theme: "dark" | "light"): string {
  return `${account}phone/frame#code=${code}&left=${left(leftMs)}&theme=${theme}`;
}

// The account page of way B, and where it sends the person back to: the set-up page or Settings > Devices.
export function wayB(account: string, code: string, leftMs: number, back: "setup" | "settings"): string {
  return `${account}phone#code=${code}&left=${left(leftMs)}&back=${back}`;
}
