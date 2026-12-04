// src/lib/secrets.test.ts — the page's side of the secrets: the words of a row, the name field,
// the status line, when the buttons work, the section's first frame, and the four calls.
import * as React from "react";
import { createElement } from "react";
// @ts-expect-error The repo has no types for react-dom/server. The one function used is typed below.
import { renderToStaticMarkup as toMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOADING, secretsStatus } from "./settings";
import { addSecret, changedText, cleanName, deleteSecret, deleteWords, fetchSecrets, replaceSecret, usedText, writeState, type SecretRow } from "./secrets";
import { Block, StatusLine } from "../components/settings/kit";

// The list of sections reaches the console's fonts (next/font, which runs only in the app's build).
vi.mock("../app/fonts", () => ({ geistSans: { style: { fontFamily: "a" }, variable: "" }, geistMono: { style: { fontFamily: "b" }, variable: "" } }));

const renderToStaticMarkup = toMarkup as (el: React.ReactElement) => string;
(globalThis as { React?: unknown }).React = React;

// Local time, as the page shows it (the tests pass in any time zone).
const NOW = new Date(2026, 11, 3, 16, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("the last use of a secret", () => {
  it("says Not used when no one used it", () => {
    expect(usedText(null, null, NOW)).toBe("Not used");
    expect(usedText(null, "Arb watcher", NOW)).toBe("Not used");
  });

  it("under one minute: now", () => {
    expect(usedText(NOW - 30_000, "Arb watcher", NOW)).toBe("Used now by Arb watcher");
    expect(usedText(NOW, "Arb watcher", NOW)).toBe("Used now by Arb watcher");
    // A clock that is a little ahead is not a time in the future.
    expect(usedText(NOW + 5_000, "Arb watcher", NOW)).toBe("Used now by Arb watcher");
  });

  it("under one hour: minutes", () => {
    expect(usedText(NOW - MIN, "Price feed", NOW)).toBe("Used 1 min ago by Price feed");
    expect(usedText(NOW - 12 * MIN, "Price feed", NOW)).toBe("Used 12 min ago by Price feed");
    expect(usedText(NOW - 60 * MIN + 1_000, "Price feed", NOW)).toBe("Used 59 min ago by Price feed");
  });

  it("under six hours: hours", () => {
    expect(usedText(NOW - HOUR, "Arb watcher", NOW)).toBe("Used 1 h ago by Arb watcher");
    expect(usedText(NOW - 2 * HOUR - 59 * MIN, "Arb watcher", NOW)).toBe("Used 2 h ago by Arb watcher");
    expect(usedText(NOW - 6 * HOUR + 1_000, "Arb watcher", NOW)).toBe("Used 5 h ago by Arb watcher");
  });

  it("six hours or more on the same day: today and the clock", () => {
    expect(usedText(new Date(2026, 11, 3, 9, 12).getTime(), "Price feed", NOW)).toBe("Used today 09:12 by Price feed");
    expect(usedText(new Date(2026, 11, 3, 0, 5).getTime(), "Price feed", NOW)).toBe("Used today 00:05 by Price feed");
  });

  it("another day: the date", () => {
    expect(usedText(new Date(2026, 10, 28, 9, 12).getTime(), "Arb watcher", NOW)).toBe("Used 28 Nov by Arb watcher");
    expect(usedText(new Date(2026, 11, 2, 23, 0).getTime(), "Arb watcher", NOW)).toBe("Used 2 Dec by Arb watcher");
  });

  it("a use of the day before, under six hours ago, counts the hours", () => {
    const early = new Date(2026, 11, 3, 2, 0).getTime();
    expect(usedText(new Date(2026, 11, 2, 23, 0).getTime(), "Arb watcher", early)).toBe("Used 3 h ago by Arb watcher");
  });

  it("no label: no by", () => {
    expect(usedText(NOW - 2 * HOUR, null, NOW)).toBe("Used 2 h ago");
    expect(usedText(NOW - 2 * HOUR, "", NOW)).toBe("Used 2 h ago");
    expect(usedText(NOW - 2 * HOUR, "  ", NOW)).toBe("Used 2 h ago");
    expect(usedText(new Date(2026, 10, 28, 9, 12).getTime(), null, NOW)).toBe("Used 28 Nov");
  });
});

describe("the last change of a secret (the row's hover text)", () => {
  const at = new Date(2026, 10, 28, 9, 12).getTime();

  it("names the device that changed it", () => {
    expect(changedText(at, "device:phone")).toBe("Changed 28 Nov 09:12 by phone");
  });

  it("another author as it is, and no author: no by", () => {
    expect(changedText(at, "task:prices")).toBe("Changed 28 Nov 09:12 by task:prices");
    expect(changedText(at, "")).toBe("Changed 28 Nov 09:12");
    expect(changedText(at, "device:")).toBe("Changed 28 Nov 09:12");
  });
});

describe("the name field", () => {
  it("writes capitals", () => {
    expect(cleanName("helius_rpc_url")).toBe("HELIUS_RPC_URL");
    expect(cleanName("Coingecko_Api_Key2")).toBe("COINGECKO_API_KEY2");
  });

  it("removes each character that is not A-Z, 0-9 or _", () => {
    expect(cleanName("dune-api key!")).toBe("DUNEAPIKEY");
    expect(cleanName("ä_b.c$d")).toBe("_BCD");
    expect(cleanName("  ")).toBe("");
    expect(cleanName("")).toBe("");
  });
});

describe("the status line", () => {
  const row = (name: string): SecretRow => ({ name, note: "", createdAt: 1, changedAt: 1, changedBy: "device:phone", usedAt: null, usedBy: null, usedByLabel: null });

  it("counts the secrets", () => {
    expect(secretsStatus({ rows: [] })).toEqual({ tone: "off", text: "No secrets" });
    expect(secretsStatus({ rows: [row("HELIUS_RPC_URL")] })).toEqual({ tone: "ok", text: "1 secret" });
    expect(secretsStatus({ rows: ["HELIUS_RPC_URL", "COINGECKO_API_KEY", "DUNE_API_KEY"].map(row) })).toEqual({ tone: "ok", text: "3 secrets" });
  });

  it("not read yet, no routes, or a read that failed", () => {
    expect(secretsStatus(null)).toBe(LOADING);
    expect(secretsStatus({ off: true })).toEqual({ tone: "off", text: "No secrets" });
    expect(secretsStatus({ error: "failed (500)" })).toEqual({ tone: "err", text: "Cannot read the secrets: failed (500)" });
  });
});

describe("when the buttons work", () => {
  const rows = { rows: [] };

  it("a paired device on a console with the routes: the buttons work, no pair line", () => {
    expect(writeState(rows, true, false)).toEqual({ canWrite: true, pairLine: false });
  });

  it("no token on a console with the routes: the page head says it, so no pair line", () => {
    expect(writeState(rows, false, false)).toEqual({ canWrite: false, pairLine: false });
    expect(writeState({ error: "Chief misconfigured" }, false, false)).toEqual({ canWrite: false, pairLine: false });
  });

  it("a token that the server refused: the head does not say it, the section does", () => {
    expect(writeState(rows, true, true)).toEqual({ canWrite: false, pairLine: true });
  });

  it("no routes (404): the buttons are off; the head never says it", () => {
    expect(writeState({ off: true }, false, false)).toEqual({ canWrite: false, pairLine: true });
    expect(writeState({ off: true }, true, false)).toEqual({ canWrite: false, pairLine: true });
  });

  it("not read yet: nothing to say", () => {
    expect(writeState(null, true, false)).toEqual({ canWrite: false, pairLine: false });
    expect(writeState(null, false, false)).toEqual({ canWrite: false, pairLine: false });
  });
});

describe("the place of the section and the kit parts it adds", () => {
  it("lists Secrets in Agents, right after Repos", async () => {
    const { SETTINGS_SECTIONS } = await import("../components/settings/sections");
    const ids = SETTINGS_SECTIONS.map((d) => d.id);
    expect(ids.indexOf("secrets")).toBe(ids.indexOf("repos") + 1);
    expect(SETTINGS_SECTIONS.find((d) => d.id === "secrets")).toMatchObject({ label: "Secrets", group: "Agents" });
  });

  it("a status line with no button is the line as before; with one, a row around it", () => {
    const status = { tone: "ok" as const, text: "3 secrets" };
    const plain = renderToStaticMarkup(createElement(StatusLine, { status }));
    expect(plain).toMatch(/^<p [^>]*role="status"><i [^>]*><\/i><span>3 secrets<\/span><\/p>$/);
    const withBtn = renderToStaticMarkup(createElement(StatusLine, { status, right: createElement("button", null, "Add secret") }));
    expect(withBtn).toMatch(/^<div [^>]*><p [^>]*role="status">.*<\/p><button>Add secret<\/button><\/div>$/);
    // The button hides: the row stays (its height), with no button.
    const hidden = renderToStaticMarkup(createElement(StatusLine, { status, right: false }));
    expect(hidden).toMatch(/^<div [^>]*><p [^>]*role="status">.*<\/p><\/div>$/);
  });

  it("a block with a title is the block as before; with no title, the list alone", () => {
    const titled = renderToStaticMarkup(createElement(Block, { title: "Workspace repos", children: "rows" }));
    expect(titled).toMatch(/^<section [^>]*><div [^>]*><h3 [^>]*>Workspace repos<\/h3><\/div><div [^>]*data-flat="" data-box="">rows<\/div><\/section>$/);
    const bare = renderToStaticMarkup(createElement(Block, { children: "rows" }));
    expect(bare).toMatch(/^<section [^>]*><div [^>]*data-flat="" data-box="">rows<\/div><\/section>$/);
    expect(bare).not.toContain("<h3");
  });
});

describe("the section (its first frame, from the list seen last)", () => {
  const row = (name: string, note: string): SecretRow => ({ name, note, createdAt: 1, changedAt: 1, changedBy: "device:phone", usedAt: null, usedBy: null, usedByLabel: null });
  const props = { phone: false, go: () => {}, has: () => false };
  const draw = async (rows: SecretRow[]) => {
    const { SecretsSettings, secretsSeen } = await import("../components/settings/SecretsSettings");
    secretsSeen.set("secrets", { rows });
    return renderToStaticMarkup(createElement(SecretsSettings, props as never));
  };
  const count = (html: string, text: string) => html.split(text).length - 1;

  it("each row's buttons name the secret", async () => {
    const html = await draw([row("DUNE_API_KEY", ""), row("HELIUS_RPC_URL", "RPC of the price bot")]);
    for (const name of ["DUNE_API_KEY", "HELIUS_RPC_URL"]) {
      expect(html).toContain(`aria-label="Replace ${name}"`);
      expect(html).toContain(`aria-label="Delete ${name}"`);
    }
    expect(count(html, ">Replace</button>")).toBe(2);
    expect(count(html, ">Delete</button>")).toBe(2);
  });

  it("after the first press of Delete, the label says what the second press does", () => {
    expect(deleteWords("DUNE_API_KEY", false)).toEqual({ text: "Delete", label: "Delete DUNE_API_KEY" });
    expect(deleteWords("DUNE_API_KEY", true)).toEqual({ text: "Delete DUNE_API_KEY", label: "Confirm delete DUNE_API_KEY" });
  });

  it("an empty list says No secrets one time", async () => {
    const html = await draw([]);
    expect(count(html, "No secrets")).toBe(1);
    expect(html).toContain("Add one, and your agents can use it by its name.");
    expect(html).toContain("An agent that can use a secret can also read it and can send it out.");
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
  const VALUE = "fake-rpc-value-0001";

  it("reads the list", async () => {
    const s = { name: "HELIUS_RPC_URL", note: "RPC of the price bot", createdAt: 1, changedAt: 2, changedBy: "device:phone", usedAt: null, usedBy: null, usedByLabel: null };
    const f = stub(json(200, { secrets: [s] }));
    expect(await fetchSecrets()).toEqual({ rows: [s] });
    expect(f.mock.calls[0][0]).toBe("/api/secrets");
  });

  it("a console with no routes is off; another failure is an error", async () => {
    stub(json(404, { error: "Not Found" }));
    expect(await fetchSecrets()).toEqual({ off: true });
    stub(json(500, { error: "internal error" }));
    expect(await fetchSecrets()).toEqual({ error: "internal error" });
    stub(() => { throw new Error("offline"); });
    expect(await fetchSecrets()).toEqual({ error: "the console did not answer" });
  });

  it("adds: the name, the value and the note in the body", async () => {
    const f = stub(json(201, { secret: { name: "HELIUS_RPC_URL" } }));
    expect(await addSecret({ name: "HELIUS_RPC_URL", value: VALUE, note: "RPC of the price bot" })).toEqual({ ok: true });
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("/api/secrets");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "HELIUS_RPC_URL", value: VALUE, note: "RPC of the price bot" });
  });

  it("a refused add gives the server's text, never the value", async () => {
    stub(json(409, { error: "This name is in use." }));
    const r = await addSecret({ name: "HELIUS_RPC_URL", value: VALUE, note: "" });
    expect(r).toEqual({ ok: false, error: "This name is in use." });
    expect(JSON.stringify(r)).not.toContain(VALUE);
    stub(json(429, { error: "Too many requests. Try again later." }));
    const many = await addSecret({ name: "DUNE_API_KEY", value: VALUE, note: "" });
    expect(many).toEqual({ ok: false, error: "Too many requests. Try again later." });
    expect(JSON.stringify(many)).not.toContain(VALUE);
    stub(json(400, {}));
    const bad = await addSecret({ name: "DUNE_API_KEY", value: VALUE, note: "" });
    expect(bad).toEqual({ ok: false, error: "failed (400)" });
    expect(JSON.stringify(bad)).not.toContain(VALUE);
    stub(() => { throw new Error(VALUE); });
    const off = await addSecret({ name: "DUNE_API_KEY", value: VALUE, note: "" });
    expect(off).toEqual({ ok: false, error: "The console did not answer" });
    expect(JSON.stringify(off)).not.toContain(VALUE);
  });

  it("a device that is not paired gets the pair sentence", async () => {
    stub(json(403, { error: "pair-required", userAuth: "log" }));
    const r = await addSecret({ name: "DUNE_API_KEY", value: VALUE, note: "" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/^Adding a secret needs a paired device/);
    expect(JSON.stringify(r)).not.toContain(VALUE);
  });

  it("replaces: only the parts given, at the name's address", async () => {
    const f = stub(json(200, { secret: { name: "COINGECKO_API_KEY" } }));
    expect(await replaceSecret("COINGECKO_API_KEY", { value: VALUE })).toEqual({ ok: true });
    expect(f.mock.calls[0][0]).toBe("/api/secrets/COINGECKO_API_KEY");
    expect(f.mock.calls[0][1]?.method).toBe("PUT");
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({ value: VALUE });
    await replaceSecret("COINGECKO_API_KEY", { note: "Prices" });
    expect(JSON.parse(String(f.mock.calls[1][1]?.body))).toEqual({ note: "Prices" });
  });

  it("a refused replace gives the server's text, never the value", async () => {
    for (const [status, error] of [[404, "No secret with this name."], [429, "Too many requests. Try again later."]] as const) {
      stub(json(status, { error }));
      const r = await replaceSecret("COINGECKO_API_KEY", { value: VALUE });
      expect(r).toEqual({ ok: false, error });
      expect(JSON.stringify(r)).not.toContain(VALUE);
    }
    stub(() => { throw new Error(VALUE); });
    const off = await replaceSecret("COINGECKO_API_KEY", { value: VALUE });
    expect(off).toEqual({ ok: false, error: "The console did not answer" });
    expect(JSON.stringify(off)).not.toContain(VALUE);
  });

  it("deletes at the name's address", async () => {
    const f = stub(json(200, { ok: true }));
    expect(await deleteSecret("DUNE_API_KEY")).toEqual({ ok: true });
    expect(f.mock.calls[0][0]).toBe("/api/secrets/DUNE_API_KEY");
    expect(f.mock.calls[0][1]?.method).toBe("DELETE");
    stub(json(404, { error: "No secret with this name." }));
    expect(await deleteSecret("DUNE_API_KEY")).toEqual({ ok: false, error: "No secret with this name." });
  });
});
