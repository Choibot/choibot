// src/lib/sites.test.ts — the page's side of the kept sites: the status line, the words of a row,
// Remove in two presses, the section's first frame, its place in the list, and the two calls.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOADING } from "./settings";
import {
  ADDRESS_STEP, addSiteName, canShare, checkedLine, checkName, connectTunnel, CONNECTED, DELETE_IN_CLOUDFLARE, disconnectTunnel, type DomainView,
  fetchSites, fetchSiteWarnings, GETTING_PROGRAM, HOW_STEPS, isDnsName, isShareLink, isSharedIn, LINKS_NAME, linksNameOf, NAME_UNTILS,
  nameUntilText, nameUrl, namesOfSite, publicAtLine, OWN_DOMAIN_TEXT, OWN_DOMAIN_TITLE, ownMode, PUBLIC_AT, removeName, removeSite, removeWords,
  saveLinksName, SEARCH_ENGINES, setSharing, SHARE_TEXT, shareSite, shareUntilChoices, SHARED_LINKS_STOP, sharedCountLine, sharedUntilText,
  SHARING_NEEDS, SHARING_TEXT, SITE_NAMES_TITLE, siteNamesOf, siteRowFacts, sitesStatus, stopAllSharing, stopSharing,
  STOP_ALL_SHARING as STOP_ALL, TEST_LINK_TEXT, TEST_LINKS_STOP, testLinksLive, TOKEN_SAVED, TOKEN_STEP, tunnelAgain, UNTIL_WORDS,
  type SiteRow,
} from "./sites";
import { siteWarningLine } from "../../server/sites/summary";

// The list of sections reaches the console's fonts (next/font, which runs only in the app's build).
vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

// Local time, as the page shows it (the tests pass in any time zone).
const KEPT = new Date(2026, 10, 29, 10, 0).getTime();
const row = (o: Partial<SiteRow> = {}): SiteRow => ({
  id: "s00000001", title: "Landing page", agentId: "agent-5f2a91c0", agentName: "Shop front", created: KEPT - 60_000, keptAt: KEPT,
  state: "kept", files: 12, bytes: 340 * 1024, ...o,
});

describe("a shared site in the list", () => {
  it("true only for a row of that id with a share; false with no list", () => {
    const rows = [row(), row({ id: "s00000002", share: { until: KEPT + 60_000, link: null } })];
    expect(isSharedIn({ rows }, "s00000002")).toBe(true);
    expect(isSharedIn({ rows }, "s00000001")).toBe(false);
    expect(isSharedIn({ rows }, "s00000009")).toBe(false);
    for (const r of [null, { off: true as const }, { error: "x" }]) expect(isSharedIn(r, "s00000002")).toBe(false);
  });
});

describe("the status line", () => {
  it("loading, off, an error, none, a count", () => {
    expect(sitesStatus(null)).toEqual(LOADING);
    expect(sitesStatus({ off: true })).toEqual({ tone: "off", text: "Not set up: sites are off on this console" });
    expect(sitesStatus({ error: "failed (500)" })).toEqual({ tone: "err", text: "Cannot read the sites: failed (500)" });
    expect(sitesStatus({ rows: [] })).toEqual({ tone: "off", text: "No sites" });
    expect(sitesStatus({ rows: [row()] })).toEqual({ tone: "ok", text: "1 site" });
    expect(sitesStatus({ rows: [row(), row({ id: "s00000002" })] })).toEqual({ tone: "ok", text: "2 sites" });
  });
});

describe("the words of a row", () => {
  it("the facts: files, size, the agent, the day it was kept", () => {
    expect(siteRowFacts(row())).toBe('12 files · 340 KB · by "Shop front" · kept 29 Nov');
    expect(siteRowFacts(row({ files: 1, bytes: 900 }))).toBe('1 file · 900 B · by "Shop front" · kept 29 Nov');
    // An agent with no name: its id.
    expect(siteRowFacts(row({ agentName: " " }))).toBe('12 files · 340 KB · by "agent-5f2a91c0" · kept 29 Nov');
    expect(siteRowFacts(row({ keptAt: null }))).toBe('12 files · 340 KB · by "Shop front"');
  });

  it("Remove: after the first press, the button and its label say what the second press does", () => {
    expect(removeWords("Landing page", false)).toEqual({ text: "Remove", label: "Remove Landing page" });
    expect(removeWords("Landing page", true)).toEqual({ text: "Yes, remove", label: "Confirm remove Landing page" });
  });
});

describe("the section", () => {
  const props = { phone: false, go: () => {}, has: () => false };
  const draw = async (read: { rows: SiteRow[] } | { off: true }) => {
    const { SitesSettings, sitesSeen } = await import("../components/settings/SitesSettings");
    sitesSeen.set("sites", read);
    return renderToStaticMarkup(createElement(SitesSettings, props as never));
  };
  const count = (html: string, text: string) => html.split(text).length - 1;

  it("is in Add-ons, after Share outside", async () => {
    const { SETTINGS_SECTIONS } = await import("../components/settings/sections");
    const ids = SETTINGS_SECTIONS.map((d) => d.id);
    expect(ids.indexOf("sites")).toBe(ids.indexOf("share") + 1);
    expect(SETTINGS_SECTIONS.find((d) => d.id === "sites")).toMatchObject({ label: "Sites", group: "Add-ons" });
  });

  it("the status line first, then the text, then one row per site: title, Private, facts, Remove", async () => {
    const { SITES_TEXT } = await import("../components/settings/SitesSettings");
    const html = await draw({ rows: [row(), row({ id: "s00000002", title: "Docs", files: 3, bytes: 2048, keptAt: KEPT })] });
    expect(html.indexOf('role="status"')).toBeLessThan(html.indexOf(SITES_TEXT));
    expect(count(html, SITES_TEXT)).toBe(1);
    expect(count(html, ">Private<")).toBe(2);
    expect(html).toContain("12 files · 340 KB · by &quot;Shop front&quot; · kept 29 Nov");
    expect(html).toContain("3 files · 2 KB · by &quot;Shop front&quot; · kept 29 Nov");
    expect(html).toContain('aria-label="Remove Landing page"');
    expect(html).toContain('aria-label="Remove Docs"');
    expect(count(html, ">Remove</button>")).toBe(2);
    expect(html).toContain("2 sites");
  });

  it("an empty list: No sites one time, and one short line", async () => {
    const { SITES_EMPTY } = await import("../components/settings/SitesSettings");
    const html = await draw({ rows: [] });
    expect(count(html, "No sites")).toBe(1);
    expect(count(html, SITES_EMPTY)).toBe(1);
    expect(html).not.toContain(">Remove</button>");
  });

  it("off: the status line and the text, no list", async () => {
    const { SITES_EMPTY } = await import("../components/settings/SitesSettings");
    const html = await draw({ off: true });
    expect(html).toContain("Not set up: sites are off on this console");
    expect(html).not.toContain(SITES_EMPTY);
  });

  it("the site's title is text: no markup comes through", async () => {
    const html = await draw({ rows: [row({ title: "<img src=x onerror=alert(1)>", agentName: "<b>x</b>" })] });
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
  });
});

describe("the calls", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (res: Response | (() => never)) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => (typeof res === "function" ? res() : res));
    globalThis.fetch = f as unknown as typeof fetch;
    return f;
  };

  it("reads the list", async () => {
    const f = stub(json(200, { sites: [row()] }));
    expect(await fetchSites()).toEqual({ rows: [row()] });
    expect(f.mock.calls[0]![0]).toBe("/api/sites");
  });

  it("off: no routes (404), no chief (403 needs-chief), no store (503); another failure is an error", async () => {
    stub(json(404, { error: "Not Found" }));
    expect(await fetchSites()).toEqual({ off: true });
    stub(json(403, { error: "needs-chief", text: "Actions need a paired device" }));
    expect(await fetchSites()).toEqual({ off: true });
    stub(json(503, { error: "Sites are not available on this console." }));
    expect(await fetchSites()).toEqual({ off: true });
    stub(json(500, { error: "internal error" }));
    expect(await fetchSites()).toEqual({ error: "internal error" });
    stub(() => { throw new Error("offline"); });
    expect(await fetchSites()).toEqual({ error: "the console did not answer" });
  });

  it("removes: a POST to the site's remove route; a refusal gives the server's text", async () => {
    const f = stub(json(200, { ok: true, id: "s00000001" }));
    expect(await removeSite("s00000001")).toEqual({ ok: true });
    expect(f.mock.calls[0]![0]).toBe("/api/sites/s00000001/remove");
    expect(f.mock.calls[0]![1]?.method).toBe("POST");
    stub(json(404, { error: "No such site." }));
    expect(await removeSite("s00000001")).toEqual({ ok: false, error: "No such site." });
  });

  it("a bad id is not sent", async () => {
    const f = stub(json(200, { ok: true }));
    for (const bad of ["", "S00000001", "s0000000", "../x", "s00000001/../y"]) {
      expect((await removeSite(bad)).ok, bad).toBe(false);
    }
    expect(f).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- sharing with a link (spec 4d)

const FORBIDDEN = /sandbox|container|isolated|encrypted|vault|\bsafe\b/i;
const UNTIL = new Date(2026, 10, 30, 14, 0).getTime();
const LINK = "https://quick-word.trycloudflare.com/0123456789abcdef0123456789abcdef/";

describe("the words of sharing", () => {
  it("the end date: local day and time", () => {
    expect(sharedUntilText(UNTIL)).toBe("Shared until 30 Nov 14:00");
    expect(sharedUntilText(new Date(2026, 11, 1, 9, 5).getTime())).toBe("Shared until 1 Dec 09:05");
  });

  it("the Server page's line", () => {
    expect(sharedCountLine(1)).toBe("1 site is shared.");
    expect(sharedCountLine(3)).toBe("3 sites are shared.");
  });

  it("a warning's line, as the ticket says it", () => {
    expect(siteWarningLine({ kind: "key", file: "app.js" })).toBe("a key in app.js");
    expect(siteWarningLine({ kind: "password", file: "a.html" })).toBe("a password in a.html");
    expect(siteWarningLine({ kind: "email", file: "about.html" })).toBe("an e-mail address in about.html");
    expect(siteWarningLine({ kind: "top-links", file: "index.html" })).toBe("links from the top (/…) in index.html");
    expect(checkedLine({ kind: "email", file: "about.html" })).toBe("I checked: an e-mail address in about.html");
  });

  it("Share is on only when every box is on (no warning: on)", () => {
    expect(canShare([])).toBe(true);
    expect(canShare([true, true])).toBe(true);
    expect(canShare([true, false])).toBe(false);
    expect(canShare(null)).toBe(false);
  });

  it("no forbidden word", () => {
    for (const w of [SHARING_TEXT, SHARING_NEEDS, GETTING_PROGRAM, SHARE_TEXT, TEST_LINK_TEXT, sharedUntilText(UNTIL), sharedCountLine(2)]) {
      expect(w).not.toMatch(FORBIDDEN);
    }
  });
});

describe("the sharing calls", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (res: Response | (() => never)) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => (typeof res === "function" ? res() : res));
    globalThis.fetch = f as unknown as typeof fetch;
    return f;
  };
  const sent = (f: ReturnType<typeof stub>, i = 0) => ({ url: f.mock.calls[i]![0], method: f.mock.calls[i]![1]?.method, body: f.mock.calls[i]![1]?.body });

  it("the list carries the switch and each shared row's link", async () => {
    const shared = { ...row(), share: { until: UNTIL, link: LINK } };
    stub(json(200, { sites: [shared], sharing: { on: true, ready: true } }));
    expect(await fetchSites()).toEqual({ rows: [shared], sharing: { on: true, ready: true } });
    // A switch of another form is not used.
    stub(json(200, { sites: [row()], sharing: { on: "yes" } }));
    expect(await fetchSites()).toEqual({ rows: [row()] });
    // Sharing did not start at the console start: the error and its cause.
    const off = { on: true, ready: true, error: "Sharing did not start.", cause: "The old tunnel did not stop." };
    stub(json(200, { sites: [row()], sharing: off }));
    expect(await fetchSites()).toEqual({ rows: [row()], sharing: off });
    stub(json(200, { sites: [row()], sharing: { on: true, ready: true, error: 1, cause: "x" } }));
    expect(await fetchSites()).toEqual({ rows: [row()], sharing: { on: true, ready: true } });
  });

  it("the switch: on and off; a tunnel error gives its cause", async () => {
    let f = stub(json(200, { ok: true, on: true }));
    expect(await setSharing(true)).toEqual({ ok: true });
    expect(sent(f)).toEqual({ url: "/api/sites/sharing", method: "POST", body: JSON.stringify({ on: true }) });
    f = stub(json(200, { ok: true, on: false }));
    expect(await setSharing(false)).toEqual({ ok: true });
    expect(sent(f).body).toBe(JSON.stringify({ on: false }));
    stub(json(502, { error: "Sharing did not start.", cause: "The tunnel program did not download." }));
    expect(await setSharing(true)).toEqual({ ok: false, error: "Sharing did not start.", cause: "The tunnel program did not download." });
    stub(json(409, { error: "Sharing needs strong protection. See the Server page." }));
    expect(await setSharing(true)).toEqual({ ok: false, error: "Sharing needs strong protection. See the Server page." });
    stub(() => { throw new Error("offline"); });
    expect(await setSharing(true)).toEqual({ ok: false, error: "The console did not answer" });
  });

  it("share: the end date and the checks go; the answer is the link", async () => {
    const f = stub(json(200, { until: UNTIL, link: LINK }));
    expect(await shareSite("s00000001", "7d", true)).toEqual({ ok: true, until: UNTIL, link: LINK });
    expect(sent(f)).toEqual({ url: "/api/sites/s00000001/share", method: "POST", body: JSON.stringify({ until: "7d", checked: true }) });
    stub(json(409, { error: "Check each warning of this site first." }));
    expect(await shareSite("s00000001", "24h", false)).toEqual({ ok: false, error: "Check each warning of this site first." });
    // An answer of another form is not used.
    stub(json(200, { until: UNTIL, link: "javascript:alert(1)" }));
    expect((await shareSite("s00000001", "24h", false)).ok).toBe(false);
  });

  it("stop one, stop all", async () => {
    let f = stub(json(200, { ok: true, stopped: true }));
    expect(await stopSharing("s00000001")).toEqual({ ok: true });
    expect(sent(f)).toMatchObject({ url: "/api/sites/s00000001/stop", method: "POST" });
    f = stub(json(200, { ok: true, stopped: 2 }));
    expect(await stopAllSharing()).toEqual({ ok: true });
    expect(sent(f)).toMatchObject({ url: "/api/sites/stop-all", method: "POST" });
    stub(json(503, { error: "Sites are not available on this console." }));
    expect(await stopAllSharing()).toEqual({ ok: false, error: "Sites are not available on this console." });
  });

  it("the warnings of one site (the share dialog's boxes)", async () => {
    const warnings = [{ kind: "email", file: "about.html" }];
    const f = stub(json(200, { ...row(), fileList: [], warnings }));
    expect(await fetchSiteWarnings("s00000001")).toEqual({ ok: true, warnings });
    expect(sent(f).url).toBe("/api/sites/s00000001");
    stub(json(404, { error: "No such site." }));
    expect(await fetchSiteWarnings("s00000001")).toEqual({ ok: false, error: "No such site." });
  });

  it("a bad id is not sent", async () => {
    const f = stub(json(200, { ok: true }));
    expect((await shareSite("../x", "24h", true)).ok).toBe(false);
    expect((await stopSharing("../x")).ok).toBe(false);
    expect((await fetchSiteWarnings("../x")).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("the section with sharing", () => {
  const props = { phone: false, go: () => {}, has: () => false };
  const count = (html: string, text: string) => html.split(text).length - 1;
  const draw = async (rows: SiteRow[], sharing: { on: boolean; ready: boolean; error?: string; cause?: string }) => {
    const { SitesSettings, sitesSeen } = await import("../components/settings/SitesSettings");
    sitesSeen.set("sites", { rows, sharing });
    return renderToStaticMarkup(createElement(SitesSettings, props as never));
  };
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  const text = (html: string) => html.replace(/<[^>]+>/g, " ");

  it("off: the switch row at the top, Turn on, no Share", async () => {
    const html = await draw([row()], { on: false, ready: true });
    expect(html.indexOf(">Sharing<")).toBeLessThan(html.indexOf("Landing page"));
    expect(html).toContain(">Off<");
    expect(count(html, SHARING_TEXT)).toBe(1);
    expect(buttons(html)).toEqual(["Turn on", "Look at it", "Remove"]);
  });

  it("on: Turn off, and Share on each kept row", async () => {
    const html = await draw([row(), row({ id: "s00000002", title: "Docs" })], { on: true, ready: true });
    expect(html).toContain(">On<");
    expect(buttons(html)).toEqual(["Turn off", "Look at it", "Share", "Remove", "Look at it", "Share", "Remove"]);
    expect(html).toContain('aria-label="Share Docs"');
    expect(html).not.toContain("Stop all sharing");
  });

  it("not ready: the line to the Server page, no button, no Share", async () => {
    const html = await draw([row()], { on: true, ready: false });
    expect(text(html)).toContain("Sharing needs strong protection.");
    expect(html).not.toContain(">Turn on<");
    expect(html).not.toContain(">Turn off<");
    expect(html).not.toContain(">Share<");
    expect(buttons(html)).toEqual(["Look at it", "Remove"]);
    // With the page's way to the Server page: a link.
    const { SitesSettings } = await import("../components/settings/SitesSettings");
    const linked = renderToStaticMarkup(createElement(SitesSettings, { ...props, openServer: () => {} } as never));
    expect(buttons(linked)).toEqual(["See the Server page.", "Look at it", "Remove"]);
  });

  it("sharing did not start at the console start: the two lines, Off, no Turn on, no Share; Turn off while on", async () => {
    const lines = { error: "Sharing did not start.", cause: "The old tunnel did not stop." };
    for (const on of [false, true]) {
      const html = await draw([row()], { on, ready: true, ...lines });
      expect(text(html)).toContain("Sharing did not start.");
      expect(text(html)).toContain("The old tunnel did not stop.");
      expect(html).toContain('role="alert"');
      expect(html).toContain(">Off<");
      expect(html).not.toContain(SHARING_TEXT);
      expect(buttons(html)).toEqual(on ? ["Turn off", "Look at it", "Remove"] : ["Look at it", "Remove"]);
      expect(text(html)).not.toMatch(FORBIDDEN);
    }
  });

  it("shared rows: the end date, the link with Copy, Stop sharing; under the list the test-link line one time and Stop all sharing", async () => {
    const html = await draw([row({ share: { until: UNTIL, link: LINK } } as Partial<SiteRow>), row({ id: "s00000002", title: "Docs" }),
      row({ id: "s00000003", title: "Notes", share: { until: UNTIL + 86_400_000, link: LINK.replace(/\/$/, "x/") } } as Partial<SiteRow>)], { on: true, ready: true });
    expect(html).toContain("Shared until 30 Nov 14:00");
    expect(html).toContain(`href="${LINK}"`);
    // The link shows on one line, cut with an ellipsis: the full link is also in its title.
    expect(html).toContain(`href="${LINK}" title="${LINK}"`);
    expect(html).toContain('rel="noreferrer noopener"');
    expect(count(html, TEST_LINK_TEXT)).toBe(1);
    expect(buttons(html)).toEqual(["Turn off", "Copy", "Look at it", "Stop sharing", "Remove", "Look at it", "Share", "Remove", "Copy", "Look at it", "Stop sharing", "Remove", "Stop all sharing"]);
    expect(count(html, ">Private<")).toBe(1);
    expect(text(html)).not.toMatch(FORBIDDEN);
  });

  it("the switch row's states: working, error with its cause and Try again", async () => {
    const { SharingRowView } = await import("../components/settings/SitesSettings");
    const draw1 = (phase: unknown, sharing = { on: false, ready: true }) =>
      renderToStaticMarkup(createElement(SharingRowView, { sharing, phase, onTurn: () => {} } as never));
    const working = draw1({ t: "working", on: true });
    expect(buttons(working)).toEqual([GETTING_PROGRAM]);
    expect(working).toMatch(/<button[^>]*disabled=""[^>]*>Getting the tunnel program…/);
    const err = draw1({ t: "error", error: "Sharing did not start.", cause: "The tunnel program did not download." });
    expect(text(err)).toContain("Sharing did not start.");
    expect(text(err)).toContain("The tunnel program did not download.");
    expect(buttons(err)).toEqual(["Try again"]);
    expect(err).not.toContain(SHARING_TEXT);
  });

  it("the share dialog: the title, the line, Until, one box per warning; Share off until each box is on", async () => {
    const { ShareDialogView } = await import("../components/settings/SitesSettings");
    const base = { title: "Landing page", until: "24h", onUntil: () => {}, onCheck: () => {}, busy: false, error: "", onShare: () => {}, onCancel: () => {} };
    const warnings = [{ kind: "email", file: "about.html" }, { kind: "key", file: "app.js" }];
    const some = renderToStaticMarkup(createElement(ShareDialogView, { ...base, warnings, checked: [true, false] } as never));
    expect(some).toContain("Share &quot;Landing page&quot;");
    expect(count(some, SHARE_TEXT)).toBe(1);
    expect(some).toContain("24 hours");
    expect(some).toContain("7 days");
    expect(some).toMatch(/value="24h"[^>]*checked=""|checked=""[^>]*value="24h"/);
    expect(count(some, 'type="checkbox"')).toBe(2);
    expect(some).toContain("I checked: an e-mail address in about.html");
    expect(some).toContain("I checked: a key in app.js");
    expect(some).toMatch(/<button[^>]*disabled=""[^>]*>Share<\/button>/);
    expect(buttons(some)).toEqual(["Share", "Cancel"]);
    const all = renderToStaticMarkup(createElement(ShareDialogView, { ...base, warnings, checked: [true, true] } as never));
    expect(all).not.toMatch(/<button[^>]*disabled=""[^>]*>Share<\/button>/);
    const none = renderToStaticMarkup(createElement(ShareDialogView, { ...base, warnings: [], checked: [] } as never));
    expect(none).not.toContain('type="checkbox"');
    expect(none).not.toMatch(/<button[^>]*disabled=""[^>]*>Share<\/button>/);
    // The warnings not read yet: Share stays off.
    const loading = renderToStaticMarkup(createElement(ShareDialogView, { ...base, warnings: null, checked: [] } as never));
    expect(loading).toMatch(/<button[^>]*disabled=""[^>]*>Share<\/button>/);
    expect(text(some + all + none)).not.toMatch(FORBIDDEN);
  });

  it("the title is text in the dialog too", async () => {
    const { ShareDialogView } = await import("../components/settings/SitesSettings");
    const html = renderToStaticMarkup(createElement(ShareDialogView, {
      title: "<img src=x onerror=alert(1)>", warnings: [{ kind: "key", file: "<b>x</b>" }], checked: [false], until: "24h",
      onUntil: () => {}, onCheck: () => {}, busy: false, error: "", onShare: () => {}, onCancel: () => {},
    } as never));
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
  });
});

// ---------------------------------------------------------------- the own domain (spec 5)

const ADDRESS = "unix:/var/lib/console/sites/tunnel/listener.sock";
const OWN_LINK = "https://sites.example.com/0123456789abcdef0123456789abcdef/";
const domain = (o: Partial<DomainView> = {}): DomainView => ({ token: false, tunnel: "off", address: ADDRESS, names: [], ...o });
const linksName = { host: "sites.example.com", site: "links", until: null, index: false };
const wwwName = { host: "www.example.com", site: "s00000001", until: null, index: true };

describe("the words and rules of the own domain", () => {
  it("a share link: a test link or a link on the name for links; nothing else", () => {
    expect(isShareLink(LINK)).toBe(true);
    expect(isShareLink(OWN_LINK)).toBe(true);
    expect(isShareLink("https://sites.example.com/0123456789abcdef0123456789abcdef")).toBe(false);
    expect(isShareLink("http://sites.example.com/0123456789abcdef0123456789abcdef/")).toBe(false);
    expect(isShareLink("https://sites.example.com/0123456789ABCDEF0123456789abcdef/")).toBe(false);
    expect(isShareLink("https://sites.example.com:8443/0123456789abcdef0123456789abcdef/")).toBe(false);
    expect(isShareLink("https://user@sites.example.com/0123456789abcdef0123456789abcdef/")).toBe(false);
    expect(isShareLink("https://localhost/0123456789abcdef0123456789abcdef/")).toBe(false);
    expect(isShareLink("javascript:alert(1)")).toBe(false);
    expect(isShareLink(1)).toBe(false);
  });

  it("a DNS name: lower case, a dot, good labels, no all-digit last label", () => {
    for (const ok of ["www.example.com", "sites.example.co.uk", "a-b.example.com", "x1.example.io"]) expect(isDnsName(ok)).toBe(true);
    for (const bad of ["example", "WWW.example.com", "-a.example.com", "a-.example.com", "a..example.com", "10.0.0.1", "a.example.com/x",
      "a.example.com:80", "", `${"a".repeat(64)}.example.com`, " www.example.com"]) expect(isDnsName(bad)).toBe(false);
  });

  it("the end words; 30 days only in the own mode (a token and a name for links)", () => {
    expect(NAME_UNTILS.map((u) => UNTIL_WORDS[u])).toEqual(["24 hours", "7 days", "30 days", "I stop it"]);
    expect(shareUntilChoices(undefined)).toEqual(["24h", "7d"]);
    expect(shareUntilChoices(domain())).toEqual(["24h", "7d"]);
    expect(shareUntilChoices(domain({ token: true, tunnel: "connected" }))).toEqual(["24h", "7d"]);
    expect(shareUntilChoices(domain({ token: true, tunnel: "connected", names: [wwwName] }))).toEqual(["24h", "7d"]);
    expect(shareUntilChoices(domain({ token: true, tunnel: "connected", names: [linksName] }))).toEqual(["24h", "7d", "30d"]);
    // A name for links with no token (after a Disconnect): not the own mode.
    expect(shareUntilChoices(domain({ names: [linksName] }))).toEqual(["24h", "7d"]);
    expect(ownMode(domain({ names: [linksName] }))).toBe(false);
    expect(ownMode(domain({ token: true, tunnel: "stopped", names: [linksName] }))).toBe(true);
  });

  it("the names: the name for links, the names of one site, the names of a site", () => {
    const d = domain({ token: true, tunnel: "connected", names: [linksName, wwwName, { ...wwwName, host: "shop.example.com", site: "s00000002" }] });
    expect(linksNameOf(d)).toBe("sites.example.com");
    expect(siteNamesOf(d).map((n) => n.host)).toEqual(["www.example.com", "shop.example.com"]);
    expect(namesOfSite(d, "s00000001").map((n) => n.host)).toEqual(["www.example.com"]);
    expect(namesOfSite(d, "s00000009")).toEqual([]);
    // No token: no name counts.
    expect(linksNameOf(domain({ names: [linksName] }))).toBeNull();
    expect(siteNamesOf(domain({ names: [wwwName] }))).toEqual([]);
    expect(linksNameOf(undefined)).toBeNull();
    expect(nameUrl("www.example.com")).toBe("https://www.example.com");
  });

  it("test links are live: a share and no token", () => {
    const shared = row({ share: { until: UNTIL, link: LINK } } as Partial<SiteRow>);
    expect(testLinksLive([row(), shared], domain())).toBe(true);
    expect(testLinksLive([row(), shared], undefined)).toBe(true);
    expect(testLinksLive([row()], domain())).toBe(false);
    expect(testLinksLive([shared], domain({ token: true, tunnel: "connected" }))).toBe(false);
  });

  it("the end of a site's name, and its row", () => {
    expect(nameUntilText(null)).toBe("until you stop it");
    expect(nameUntilText(UNTIL)).toBe("until 30 Nov 14:00");
    expect(publicAtLine(wwwName)).toBe("Public at https://www.example.com · until you stop it");
    expect(publicAtLine({ host: "www.example.com", until: UNTIL })).toBe("Public at https://www.example.com · until 30 Nov 14:00");
  });

  it("no forbidden word", () => {
    for (const w of [OWN_DOMAIN_TITLE, OWN_DOMAIN_TEXT, TOKEN_STEP, ...HOW_STEPS, ADDRESS_STEP, TOKEN_SAVED, CONNECTED, LINKS_NAME,
      SITE_NAMES_TITLE, SEARCH_ENGINES, PUBLIC_AT, TEST_LINKS_STOP, DELETE_IN_CLOUDFLARE, SHARED_LINKS_STOP, ...Object.values(UNTIL_WORDS)]) {
      expect(w).not.toMatch(FORBIDDEN);
    }
  });

  it("How: Cloudflare's menu names, the install command, the token's later place, the route", () => {
    const how = HOW_STEPS.join(" ");
    for (const w of ["Networking > Tunnels > Create a tunnel", "Create Tunnel", "install command", "Overview", "Tunnel token", "Routes",
      "Add route > Published application", "Service URL"]) expect(how).toContain(w);
  });
});

describe("the own domain calls", () => {
  const real = globalThis.fetch;
  afterEach(() => { globalThis.fetch = real; });
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const stub = (res: Response | (() => never)) => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => (typeof res === "function" ? res() : res));
    globalThis.fetch = f as unknown as typeof fetch;
    return f;
  };
  const sent = (f: ReturnType<typeof stub>, i = 0) => ({ url: f.mock.calls[i]![0], method: f.mock.calls[i]![1]?.method, body: f.mock.calls[i]![1]?.body });
  const TOKEN = btoa(JSON.stringify({ a: "a", t: "t", s: "s" }));

  it("the list carries the domain; a domain of another form is dropped; a bad name is left out", async () => {
    const d = domain({ token: true, tunnel: "connected", names: [linksName, wwwName] });
    stub(json(200, { sites: [row()], sharing: { on: true, ready: true }, domain: d }));
    expect(await fetchSites()).toEqual({ rows: [row()], sharing: { on: true, ready: true }, domain: d });
    const stopped = { ...domain({ token: true, tunnel: "stopped" }), error: "The tunnel program stopped." };
    stub(json(200, { sites: [], sharing: { on: true, ready: true }, domain: stopped }));
    expect(await fetchSites()).toEqual({ rows: [], sharing: { on: true, ready: true }, domain: stopped });
    for (const bad of [{ ...d, token: "yes" }, { ...d, tunnel: "up" }, { ...d, address: 1 }, { ...d, names: {} }, "x", null]) {
      stub(json(200, { sites: [], sharing: { on: true, ready: true }, domain: bad }));
      expect(await fetchSites()).toEqual({ rows: [], sharing: { on: true, ready: true } });
    }
    const names = [linksName, { ...wwwName, host: "<b>x</b>" }, { ...wwwName, host: "a.example.com", site: "../x" }, { ...wwwName, host: "b.example.com", until: "x" }, wwwName];
    stub(json(200, { sites: [], sharing: { on: true, ready: true }, domain: { ...d, names } }));
    expect(await fetchSites()).toEqual({ rows: [], sharing: { on: true, ready: true }, domain: { ...d, names: [linksName, wwwName] } });
  });

  it("connect, replace, again, disconnect: the body shapes; the token only in the body", async () => {
    let f = stub(json(200, { ok: true, domain: domain({ token: true, tunnel: "connected" }) }));
    expect(await connectTunnel(`  ${TOKEN} `, false)).toEqual({ ok: true });
    expect(sent(f)).toEqual({ url: "/api/sites/tunnel", method: "POST", body: JSON.stringify({ action: "connect", token: TOKEN }) });
    f = stub(json(200, { ok: true, domain: domain({ token: true, tunnel: "connected" }) }));
    expect(await connectTunnel(TOKEN, true)).toEqual({ ok: true });
    expect(sent(f).body).toBe(JSON.stringify({ action: "replace", token: TOKEN }));
    f = stub(json(200, { ok: true, domain: domain({ token: true, tunnel: "connected" }) }));
    expect(await tunnelAgain()).toEqual({ ok: true });
    expect(sent(f).body).toBe(JSON.stringify({ action: "again" }));
    f = stub(json(200, { ok: true, domain: domain() }));
    expect(await disconnectTunnel()).toEqual({ ok: true });
    expect(sent(f).body).toBe(JSON.stringify({ action: "disconnect" }));
    stub(json(400, { error: "Cloudflare did not accept this token." }));
    expect(await connectTunnel(TOKEN, false)).toEqual({ ok: false, error: "Cloudflare did not accept this token." });
    stub(() => { throw new Error("offline"); });
    expect(await connectTunnel(TOKEN, false)).toEqual({ ok: false, error: "The console did not answer" });
    // An empty field is not sent.
    f = stub(json(200, { ok: true }));
    expect(await connectTunnel("   ", false)).toEqual({ ok: false, error: "This is not a tunnel token." });
    expect(f).not.toHaveBeenCalled();
  });

  it("the names: links, one site, remove, check", async () => {
    let f = stub(json(200, { ok: true, host: "sites.example.com", until: null }));
    expect(await saveLinksName(" sites.example.com ")).toEqual({ ok: true });
    expect(sent(f)).toEqual({ url: "/api/sites/names", method: "POST", body: JSON.stringify({ host: "sites.example.com", site: "links" }) });
    f = stub(json(200, { ok: true, host: "www.example.com", until: null }));
    expect(await addSiteName({ host: "www.example.com", site: "s00000001", until: "stop", index: true, checked: false })).toEqual({ ok: true });
    expect(sent(f).body).toBe(JSON.stringify({ host: "www.example.com", site: "s00000001", until: "stop", index: true, checked: false }));
    stub(json(409, { error: "5 names are in use. Remove one first." }));
    expect(await addSiteName({ host: "a.example.com", site: "s00000001", until: "24h", index: false, checked: true })).toEqual({ ok: false, error: "5 names are in use. Remove one first." });
    f = stub(json(200, { ok: true }));
    expect(await removeName("www.example.com")).toEqual({ ok: true });
    expect(sent(f)).toEqual({ url: "/api/sites/names/www.example.com/remove", method: "POST", body: "{}" });
    f = stub(json(200, { ok: true, reaches: false, line: "This name does not reach your sites yet." }));
    expect(await checkName("www.example.com")).toEqual({ ok: true, reaches: false, line: "This name does not reach your sites yet." });
    expect(sent(f)).toEqual({ url: "/api/sites/names/www.example.com/check", method: "POST", body: "{}" });
    stub(json(409, { error: "The tunnel is not connected." }));
    expect(await checkName("www.example.com")).toEqual({ ok: false, error: "The tunnel is not connected." });
    stub(json(200, { ok: true, reaches: "yes" }));
    expect((await checkName("www.example.com")).ok).toBe(false);
  });

  it("share for 30 days: the link on the name for links", async () => {
    const f = stub(json(200, { until: UNTIL, link: OWN_LINK }));
    expect(await shareSite("s00000001", "30d", true)).toEqual({ ok: true, until: UNTIL, link: OWN_LINK });
    expect(sent(f).body).toBe(JSON.stringify({ until: "30d", checked: true }));
  });

  it("a bad id or name is not sent", async () => {
    const f = stub(json(200, { ok: true }));
    expect((await addSiteName({ host: "www.example.com", site: "../x", until: "24h", index: false, checked: false })).ok).toBe(false);
    expect((await removeName("../../x")).ok).toBe(false);
    expect((await checkName("a/b.example.com")).ok).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });
});

describe("the section with the own domain", () => {
  const props = { phone: false, go: () => {}, has: () => false };
  const count = (html: string, text: string) => html.split(text).length - 1;
  const ON = { on: true, ready: true };
  const draw = async (rows: SiteRow[], sharing: { on: boolean; ready: boolean; error?: string; cause?: string }, d?: DomainView) => {
    const { SitesSettings, sitesSeen } = await import("../components/settings/SitesSettings");
    sitesSeen.set("sites", { rows, sharing, ...(d ? { domain: d } : {}) });
    return renderToStaticMarkup(createElement(SitesSettings, props as never));
  };
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/\s+/g, " ");
  // The block "Your own domain": from its title to the next block.
  const block = (html: string) => {
    const from = html.indexOf(OWN_DOMAIN_TITLE);
    const names = html.indexOf(SITE_NAMES_TITLE);
    return html.slice(from, names > from ? names : html.indexOf("Landing page", from));
  };
  const connected = (names: DomainView["names"] = []) => domain({ token: true, tunnel: "connected", names });

  it("an older server (no domain): no block", async () => {
    const html = await draw([row()], ON);
    expect(html).not.toContain(OWN_DOMAIN_TITLE);
  });

  it("sharing off, not ready or not started: the title and the line, no button, no step, the switch row's line one time", async () => {
    for (const sw of [{ on: false, ready: true }, { on: true, ready: false }, { on: true, ready: true, error: "Sharing did not start.", cause: "x" }]) {
      const html = await draw([row()], sw, domain());
      expect(html).toContain(OWN_DOMAIN_TITLE);
      expect(count(html, OWN_DOMAIN_TEXT)).toBe(1);
      expect(buttons(block(html))).toEqual([]);
      expect(html).not.toContain(TOKEN_STEP);
      expect(html).not.toContain('type="password"');
      expect(count(html, SHARING_TEXT)).toBeLessThanOrEqual(1);
      expect(count(html, SHARING_NEEDS)).toBeLessThanOrEqual(1);
    }
    // A saved token: the one line, still no button.
    const saved = await draw([row()], { on: false, ready: true }, connected([linksName]));
    expect(text(block(saved))).toContain(TOKEN_SAVED);
    expect(buttons(block(saved))).toEqual([]);
    expect(saved).not.toContain(SITE_NAMES_TITLE);
  });

  it("not connected: under the switch row, steps 1 and 2 only: How, the token field (a password field, empty), Connect", async () => {
    const html = await draw([row()], ON, domain());
    expect(html.indexOf(">Sharing<")).toBeLessThan(html.indexOf(OWN_DOMAIN_TITLE));
    expect(html.indexOf(OWN_DOMAIN_TITLE)).toBeLessThan(html.indexOf("Landing page"));
    expect(text(block(html))).toContain(TOKEN_STEP);
    expect(buttons(block(html))).toEqual(["How", "Connect"]);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*value=""/);
    expect(html).toContain('autoComplete="new-password"');
    expect(html).not.toContain(ADDRESS_STEP);
    expect(html).not.toContain(LINKS_NAME);
    expect(html).not.toContain(SITE_NAMES_TITLE);
    expect(text(html)).not.toMatch(FORBIDDEN);
  });

  it("How: the steps with Cloudflare's menu names", async () => {
    const { HowStep } = await import("../components/settings/SitesSettings");
    const shut = renderToStaticMarkup(createElement(HowStep));
    expect(shut).toContain('aria-expanded="false"');
    expect(shut).not.toContain("<li>");
    const open = renderToStaticMarkup(createElement(HowStep, { open: true }));
    expect(count(open, "<li>")).toBe(HOW_STEPS.length);
    expect(text(open)).toContain("Networking > Tunnels > Create a tunnel.");
    expect(text(open)).toContain('"Tunnel token"');
    expect(text(open)).not.toMatch(FORBIDDEN);
  });

  it("connected: Token saved, Connected, Replace and Disconnect; the address in full with Copy; the name for links field", async () => {
    const html = await draw([row()], ON, connected());
    const b = text(block(html));
    expect(b).toContain(TOKEN_SAVED);
    expect(b).toContain(CONNECTED);
    expect(b).toContain(ADDRESS_STEP);
    expect(html).toContain(`>${ADDRESS}<`);
    expect(html).not.toContain("127.0.0.1");
    expect(html).not.toContain('type="password"');
    expect(b).toContain(LINKS_NAME);
    expect(buttons(block(html))).toEqual(["How", "Replace", "Disconnect", "Copy", "Save"]);
    // The names of one site: the form (a kept site to choose, the four ends, the search-engine box).
    expect(html).toContain(SITE_NAMES_TITLE);
    expect(html).toMatch(/<option value="s00000001"[^>]*>Landing page<\/option>/);
    for (const w of ["24 hours", "7 days", "30 days", "I stop it"]) expect(html).toContain(`>${w}</option>`);
    expect(html).toMatch(/<option value="stop" selected="">I stop it<\/option>/);
    expect(html).toContain(SEARCH_ENGINES);
    expect(text(html)).not.toMatch(FORBIDDEN);
  });

  it("a name for links: the name, Check and Remove; no field", async () => {
    const html = await draw([row()], ON, connected([linksName]));
    expect(text(block(html))).toContain("sites.example.com");
    expect(buttons(block(html))).toEqual(["How", "Replace", "Disconnect", "Copy", "Check", "Remove"]);
    expect(html).not.toContain('name="links-name"');
  });

  it("the tunnel stopped: its line and Connect again", async () => {
    const html = await draw([row()], ON, { ...connected(), tunnel: "stopped", error: "The tunnel program stopped." });
    expect(text(block(html))).toContain("The tunnel program stopped.");
    expect(html).toContain('role="alert"');
    expect(text(block(html))).not.toContain(CONNECTED);
    expect(buttons(block(html))).toEqual(["How", "Connect again", "Replace", "Disconnect", "Copy", "Save"]);
  });

  it("step 2's presses: Connect asks first while test links are live; Disconnect asks with the Cloudflare line; Replace opens the field", async () => {
    const { TokenStepView } = await import("../components/settings/SitesSettings");
    const base = { domain: domain(), testLive: true, token: "x", onToken: () => {}, replacing: false, onReplace: () => {}, askConnect: false,
      askDisconnect: false, phase: { busy: false, error: "" }, onConnect: () => {}, onAgain: () => {}, onDisconnect: () => {} };
    const v = (o: object) => renderToStaticMarkup(createElement(TokenStepView, { ...base, ...o } as never));
    expect(buttons(v({}))).toEqual(["Connect"]);
    expect(v({})).not.toContain(TEST_LINKS_STOP);
    const ask = v({ askConnect: true });
    expect(text(ask)).toContain(TEST_LINKS_STOP);
    expect(buttons(ask)).toEqual(["Yes, connect"]);
    // No test link: no question.
    expect(buttons(v({ askConnect: true, testLive: false }))).toEqual(["Connect"]);
    expect(buttons(v({ phase: { busy: true, error: "" } }))).toEqual(["Connecting…"]);
    const refused = v({ phase: { busy: false, error: "Cloudflare did not accept this token." } });
    expect(text(refused)).toContain("Cloudflare did not accept this token.");
    // An empty field: Connect is off.
    expect(v({ token: "" })).toMatch(/<button[^>]*disabled=""[^>]*>Connect<\/button>/);
    const saved = { domain: connected() };
    expect(buttons(v(saved))).toEqual(["Replace", "Disconnect"]);
    const disc = v({ ...saved, askDisconnect: true });
    expect(text(disc)).toContain(DELETE_IN_CLOUDFLARE);
    expect(text(disc)).not.toContain(CONNECTED);
    expect(buttons(disc)).toEqual(["Replace", "Yes, disconnect"]);
    const repl = v({ ...saved, replacing: true, token: "" });
    expect(buttons(repl)).toEqual(["Cancel", "Connect"]);
    expect(repl).toContain('type="password"');
    // Replace never asks about test links (a token is saved: none are live).
    expect(buttons(v({ ...saved, replacing: true, askConnect: true }))).toEqual(["Cancel", "Connect"]);
    expect(text(ask + disc + repl)).not.toMatch(FORBIDDEN);
  });

  it("step 4's presses: Check's line; Remove asks with the links line while a site is shared", async () => {
    const { LinksNameStepView } = await import("../components/settings/SitesSettings");
    const base = { host: "sites.example.com", anyShared: true, value: "", onValue: () => {}, asking: false, line: "", phase: { busy: false, error: "" },
      onSave: () => {}, onCheck: () => {}, onRemove: () => {} };
    const v = (o: object) => renderToStaticMarkup(createElement(LinksNameStepView, { ...base, ...o } as never));
    expect(text(v({ line: "This name reaches your sites." }))).toContain("This name reaches your sites.");
    const ask = v({ asking: true });
    expect(text(ask)).toContain(SHARED_LINKS_STOP);
    expect(buttons(ask)).toEqual(["Check", "Yes, remove"]);
    expect(text(v({ asking: true, anyShared: false }))).not.toContain(SHARED_LINKS_STOP);
    expect(text(v({ phase: { busy: false, error: "The tunnel is not connected." } }))).toContain("The tunnel is not connected.");
    const empty = v({ host: null });
    expect(buttons(empty)).toEqual(["Save"]);
    expect(empty).toContain('placeholder="sites.example.com"');
  });

  it("a site at its names: its row says Public at and the end, one line per name; Stop sharing stops them; Names for one site keeps only the form", async () => {
    const shop = { ...wwwName, host: "shop.example.com", until: UNTIL };
    const html = await draw([row(), row({ id: "s00000002", title: "Docs" })], ON, connected([linksName, wwwName, shop]));
    expect(text(html)).toContain(publicAtLine(wwwName));
    expect(text(html)).toContain(publicAtLine(shop));
    expect(html).toContain('href="https://www.example.com"');
    expect(html).toContain('href="https://shop.example.com"');
    // Each fact once: the name, its site and its end are on the site's row only.
    expect(count(text(html), "www.example.com")).toBe(1);
    expect(count(text(html), "until you stop it")).toBe(1);
    expect(html).not.toContain('aria-label="Stop sharing www.example.com"');
    // "Names for one site": the title and the form, no row per name.
    const form = html.slice(html.indexOf(SITE_NAMES_TITLE), html.indexOf(">Add<"));
    expect(text(form)).not.toContain("www.example.com");
    // Landing page: Public at, Stop sharing, no Private, no Share. Docs: Private and Share.
    expect(count(html, ">Private<")).toBe(1);
    // The list of sites: after the add form's Add.
    const list = html.slice(html.indexOf(">Add<"));
    // A site name counts as sharing: "Stop all sharing" stops it too.
    expect(buttons(list)).toEqual(["Look at it", "Stop sharing", "Remove", "Look at it", "Share", "Remove", "Stop all sharing"]);
    expect(html).toContain('aria-label="Stop sharing Landing page"');
    expect(text(html)).not.toMatch(FORBIDDEN);
  });

  it("the add form: Add off until a name is written and each warning's box is on", async () => {
    const { NameFormView } = await import("../components/settings/SitesSettings");
    const base = { kept: [{ id: "s00000001", title: "Landing page" }], v: { host: "www.example.com", site: "s00000001", until: "stop", index: false },
      onChange: () => {}, warnings: [], checked: [], onCheck: () => {}, busy: false, error: "", onAdd: () => {} };
    const v = (o: object) => renderToStaticMarkup(createElement(NameFormView, { ...base, ...o } as never));
    expect(v({})).not.toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    expect(v({ v: { ...base.v, host: "" } })).toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    expect(v({ warnings: null })).toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    const warned = v({ warnings: [{ kind: "email", file: "about.html" }], checked: [false] });
    expect(warned).toContain("I checked: an e-mail address in about.html");
    expect(warned).toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    expect(v({ warnings: [{ kind: "email", file: "about.html" }], checked: [true] })).not.toMatch(/<button[^>]*disabled=""[^>]*>Add<\/button>/);
    expect(text(v({ error: "This name is already in use." }))).toContain("This name is already in use.");
  });

  it("own mode: links on the name, no test-link line; the share dialog has 30 days", async () => {
    const html = await draw([row({ share: { until: UNTIL, link: OWN_LINK } } as Partial<SiteRow>)], ON, connected([linksName]));
    expect(html).toContain(`href="${OWN_LINK}"`);
    expect(html).not.toContain(TEST_LINK_TEXT);
    expect(html).toContain(STOP_ALL);
    const { ShareDialogView } = await import("../components/settings/SitesSettings");
    const base = { title: "Landing page", until: "24h", onUntil: () => {}, onCheck: () => {}, busy: false, error: "", onShare: () => {}, onCancel: () => {}, warnings: [], checked: [] };
    const own = renderToStaticMarkup(createElement(ShareDialogView, { ...base, choices: shareUntilChoices(connected([linksName])) } as never));
    expect(own).toContain(">30 days");
    const quick = renderToStaticMarkup(createElement(ShareDialogView, { ...base, choices: shareUntilChoices(connected()) } as never));
    expect(quick).not.toContain("30 days");
  });

  it("the token never reaches the page: a domain with no token field", async () => {
    const html = await draw([row()], ON, { ...connected([linksName]), token: true });
    expect(html).not.toMatch(/eyJ/);
    expect(html).not.toMatch(/value="[^"]+"[^>]*type="password"|type="password"[^>]*value="[^"]+"/);
  });
});

describe("the Server page's line of the shared sites", () => {
  const draw = async (count: number | undefined, onOpen?: () => void) => {
    const { SitesShared } = await import("../components/server/SitesShared");
    return renderToStaticMarkup(createElement(SitesShared, { count, onOpen } as never));
  };

  it("none (or an older server): nothing", async () => {
    expect(await draw(0)).toBe("");
    expect(await draw(undefined)).toBe("");
  });

  it("one or more: the line, and the way to Settings > Sites", async () => {
    expect(await draw(1, () => {})).toContain("1 site is shared.");
    const html = await draw(2, () => {});
    expect(html).toContain("2 sites are shared.");
    expect(html).toMatch(/<button[^>]*>Settings &gt; Sites<\/button>/);
    // No way to Settings: the line alone.
    expect(await draw(2)).not.toContain("<button");
  });
});
