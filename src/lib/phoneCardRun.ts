// src/lib/phoneCardRun.ts — the card of "Add your phone" at work. lib/phoneCard says what the
// card does next; this part does it: the code request and its cancel (one after the other), the
// wait for the frame's "ready", the end of the code's time, the look at the device list each 2 s,
// and the way to the account page. No React and no DOM: the card component (AddDevice.tsx) gives
// the events of the page (the press, the tab hidden or shown, a message of the frame) and draws
// each view that comes back.
//
// The way through the account page is a new load of this page. The devices of before the code
// stay in the tab's own store for that time (names and times only, never a code), so the card
// that opens on the way back can see the phone come into the list.
import { cancelAddCode, mintAddCode, newDevices, pairedDevices } from "./addDevice";
import type { Device } from "./brain";
import { frameSrc, newCard, nextCard, PASSKEY_MS, READY_MS, wayB, type CardAct, type CardEvent, type CardState } from "./phoneCard";

// How often the card reads the device list while it is open.
export const POLL_MS = 2_000;
// Where the tab keeps the devices of before, for the way back.
export const BEFORE_KEY = "choibot.phoneBefore";
// How long they count: the life of a code (5 minutes) and the time for the passkey on the phone.
export const KEPT_MS = 5 * 60_000 + PASSKEY_MS;

export type CardView = {
  s: CardState;
  // The address of the frame of now: made when the frame mounts, and the same until the next one.
  src: string | null;
  // When the code of now stops (the clock of this browser), and how long it works from its start.
  until: number;
  ttlMs: number;
  // The private address of the server, when the code is for it (the browser is at an address of
  // this computer only). null: the code is for the address of this page.
  address: string | null;
  // The device that came in.
  device: Device | null;
  // Why no code came.
  error: string;
  // The person is back from the account page: the card looks for the phone.
  back: boolean;
};

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type CardDeps = {
  // Where the account page sends the person back to.
  place: "setup" | "settings";
  // The theme of the console now: a new frame takes it.
  theme: () => "dark" | "light";
  onView: (v: CardView) => void;
  onAdded?: () => void;
  // The browser needs the private address of the server, and the code came with none.
  onNoAddress?: () => void;
  // The document is hidden at the start.
  hidden?: boolean;
  // What a test puts in place of the requests, the page's address and the tab's store.
  mint?: typeof mintAddCode;
  cancel?: () => Promise<void>;
  devices?: () => Promise<Device[] | null>;
  assign?: (url: string) => void;
  store?: Store | null;
};

export type CardRun = {
  view: () => CardView;
  send: (e: CardEvent) => void;
  // The press. `needAddress`: this browser is at an address of this computer only.
  open: (o?: { needAddress?: boolean }) => void;
  close: () => void;
  // The person came back from the account page on a new load (lib/phoneBack).
  back: () => void;
  // The same page shows again after the account page (the browser's Back).
  returned: () => void;
};

function tabStore(): Store | null {
  try { return typeof sessionStorage === "undefined" ? null : sessionStorage; } catch { return null; }
}

export function phoneCardRun(d: CardDeps): CardRun {
  const mint = d.mint ?? (() => mintAddCode());
  const cancel = d.cancel ?? (() => cancelAddCode());
  const devices = d.devices ?? (() => pairedDevices());
  const assign = d.assign ?? ((url: string) => window.location.assign(url));
  const store = (): Store | null => (d.store !== undefined ? d.store : tabStore());

  let v: CardView = { s: newCard(d.hidden === true), src: null, until: 0, ttlMs: 0, address: null, device: null, error: "", back: false };
  // The devices at the time of the press: a device that is not one of them is the new one.
  let before: Device[] | null = null;
  let needAddress = false;
  // The requests that change the code, one after the other: a cancel ends before a new code starts.
  let chain: Promise<void> = Promise.resolve();
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let codeTimer: ReturnType<typeof setTimeout> | null = null;
  // The wait for the frame's end after the phone opened the picture (lib/phoneCard PASSKEY_MS).
  let openedTimer: ReturnType<typeof setTimeout> | null = null;
  let poll: ReturnType<typeof setInterval> | null = null;

  const queue = (job: () => Promise<void>): void => { chain = chain.then(job, job).catch(() => {}); };
  const stopReady = () => { if (readyTimer) clearTimeout(readyTimer); readyTimer = null; };
  const stopCode = () => { if (codeTimer) clearTimeout(codeTimer); codeTimer = null; };
  const stopOpened = () => { if (openedTimer) clearTimeout(openedTimer); openedTimer = null; };
  // The phone opened the picture of the frame that is on the page now.
  const opened = (s: CardState): boolean => s.open && s.frame && s.opened;
  const stopPoll = () => { if (poll) clearInterval(poll); poll = null; };
  const startPoll = () => { if (!poll) poll = setInterval(() => void look(), POLL_MS); };

  const keep = (list: Device[]): void => {
    const ids = list.map(({ label, createdAt }) => ({ label, createdAt }));
    try { store()?.setItem(BEFORE_KEY, JSON.stringify({ at: Date.now(), ids })); } catch { /* the way back then shows the step's button */ }
  };
  const kept = (): Device[] | null => {
    try {
      const k = JSON.parse(store()?.getItem(BEFORE_KEY) ?? "null") as { at?: unknown; ids?: unknown } | null;
      if (!k || typeof k.at !== "number" || !(Date.now() - k.at <= KEPT_MS) || !Array.isArray(k.ids)) return null;
      const ids = k.ids as { label?: unknown; createdAt?: unknown }[];
      if (!ids.every((x) => x && typeof x.label === "string" && typeof x.createdAt === "number")) return null;
      return ids.map((x) => ({ label: x.label as string, createdAt: x.createdAt as number }));
    } catch {
      return null;
    }
  };
  const forget = (): void => { try { store()?.removeItem(BEFORE_KEY); } catch { /* it ends by its age */ } };

  const send = (e: CardEvent): void => {
    const code = v.s.code;
    const was = opened(v.s);
    const r = nextCard(v.s, e);
    v = { ...v, s: r.s };
    for (const a of r.act) act(a);
    if (!r.s.frame) v = { ...v, src: null };
    if (r.s.code !== code) {
      stopCode();
      if (r.s.code !== null) codeTimer = setTimeout(() => { codeTimer = null; send({ kind: "codeEnd" }); }, Math.max(0, v.until - Date.now()));
    }
    // One wait from "opened" to the frame's end: the code's time left and the time for the passkey.
    if (opened(r.s) !== was) {
      stopOpened();
      if (opened(r.s)) openedTimer = setTimeout(() => { openedTimer = null; send({ kind: "openedTimeout" }); }, Math.max(0, v.until - Date.now()) + PASSKEY_MS);
    }
    if (!r.s.open) {
      stopReady();
      stopCode();
      stopOpened();
      v = { ...v, device: null, error: "", back: false };
    }
    if (!r.s.open || r.s.at === "added") stopPoll();
    d.onView(v);
  };

  const act = (a: CardAct): void => {
    switch (a) {
      case "mint":
        v = { ...v, error: "", back: false };
        startPoll();
        queue(askCode);
        return;
      case "cancelCode":
        queue(cancel);
        return;
      case "mountFrame":
        if (v.s.account && v.s.code) v = { ...v, src: frameSrc(v.s.account, v.s.code, v.until - Date.now(), d.theme()) };
        return;
      case "startReadyTimer":
        stopReady();
        readyTimer = setTimeout(() => { readyTimer = null; send({ kind: "readyTimeout" }); }, READY_MS);
        return;
      case "stopReadyTimer":
        stopReady();
        return;
      case "goB":
        if (!v.s.account || !v.s.code) return;
        if (before) keep(before);
        assign(wayB(v.s.account, v.s.code, v.until - Date.now(), d.place));
        return;
    }
  };

  // One code request. The device list comes first, one time for each press.
  const askCode = async (): Promise<void> => {
    const list = before ?? (await devices());
    if (!list) {
      v = { ...v, error: "The console did not give the device list" };
      send({ kind: "mintFailed" });
      return;
    }
    before = list;
    const r = await mint();
    if (!r.ok) {
      v = { ...v, error: r.error };
      send({ kind: "mintFailed" });
      return;
    }
    if (needAddress && !r.address) {
      // A phone cannot open the address of this browser, and the server has no other: the code
      // has no use. The place says what the server needs first.
      const open = v.s.open;
      send({ kind: "mintFailed" });
      send({ kind: "close" });
      if (open) d.onNoAddress?.();
      return;
    }
    v = { ...v, until: Date.now() + r.ttlMs, ttlMs: r.ttlMs, address: needAddress ? r.address : null };
    send({ kind: "minted", code: r.code, ttlMs: r.ttlMs, account: r.account });
  };

  // A device that was not there before: the end.
  const look = async (): Promise<void> => {
    const was = before;
    if (!was) return;
    const list = await devices();
    if (!list || before !== was || !v.s.open || v.s.at === "added") return;
    const fresh = newDevices(was, list);
    if (!fresh.length) return;
    v = { ...v, device: fresh[fresh.length - 1] };
    forget();
    send({ kind: "added" });
    d.onAdded?.();
  };

  return {
    view: () => v,
    send,
    open: (o = {}) => {
      if (v.s.open) return;
      needAddress = o.needAddress === true;
      // A request that is on its way has its list. Else this press reads a new one.
      if (!v.s.minting) before = null;
      send({ kind: "open" });
    },
    close: () => send({ kind: "close" }),
    back: () => {
      if (v.s.open) return;
      const ids = kept();
      if (!ids) return;
      before = ids;
      v = { ...v, back: true };
      send({ kind: "back" });
      startPoll();
      void look();
    },
    returned: () => {
      if (!v.s.open || v.s.at !== "b" || v.back) return;
      v = { ...v, back: true };
      startPoll();
      d.onView(v);
    },
  };
}
