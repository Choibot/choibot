// server/health/listeners.ts — which programs of the agents answer on addresses other than
// loopback, and which agents run a tunnel program. The Server page shows both as warnings (a
// warning, not a wall: nothing is blocked or stopped here).
// Reads: /proc/net/tcp and /proc/net/tcp6 once per sample (no system tool, no new right); with no
// strong protection, the fd tables of the processes of the agents' groups, and only when a
// listener that is not loopback exists. No command line leaves this module.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import type { Warning } from "./warn.js";

export type Listener = { port: number; uid: number; inode: number; loopback: boolean };

// An IPv4 address in /proc/net/tcp: 8 hex digits, the 32-bit word in little-endian order.
function loopback4(hex: string): boolean {
  return hex.length === 8 && hex.slice(6, 8).toUpperCase() === "7F";
}

// An IPv6 address in /proc/net/tcp6: 4 words of 8 hex digits, each in little-endian order.
function loopback6(hex: string): boolean {
  if (hex.length !== 32) return false;
  const h = hex.toUpperCase();
  const bytes: number[] = [];
  for (let w = 0; w < 4; w++) for (let i = 3; i >= 0; i--) bytes.push(parseInt(h.slice(w * 8 + i * 2, w * 8 + i * 2 + 2), 16));
  if (bytes.some((b) => Number.isNaN(b))) return false;
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true; // ::1
  const mapped = bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped && bytes[12] === 127; // ::ffff:127.x.x.x
}

// The LISTEN lines (state 0A) of one of the two files.
export function parseListeners(text: string, v6: boolean): Listener[] {
  const out: Listener[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || f[3] !== "0A") continue;
    const [addr, portHex] = f[1].split(":");
    const port = parseInt(portHex ?? "", 16);
    const uid = Number(f[7]);
    const inode = Number(f[9]);
    if (!Number.isInteger(port) || !Number.isInteger(uid) || !Number.isInteger(inode) || !/^[0-9A-Fa-f]+$/.test(addr ?? "")) continue;
    out.push({ port, uid, inode, loopback: v6 ? loopback6(addr) : loopback4(addr) });
  }
  return out;
}

// The reads of /proc, in one place so that a test gives text and a table of fds.
export type NetFs = {
  // The text of a file under /proc (net/tcp), or null.
  read: (rel: string) => string | null;
  // The link targets of /proc/<pid>/fd ("socket:[123]"), [] when they cannot be read.
  fdLinks: (pid: number) => string[];
  // The real uid of a process, or null.
  uidOf: (pid: number) => number | null;
};

export function procNetFs(root = "/proc"): NetFs {
  return {
    read: (rel) => { try { return readFileSync(join(root, rel), "utf8"); } catch { return null; } },
    fdLinks: (pid) => {
      const dir = join(root, String(pid), "fd");
      let names: string[];
      try { names = readdirSync(dir); } catch { return []; }
      const links: string[] = [];
      for (const n of names) { try { links.push(readlinkSync(join(dir, n))); } catch { /* closed meanwhile */ } }
      return links;
    },
    uidOf: (pid) => {
      try {
        const m = /^Uid:\s+(\d+)/m.exec(readFileSync(join(root, String(pid), "status"), "utf8"));
        return m ? Number(m[1]) : null;
      } catch { return null; }
    },
  };
}

// The uids of strong protection: the workers' account and the second ("chief") account.
export type Accounts = { workers: number | null; chief: number | null };
export type Owner = { kind: "agent"; agentId: string } | { kind: "account"; account: "workers" | "chief" };
export type OpenPort = { port: number; owner: Owner };
export type OpenTunnel = { name: string; owner: Owner };

// What the last scan of the processes saw (ProcScan.seen).
export type Seen = {
  agentPids: { pid: number; agentId: string }[];
  tunnels: { pid: number; agentId: string | null; name: string }[];
};

function accountOf(uid: number, accounts: Accounts): Owner | null {
  if (accounts.workers !== null && uid === accounts.workers) return { kind: "account", account: "workers" };
  if (accounts.chief !== null && uid === accounts.chief) return { kind: "account", account: "chief" };
  return null;
}

export function openPorts(d: { fs: NetFs; accounts: Accounts | null; selfUid: number; agentPids: Seen["agentPids"] }): OpenPort[] {
  const open: Listener[] = [];
  for (const [file, v6] of [["net/tcp", false], ["net/tcp6", true]] as const) {
    const text = d.fs.read(file);
    if (text) open.push(...parseListeners(text, v6).filter((l) => !l.loopback));
  }
  if (!open.length) return [];
  const out: OpenPort[] = [];
  if (d.accounts) {
    // Strong protection: the account of the socket. A socket of the console's account, or of any
    // other account, does not count.
    for (const l of open) {
      if (l.uid === d.selfUid) continue;
      const owner = accountOf(l.uid, d.accounts);
      if (owner) out.push({ port: l.port, owner });
    }
    return out;
  }
  // No strong protection: every process has the console's account. The socket's process is found
  // in the fd tables of the processes of the agents' groups.
  const want = new Map(open.map((l) => [`socket:[${l.inode}]`, l]));
  const found = new Map<string, string>();
  for (const p of d.agentPids) {
    if (found.size === want.size) break;
    for (const link of d.fs.fdLinks(p.pid)) if (want.has(link) && !found.has(link)) found.set(link, p.agentId);
  }
  for (const [link, agentId] of found) out.push({ port: (want.get(link) as Listener).port, owner: { kind: "agent", agentId } });
  return out;
}

export function tunnelsOf(d: { fs: NetFs; accounts: Accounts | null; tunnels: Seen["tunnels"] }): OpenTunnel[] {
  const out: OpenTunnel[] = [];
  for (const t of d.tunnels) {
    if (t.agentId !== null) { out.push({ name: t.name, owner: { kind: "agent", agentId: t.agentId } }); continue; }
    // A program of no known agent counts only with strong protection, when its account is the
    // workers' or the second account.
    const uid = d.accounts ? d.fs.uidOf(t.pid) : null;
    const owner = d.accounts && uid !== null ? accountOf(uid, d.accounts) : null;
    if (owner) out.push({ name: t.name, owner });
  }
  return out;
}

const TODO = "Ask the agent to stop it. To show a site, the agent uses a site ticket.";
const NAMED_MAX = 3;
const ACCOUNT_WORDS = { workers: "an agent", chief: "a lead or the fleet master" } as const;

// "a, b and c"; more than 3: "a, b, c and N more".
function list(items: string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length <= NAMED_MAX) return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
  return `${items.slice(0, NAMED_MAX).join(", ")} and ${items.length - NAMED_MAX} more`;
}
const quote = (s: string): string => `"${s}"`;
const uniq = <T,>(xs: T[]): T[] => [...new Set(xs)];

type Who = { names: string[]; anon: number; accounts: ("workers" | "chief")[] };
function whoOf(owners: Owner[], label: (agentId: string) => string | null): Who {
  const names: string[] = [];
  let anon = 0;
  const accounts: ("workers" | "chief")[] = [];
  for (const o of owners) {
    if (o.kind === "account") { if (!accounts.includes(o.account)) accounts.push(o.account); continue; }
    const n = label(o.agentId);
    if (n === null) anon += 1; else if (!names.includes(n)) names.push(n);
  }
  return { names, anon, accounts };
}
const accountWords = (accounts: ("workers" | "chief")[]): string[] => accounts.map((a) => ACCOUNT_WORDS[a]);
const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function exposureWarnings(d: { ports: OpenPort[]; tunnels: OpenTunnel[]; label: (agentId: string) => string | null }): Warning[] {
  const out: Warning[] = [];
  if (d.ports.length) {
    const ports = uniq(d.ports.map((p) => p.port)).sort((a, b) => a - b).map(String);
    const who = whoOf(d.ports.map((p) => p.owner), d.label);
    const parts = [`${ports.length === 1 ? "Port" : "Ports"} ${list(ports)} ${ports.length === 1 ? "answers" : "answer"} on all addresses of your server.`];
    if (who.names.length) parts.push(`${who.names.length === 1 ? "Agent" : "Agents"}: ${list(who.names.map(quote))}.`);
    const words = [...(who.anon ? ["an agent"] : []), ...accountWords(who.accounts)];
    if (words.length) parts.push(`${capital(list(words))}.`);
    out.push({ id: "agent-port-open", level: "warn", title: "An agent's program is open to the outside", text: parts.join(" "), todo: TODO });
  }
  if (d.tunnels.length) {
    const progs = uniq(d.tunnels.map((t) => t.name));
    const who = whoOf(d.tunnels.map((t) => t.owner), d.label);
    const where: string[] = [];
    if (who.names.length) where.push(`in ${who.names.length === 1 ? "agent" : "agents"} ${list(who.names.map(quote))}`);
    if (who.anon) where.push("for an agent");
    where.push(...accountWords(who.accounts).map((w) => `for ${w}`));
    const one = progs.length === 1;
    out.push({
      id: "agent-tunnel", level: "warn", title: "An agent runs a tunnel program",
      text: `The ${one ? "program" : "programs"} ${list(progs.map(quote))} ${one ? "runs" : "run"} ${list(where)}. ${one ? "It" : "They"} can make a port public.`,
      todo: TODO,
    });
  }
  return out;
}

export function readExposure(d: { fs: NetFs; accounts: Accounts | null; selfUid: number; seen: Seen; label: (agentId: string) => string | null }): Warning[] {
  return exposureWarnings({
    ports: openPorts({ fs: d.fs, accounts: d.accounts, selfUid: d.selfUid, agentPids: d.seen.agentPids }),
    tunnels: tunnelsOf({ fs: d.fs, accounts: d.accounts, tunnels: d.seen.tunnels }),
    label: d.label,
  });
}
