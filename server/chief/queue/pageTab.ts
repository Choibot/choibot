// server/chief/queue/pageTab.ts — "Open in a new tab" for a ticket's page (rich.ts). The page is
// untrusted, and a tab at the console's own address is next to the person's session: the tab keeps
// every limit of the Queue's frame (src/lib/richTicket.ts). The walls, each pinned by pageTab.test.ts:
//   - the address: /page-tab/<key>. The person's press makes the key (POST /api/queue/:id/page/tab,
//     the person only: gateUser): 32 random bytes as 64 lower-case hex. ONE use: the first GET takes
//     it. It ends after PAGE_TAB_TTL_MS. At most PAGE_TAB_MAX_KEYS live keys (a new key past the cap
//     ends the oldest). In memory only: a restart ends every key. The compare is constant time
//     (serve.ts findKey). A key is never in a log line.
//   - the document: the queue's stored copy, checked again (checkRich), never text from the browser
//     (the browser sends the theme only). It is the frame's own two pages (richDoc): the outer page
//     allows no frame address, so the agent's page in the inner frame (sandbox="") cannot move.
//   - the policy of the answer (PAGE_TAB_CSP), a header, so it holds before the first byte of the
//     page: `sandbox` with no keyword (no script, no form, no popup, no top move, an opaque origin:
//     no cookie and no storage of the console), the frame's policy (RICH_CSP: no request at all, only
//     inline CSS, data: images and data: fonts) and frame-ancestors 'none'.
//   - no referrer, no cache, nosniff, no frame, no cookie. The console opens it with noopener and
//     noreferrer (src/lib/newTab.ts).
// Every answer of GET /page-tab/… is the document (200) or the one miss (404): the same short text
// for each miss (a key of another form, a wrong, used or ended key, a HEAD, another method, an error).
//
// The GET carries no device token (a new tab sends none): the key is the check. The device gate
// lets only this route through with no device (server/frontproxy.ts allowedWithoutDevice); the
// cookie gate (server/auth.ts) and the door still apply: the tab sends the person's own cookie.
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { IncomingMessage } from "node:http";
import { RICH_CSP, richDoc } from "../../../src/lib/richTicket.js";
import { findKey } from "../../sites/serve.js";
import { gateUser, type ChiefGate } from "../gate.js";
import { PAGE_TAB_PREFIX, PAGE_TAB_ROUTE, PAGE_TAB_URL } from "./pageTabAddress.js";
import { checkRich } from "./rich.js";
import { loadLook } from "./shareDoc.js";
import type { QueueStore } from "./store.js";

export const PAGE_TAB_KEY_HEX = 64;
export const PAGE_TAB_TTL_MS = 5 * 60 * 1000;
export const PAGE_TAB_MAX_KEYS = 10;
// The press. The tab's route and address: pageTabAddress.ts.
export const PAGE_TAB_KEY_ROUTE = "/api/queue/:id/page/tab";
const PAGE_TAB_ANY_ROUTE = "/page-tab/*";
export { isPageTabRequest, PAGE_TAB_PREFIX, PAGE_TAB_ROUTE } from "./pageTabAddress.js";

/** The policy of every answer under /page-tab/. Never drop `sandbox` or add a keyword to it. */
export const PAGE_TAB_CSP = `sandbox; ${RICH_CSP}; frame-ancestors 'none'`;
export const PAGE_TAB_MISS = "This link was used or has ended. Open the page again from its ticket.\n";

export function pageTabHeaders(contentType: string): Record<string, string> {
  return {
    "content-security-policy": PAGE_TAB_CSP,
    "content-type": contentType,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "cross-origin-resource-policy": "same-origin",
    "x-robots-tag": "noindex, nofollow",
  };
}

type Entry = { key: string; doc: string; until: number };

export class PageTabKeys {
  // In the order of making: the first is the oldest.
  private readonly keys = new Map<string, Entry>();
  private readonly now: () => number;

  constructor(o: { now?: () => number } = {}) {
    this.now = o.now ?? (() => Date.now());
  }

  mint(doc: string): string {
    const t = this.now();
    this.sweep(t);
    while (this.keys.size >= PAGE_TAB_MAX_KEYS) {
      const oldest = this.keys.keys().next().value;
      if (oldest === undefined) break;
      this.keys.delete(oldest);
    }
    const key = randomBytes(PAGE_TAB_KEY_HEX / 2).toString("hex");
    this.keys.set(key, { key, doc, until: t + PAGE_TAB_TTL_MS });
    return key;
  }

  /** The document of a live key, one time: the key ends here. Else null. */
  take(presented: string): string | null {
    const t = this.now();
    this.sweep(t);
    const e = findKey(presented, this.keys.values(), PAGE_TAB_KEY_HEX);
    if (e === null || e.until <= t) return null;
    this.keys.delete(e.key);
    return e.doc;
  }

  size(): number {
    this.sweep(this.now());
    return this.keys.size;
  }

  private sweep(t: number): void {
    for (const [k, e] of this.keys) if (e.until <= t) this.keys.delete(k);
  }
}

// The console's one store of keys.
export const pageTabKeys = new PageTabKeys();

const themeBody = (b: unknown): "light" | "dark" | null => {
  const t = typeof b === "object" && b !== null ? (b as { theme?: unknown }).theme : undefined;
  return t === "light" || t === "dark" ? t : null;
};

export type PageTabDeps = {
  gate: ChiefGate;
  store: Pick<QueueStore, "get" | "pagePath">;
  // The tests give their own.
  keys?: PageTabKeys;
  // The queue routes' error step (api.ts guard): an error is logged and answers a fixed 500.
  guard?: (fn: PageTabHandler) => PageTabHandler;
};
type PageTabHandler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;

// The requests whose answer is the document: the onSend step below keeps their 200.
const served = new WeakSet<IncomingMessage>();

export function registerPageTab(app: FastifyInstance, d: PageTabDeps): void {
  const keys = d.keys ?? pageTabKeys;
  const guard = d.guard ?? ((fn: PageTabHandler) => fn);

  // The press: the person only. The answer: {url: "/page-tab/<key>"}.
  app.post(PAGE_TAB_KEY_ROUTE, guard(async (req, reply) => {
    if (!(await gateUser(d.gate, req, reply))) return reply;
    const theme = themeBody(req.body);
    if (theme === null) return reply.code(400).send({ error: "The request was not understood." });
    const item = await d.store.get((req.params as { id: string }).id);
    if (!item?.html) return reply.code(404).send({ error: "This ticket has no page." });
    let source: string;
    try {
      source = await readFile(d.store.pagePath(item.id), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return reply.code(404).send({ error: "This ticket has no page." });
      throw e;
    }
    const c = checkRich(source);
    if (!c.ok) return reply.code(422).send({ error: "The page of this ticket did not pass the check." });
    const look = await loadLook();
    const doc = richDoc(c.page, { theme, tokens: look[theme], fontCss: look.fontCss, tab: { title: item.title } });
    return reply.header("cache-control", "no-store").send({ url: `${PAGE_TAB_PREFIX}${keys.mint(doc)}` });
  }));

  const miss = (reply: FastifyReply): FastifyReply => reply.code(404).send(PAGE_TAB_MISS);
  // Any error on these routes: the miss.
  const errorHandler = (_err: FastifyError, _req: FastifyRequest, reply: FastifyReply) => { void miss(reply); };
  // The last step of each answer: only this route's headers (an app hook's header, a cookie, goes),
  // and a status other than the document's 200 is the miss.
  const onSend = async (req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    for (const name of Object.keys(reply.getHeaders())) reply.removeHeader(name);
    if (served.has(req.raw) && reply.statusCode === 200) {
      reply.headers(pageTabHeaders("text/html; charset=utf-8"));
      return payload;
    }
    reply.code(404).headers(pageTabHeaders("text/plain; charset=utf-8"));
    return PAGE_TAB_MISS;
  };

  app.get(PAGE_TAB_ROUTE, { errorHandler, onSend }, async (req, reply) => {
    // A HEAD (Fastify answers it with this route) never takes the key.
    if (req.method !== "GET") return miss(reply);
    const m = PAGE_TAB_URL.exec(req.raw.url ?? "");
    const doc = m ? keys.take(m[1]!) : null;
    if (doc === null) return miss(reply);
    served.add(req.raw);
    return reply.code(200).send(doc);
  });

  app.all(PAGE_TAB_ANY_ROUTE, { errorHandler, onSend }, async (_req, reply) => miss(reply));
}
