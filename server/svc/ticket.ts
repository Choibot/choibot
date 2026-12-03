// server/svc/ticket.ts — the Queue ticket of a service: its data and its texts. Pure, with no
// import: the server (manager.ts) and the client both read it.

/**
 * The `service` part of a Queue item of the kind `service`. "start": an agent's proposal waits
 * for the person (a new service, or an update of one). "failed": a running service failed. All
 * words of an agent in it are plain text (cleaned by the server); no log line is in it.
 */
export type ServiceTicketInfo = {
  what: "start" | "failed";
  name: string;
  proposalId?: string;
  sha256?: string;
  update?: boolean;
  /** The agent that proposed it: its title at that time, or the start of its id. */
  agent?: string;
  argv?: string[];
  memoryMb?: number;
  about?: string;
  files?: { count: number; bytes: number; list: string[] };
  keyFiles?: string[];
  settings?: [string, string][];
  basic?: boolean;
  /** "failed" only: the ready line of reasonLine. */
  reason?: string;
};

/** Why a service failed, as the record keeps it. */
export type FailedInfo = { reason: "start-limit" | "oom" | "exit" | "signal" | "down"; code?: number };

/** The repo and area words of a service ticket (it belongs to no repo). */
export const SERVICE_REPO = "services";

/** The most file names and key-file names a ticket lists; `files.count` is the full count. */
export const TICKET_LIST_MAX = 100;

/**
 * The command as one line that has one reading: an argument that is empty or holds a space, a quote,
 * a backslash or the dot of the ticket's line is in quotes. The program gets the list, not this line.
 */
export const commandLine = (argv: string[]): string => argv.map((a) => (a === "" || /[\s"'\\·]/.test(a) ? JSON.stringify(a) : a)).join(" ");

export const startTitle = (name: string, update: boolean): string => `${update ? "Update" : "Start"} a service: ${name}`;
export const failedTitle = (name: string): string => `Service failed: ${name}`;

export function reasonLine(failed: FailedInfo): string {
  const n = Number.isSafeInteger(failed.code) ? failed.code : undefined;
  switch (failed.reason) {
    case "start-limit": return "It stopped 5 times in 10 minutes";
    case "oom": return "Out of memory";
    case "exit": return n === undefined ? "It is not running" : `It ended with code ${n}`;
    case "signal": return n === undefined ? "It is not running" : `It ended with signal ${n}`;
    default: return "It is not running";
  }
}

/** Why the console closed a service ticket (the item's lastError). */
export const SERVICE_CLOSED = {
  started: "closed: started",
  updated: "closed: updated",
  /** The files are in place, but a later step of the Start failed. */
  installed: "closed: installed, not started",
  /** The same for an update of a service that ran: the program that runs can be the old one. */
  unfinished: "closed: update not complete",
  notNow: "closed: not now",
  replaced: "closed: a newer proposal replaced it",
  again: "closed: started again",
  stopped: "closed: stopped by you",
  removed: "closed: removed",
  gone: "closed: it is no longer open",
} as const;
