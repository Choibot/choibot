// src/lib/hashRoute.ts — the hash routes the chief links open (spec "Hash routes").
import { PAIR_PAGE } from "./addDevice";
import { PAGE_ID_RE } from "./pages";
import { markPhoneBack } from "./phoneBack";

export type HashRoute =
  | { kind: "pair"; code: string }
  // The code of "Add a device" (server/chief/adddevice.ts), for the pair page of a new device.
  | { kind: "device-code"; code: string }
  | { kind: "brain-diff" }
  | { kind: "reconcile"; agentId: string }
  // A PR's row in the GitHub tab: where the user merges the PR of a queue pr item.
  | { kind: "pr"; slug: string; number: number }
  // A recurring task's page (the link of a run's Telegram message: bin/lib/cron-result.mjs taskPageUrl).
  | { kind: "recurring"; name: string }
  // A service of the Server page (the link of its failed ticket: serviceHash).
  | { kind: "service"; name: string }
  // A pinned page in the sidebar (the same one-shot form as #agent=).
  | { kind: "page"; id: string }
  // The way back from the account page of "Add your phone": the set-up step of the phone, or
  // Settings > Devices. The account site makes these two addresses as fixed texts.
  | { kind: "setup-phone" }
  | { kind: "settings"; section: "devices" }
  // The way back from Slack's page (the /slack/return page): Settings > Slack.
  | { kind: "settings"; section: "slack" };

const CODE_RE = /^[\w-]{1,200}$/;
// The code of a new device, as the server makes it (server/chief/firstrun.ts ALPHABET, 4 + 4),
// first in the fragment; other key=value parts may follow it.
const DEVICE_CODE_RE = /^code=([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4})(?:&[\w.-]+=[^&#]*)*$/;
const AGENT_RE = /^[\w-]{1,64}$/;
const PR_RE = /^pr=([\w.-]{1,100}\/[\w.-]{1,100})\/([1-9]\d{0,8})$/;
// A task name (NAME_RE of bin/lib/cronspec.ts).
const RECURRING_RE = /^recurring=([a-z0-9][a-z0-9-]{0,40})$/;
// A service name (checkName of server/svc/rules.mjs).
const SERVICE_RE = /^service=([a-z][a-z0-9-]{1,30})$/;
// A page id: PAGE_ID_RE without its anchors (the copy in pages.ts that pages.test.ts ties to the server).
const PAGE_RE = new RegExp(`^page=(${PAGE_ID_RE.source.replace(/^\^|\$$/g, "")})$`);

// The link to a PR's row in the GitHub tab, or null when the slug or number is not a plain one.
export function prHash(slug: string, number: number): string | null {
  const h = `pr=${slug}/${number}`;
  return PR_RE.test(h) ? `/#${h}` : null;
}

// The link to a service on the Server page, or null when the name is not a plain one.
export function serviceHash(name: string): string | null {
  const h = `service=${name}`;
  return SERVICE_RE.test(h) ? `/#${h}` : null;
}

// Where the start page goes for the code of a new device: the pair page, the code alone in the fragment.
export const deviceCodeForward = (code: string): string => `${PAIR_PAGE}#code=${code}`;

export function parseHashRoute(hash: string): HashRoute | null {
  const h = hash.startsWith("#") ? hash.slice(1) : hash;
  if (h === "brain=diff") return { kind: "brain-diff" };
  if (h === "setup=phone") return { kind: "setup-phone" };
  if (h === "settings=devices") return { kind: "settings", section: "devices" };
  if (h === "settings=slack") return { kind: "settings", section: "slack" };
  const pair = /^pair=(.*)$/.exec(h);
  if (pair) return CODE_RE.test(pair[1]) ? { kind: "pair", code: pair[1] } : null;
  const device = DEVICE_CODE_RE.exec(h);
  if (device) return { kind: "device-code", code: device[1] };
  const agent = /^agent=([^&]*)&reconcile$/.exec(h);
  if (agent) return AGENT_RE.test(agent[1]) ? { kind: "reconcile", agentId: agent[1] } : null;
  const pr = PR_RE.exec(h);
  if (pr) return { kind: "pr", slug: pr[1], number: Number(pr[2]) };
  const task = RECURRING_RE.exec(h);
  if (task) return { kind: "recurring", name: task[1] };
  const service = SERVICE_RE.exec(h);
  if (service) return { kind: "service", name: service[1] };
  const page = PAGE_RE.exec(h);
  if (page) return { kind: "page", id: page[1] };
  return null;
}

const STALE_AGENT_RE = /^#?agent=[^&]*$/;

// What the start page (app/page.tsx) does for each route.
export type HashActs = {
  // Take the hash out of the address, with no new history entry.
  clear: () => void;
  pair: (code: string) => void;
  deviceCode: (code: string) => void;
  reconcile: (agentId: string) => void;
  pr: (pr: { slug: string; number: number }) => void;
  recurring: (name: string) => void;
  service: (name: string) => void;
  page: (id: string) => void;
  // The way back from the account page of "Add your phone" to the set-up step.
  setupPhone: () => void;
  settings: (section: string) => void;
};

// Act on the hash of the address: first clear it, then do the one act of its route. The way back
// to Settings > Devices marks the place (lib/phoneBack) before Settings opens: the card of
// Devices takes the mark and looks for the phone. A hash that is no route changes nothing.
export function applyHashRoute(hash: string, acts: HashActs): HashRoute | null {
  const route = parseHashRoute(hash);
  // A bare "#agent=<id>" is no route (only "&reconcile" is): the address follows what is shown.
  if (!route) { if (STALE_AGENT_RE.test(hash)) acts.clear(); return null; }
  acts.clear();
  switch (route.kind) {
    case "pair": acts.pair(route.code); break;
    case "device-code": acts.deviceCode(route.code); break;
    case "reconcile": acts.reconcile(route.agentId); break;
    case "pr": acts.pr({ slug: route.slug, number: route.number }); break;
    case "recurring": acts.recurring(route.name); break;
    case "service": acts.service(route.name); break;
    case "page": acts.page(route.id); break;
    case "setup-phone": acts.setupPhone(); break;
    case "settings": if (route.section === "devices") markPhoneBack("settings"); acts.settings(route.section); break;
    // #brain=diff (an old Telegram card): the rules are in Settings now.
    case "brain-diff": acts.settings("rules"); break;
  }
  return route;
}
