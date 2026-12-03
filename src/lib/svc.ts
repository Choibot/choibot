// src/lib/svc.ts — the services (server/svc) for the Server page and the service ticket: the
// reads, one POST per press, the words of a refusal, and the state of the presses. The server
// checks each press again. No React here: the components subscribe to the state.
import type { ProposalView, SvcView } from "../../server/svc/manager"; // type-only
import { chiefFetch, refusalSentence } from "./chief";

export type SvcList = { services: SvcView[]; proposals: ProposalView[]; needsUpdate: boolean; basic: boolean };
export type SvcAct = "restart" | "stop" | "start-again" | "remove";
// `dataDir`: the folder that stays after a Remove.
export type PressResult = { ok: true; dataDir?: string } | { ok: false; error: string };

// The state of a service changes in seconds: the page asks at this pace.
export const SVC_POLL_MS = 5_000;

export const NEEDS_UPDATE_LINE = "Needs an update: the helper of your server is too old.";
// The server answers these as a code; every other refusal is a ready line.
const REFUSED = new Map([
  ["CHANGED", "The files changed. Look at the ticket again."],
  ["NEEDS_UPDATE", NEEDS_UPDATE_LINE],
  ["FULL", "You have 5 services. Remove one first."],
  ["STATE", "It changed a moment ago. Look at it again."],
  ["STILL_RUNS", "Some of its processes still run. Stop it first."],
  ["NO_FILES", "Its files are gone. Remove it."],
]);

const serviceUrl = (name: string, what: string): string => `/api/svc/services/${encodeURIComponent(name)}/${what}`;
const proposalUrl = (id: string, what: string): string => `/api/svc/proposals/${encodeURIComponent(id)}/${what}`;

// A read: null when it failed or has another shape (the page keeps what it had).
async function read<T>(url: string, good: (b: Partial<T>) => boolean): Promise<T | null> {
  try {
    const res = await chiefFetch(url);
    const b = res.ok ? ((await res.json()) as Partial<T> | null) : null;
    return b && good(b) ? (b as T) : null;
  } catch {
    return null;
  }
}

export const fetchServices = (): Promise<SvcList | null> =>
  read<SvcList>("/api/svc/services", (b) => Array.isArray(b.services) && Array.isArray(b.proposals));

// True: the service is there and does not run, so an update also starts it.
export const isDown = (l: SvcList, name: string | undefined): boolean =>
  l.services.some((v) => v.name === name && v.state !== "running" && v.state !== "starting");

export const fetchServiceLogs = async (name: string): Promise<string[] | null> =>
  (await read<{ lines: string[] }>(serviceUrl(name, "logs"), (b) => Array.isArray(b.lines)))?.lines ?? null;

async function post(url: string, body: object = {}): Promise<PressResult> {
  try {
    const res = await chiefFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const b = (await res.json().catch(() => null)) as { dataDir?: string; error?: string; userAuth?: string } | null;
    if (res.ok) return { ok: true, dataDir: b?.dataDir };
    const said = typeof b?.error === "string" ? b.error : `HTTP ${res.status}`;
    return { ok: false, error: refusalSentence(res.status, b, "This button") ?? REFUSED.get(said) ?? said };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "network error" };
  }
}

// `sha256`: the files of the ticket on the screen. The server starts no other files.
export const startProposal = (id: string, sha256: string): Promise<PressResult> => post(proposalUrl(id, "start"), { sha256 });
export const notNow = (id: string): Promise<PressResult> => post(proposalUrl(id, "not-now"));
export const pressService = (name: string, act: SvcAct): Promise<PressResult> => post(serviceUrl(name, act));

// A read that answers after a newer one is dropped (null): the page never goes back in time.
export function inOrder(): <T>(answer: Promise<T | null>) => Promise<T | null> {
  let asked = 0;
  let taken = 0;
  return async (answer) => {
    const n = ++asked;
    const got = await answer;
    if (got === null || n < taken) return null;
    taken = n;
    return got;
  };
}

// A small state outside React (for useSyncExternalStore): a press reads the state of this moment,
// not of the last draw, so a double press is one press.
function store<T extends object>(start: T) {
  let now = start;
  const subs = new Set<() => void>();
  return {
    view: (): T => now,
    set: (next: Partial<T>): void => { now = { ...now, ...next }; for (const fn of subs) fn(); },
    subscribe: (fn: () => void): (() => void) => { subs.add(fn); return () => { subs.delete(fn); }; },
  };
}

// The buttons of a ticket. After a good press they stay off: the ticket closes with the queue's
// next event.
export type PressState = { busy: string | null; error: string | null };
export function createPress() {
  const { view, set, subscribe } = store<PressState>({ busy: null, error: null });
  const go = async (act: string, run: () => Promise<PressResult>): Promise<void> => {
    if (view().busy) return;
    set({ busy: act, error: null });
    const r = await run();
    if (!r.ok) set({ busy: null, error: r.error });
  };
  return { view, subscribe, go };
}

// The Services part: which service is open, whether its Remove waits for a second press, the press
// that runs now, the last refusal, and the folder of the service that was removed last.
export type DeskState = {
  open: string | null; asking: boolean; busy: SvcAct | null;
  error: { name: string; text: string } | null; removed: string | null;
};
export type Desk = ReturnType<typeof createDesk>;

// `refresh` reads the services again: the buttons are free when the page shows the new state.
export function createDesk(refresh: () => Promise<void>) {
  const { view, set, subscribe } = store<DeskState>({ open: null, asking: false, busy: null, error: null, removed: null });
  const show = (name: string | null): void => set({ open: name, asking: false, error: null, removed: null });
  const press = async (name: string, act: SvcAct): Promise<void> => {
    if (view().busy) return;
    set({ busy: act, error: null, removed: null });
    const r = await pressService(name, act);
    await refresh();
    const gone = r.ok && act === "remove";
    set({
      busy: null, asking: false, error: r.ok ? null : { name, text: r.error },
      ...(gone ? { removed: r.dataDir ?? null, open: view().open === name ? null : view().open } : {}),
    });
  };
  return {
    view, subscribe, show, press,
    toggle: (name: string): void => show(view().open === name ? null : name),
    ask: (asking: boolean): void => set({ asking, error: null, removed: null }),
  };
}
