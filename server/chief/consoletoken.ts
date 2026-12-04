// server/chief/consoletoken.ts — the token of the console's own account. Each console with an
// active Queue makes it (boot.ts), with and without strong protection.
//
// Why: with strong protection the agents run as another Linux account, and every process on the
// server can open 127.0.0.1. So a request from loopback says nothing about who sent it
// (server/chief/access.ts). The console's own tools (doctor, the set-up, the install agent, a
// script that calls `queue notice`) run as the console's account and have no device token. They
// prove that account with this token: 32 random bytes in chief/console-token, mode 0600, in the
// console's 0700 data folder, which the agents' account cannot read.
//
// The level it gives ("console") is short on purpose: it is not the user. Every process of the
// console's account can read the file, so it must not merge, deploy, change a setting or read a
// login. With strong protection it gets the short list of access.ts. With one account for the
// console and its agents it proves nothing about an agent, so there it opens TWO routes, a notice
// (queue/api.ts) and a run pass for one run of a recurring task (secrets/api.ts), and the gate of
// every other route does not know it (boot.ts).
//
// A new token at each start of the console (the old one stops at once). The file is written after
// the console has its port: a second start that finds the port in use must not replace the token of
// the console that runs. It is written new (a temp file, then a rename), never through a link.
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const CONSOLE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const sha256 = (s: string): Buffer => createHash("sha256").update(s, "utf8").digest();

export type ConsoleToken = {
  verify(token: string): boolean;
  // Put the token in its file, one time. After it only the hash is in memory.
  write(): void;
};

// Make a new token for this start. Nothing is written yet.
export function makeConsoleToken(file: string): ConsoleToken {
  let token: string | undefined = randomBytes(32).toString("base64url");
  const want = sha256(token);
  return {
    write: () => {
      if (token === undefined) return;
      const text = `${token}\n`;
      token = undefined;
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      rmSync(tmp, { force: true });
      try {
        writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
        renameSync(tmp, file);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
    },
    verify: (given: string) => typeof given === "string" && CONSOLE_TOKEN_RE.test(given) && timingSafeEqual(sha256(given), want),
  };
}

// For the CLI: the token, when this account can read a plain file of the right form. Else
// undefined (another account, the Queue is off, no console started yet).
export function readConsoleToken(file: string): string | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return undefined;
    const t = readFileSync(file, "utf8").trim();
    return CONSOLE_TOKEN_RE.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
}
