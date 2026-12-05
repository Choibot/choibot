// server/edition.ts — which edition of the console runs: the server edition (a console on a
// server, hosted or not: today's console) or a local edition (the console in a small Linux
// system on a person's own computer: Lima on a Mac, WSL2 on Windows). The guest set-up writes
// CHOIBOT_EDITION in the console's settings. No value, or any other value: the server edition,
// so a console with no mark behaves as before in every answer and every text.
//
// No node import here: the page imports the pure parts (wordOf, the types) too.

export type Edition = "server" | "local-mac" | "local-windows";
// The settings to read: process.env, or a test's own object.
export type EditionEnv = { readonly [key: string]: string | undefined };

const LOCAL = new Set<string>(["local-mac", "local-windows"]);

// The edition of one value of CHOIBOT_EDITION (trimmed, exact: "LOCAL-MAC" is not a mark).
export function editionOf(value: string | undefined | null): Edition {
  const v = (value ?? "").trim();
  return LOCAL.has(v) ? (v as Edition) : "server";
}

// Read at each call: the settings come in the process's env at its start (systemd), and a
// test sets the env between calls.
export function edition(env: EditionEnv = process.env): Edition {
  return editionOf(env.CHOIBOT_EDITION);
}

export const isLocalEdition = (e: Edition): boolean => e !== "server";
export const isLocal = (env: EditionEnv = process.env): boolean => isLocalEdition(edition(env));

// The word for the machine that runs the console, as a person says it: "your server",
// "this Mac", "this PC". `start`: the form that starts a sentence ("Your server", "This Mac").
export function wordOf(e: Edition, opts: { start?: boolean } = {}): string {
  const w = e === "local-mac" ? "this Mac" : e === "local-windows" ? "this PC" : "your server";
  return opts.start ? w[0].toUpperCase() + w.slice(1) : w;
}

export function computerWord(opts: { start?: boolean } = {}, env: EditionEnv = process.env): string {
  return wordOf(edition(env), opts);
}

// The same machine where a text says "this server": "this server", "this Mac", "this PC".
export function thisWordOf(e: Edition, opts: { start?: boolean } = {}): string {
  if (e !== "server") return wordOf(e, opts);
  return opts.start ? "This server" : "this server";
}

export function thisWord(opts: { start?: boolean } = {}, env: EditionEnv = process.env): string {
  return thisWordOf(edition(env), opts);
}
