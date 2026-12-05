import { describe, expect, it } from "vitest";
import {
  exposureWarnings, openPorts, parseListeners, readExposure, tunnelsOf, type NetFs,
} from "./listeners.js";
import { tunnelName } from "./procs.js";

const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
const row = (n: number, local: string, st: string, uid: number, inode: number): string =>
  `   ${n}: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  ${uid}        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

const TCP4 = HEAD
  + row(0, "00000000:0BB8", "0A", 1001, 5001) // 0.0.0.0:3000
  + row(1, "0100007F:1435", "0A", 1001, 5002) // 127.0.0.1:5173
  + row(2, "0500A8C0:1F90", "0A", 1002, 5003) // 192.168.1.5:8080
  + row(3, "00000000:0050", "01", 1001, 5004) // 0.0.0.0:80 not LISTEN
  + row(4, "0200007F:0016", "0A", 1001, 5005); // 127.0.0.2:22
const TCP6 = HEAD
  + row(0, "00000000000000000000000000000000:0BB8", "0A", 1001, 6001) // [::]:3000
  + row(1, "00000000000000000000000001000000:1F90", "0A", 1001, 6002) // [::1]:8080
  + row(2, "0000000000000000FFFF00000100007F:2382", "0A", 1001, 6003) // ::ffff:127.0.0.1:9090
  + row(3, "0000000000000000FFFF00000500A8C0:0FA0", "0A", 1002, 6004); // ::ffff:192.168.1.5:4000

describe("parseListeners", () => {
  it("reads LISTEN lines of tcp and tcp6, with the address kind", () => {
    const v4 = parseListeners(TCP4, false);
    expect(v4.map((l) => [l.port, l.uid, l.inode, l.loopback])).toEqual([
      [3000, 1001, 5001, false], [5173, 1001, 5002, true], [8080, 1002, 5003, false], [22, 1001, 5005, true],
    ]);
    const v6 = parseListeners(TCP6, true);
    expect(v6.map((l) => [l.port, l.inode, l.loopback])).toEqual([
      [3000, 6001, false], [8080, 6002, true], [9090, 6003, true], [4000, 6004, false],
    ]);
  });
  it("gives nothing for text that is not a socket list", () => {
    expect(parseListeners("", false)).toEqual([]);
    expect(parseListeners("garbage\nmore garbage", true)).toEqual([]);
  });
});

const fsOf = (o: { fds?: Record<number, string[]>; uids?: Record<number, number>; tcp?: string; tcp6?: string; log?: number[] } = {}): NetFs => ({
  read: (p) => (p.endsWith("tcp6") ? (o.tcp6 ?? null) : p.endsWith("tcp") ? (o.tcp ?? null) : null),
  fdLinks: (pid) => { o.log?.push(pid); return o.fds?.[pid] ?? []; },
  uidOf: (pid) => o.uids?.[pid] ?? null,
});

describe("openPorts", () => {
  const net = { tcp: TCP4, tcp6: TCP6 };
  it("strong protection: by the uid of the socket; the console's own and other accounts do not count", () => {
    const got = openPorts({ fs: fsOf(net), accounts: { workers: 1001, chief: 1002 }, selfUid: 1000, agentPids: [] });
    expect(got).toEqual([
      { port: 3000, owner: { kind: "account", account: "workers" } },
      { port: 8080, owner: { kind: "account", account: "chief" } },
      { port: 3000, owner: { kind: "account", account: "workers" } },
      { port: 4000, owner: { kind: "account", account: "chief" } },
    ]);
    const mine = openPorts({ fs: fsOf(net), accounts: { workers: 2001, chief: null }, selfUid: 1001, agentPids: [] });
    expect(mine).toEqual([]);
  });
  it("basic mode: the socket's process in an agent group gives the agent; a listener of no agent does not count", () => {
    const log: number[] = [];
    const fs = fsOf({ ...net, log, fds: { 10: ["pipe:[1]", "socket:[5001]"], 11: ["socket:[5003]"], 12: ["socket:[6004]"] } });
    const got = openPorts({ fs, accounts: null, selfUid: 1001, agentPids: [{ pid: 10, agentId: "a1" }, { pid: 11, agentId: "a2" }] });
    expect(got).toEqual([
      { port: 3000, owner: { kind: "agent", agentId: "a1" } },
      { port: 8080, owner: { kind: "agent", agentId: "a2" } },
    ]);
    expect(log).not.toContain(12);
  });
  it("basic mode: no non-loopback listener, no walk of the fd tables", () => {
    const log: number[] = [];
    const only = HEAD + row(0, "0100007F:1435", "0A", 1001, 5002);
    expect(openPorts({ fs: fsOf({ tcp: only, log }), accounts: null, selfUid: 1001, agentPids: [{ pid: 10, agentId: "a1" }] })).toEqual([]);
    expect(log).toEqual([]);
  });
  it("no readable socket list: nothing", () => {
    expect(openPorts({ fs: fsOf(), accounts: null, selfUid: 1, agentPids: [{ pid: 1, agentId: "a" }] })).toEqual([]);
  });
});

describe("tunnelName", () => {
  it("names the listed programs", () => {
    for (const p of ["cloudflared", "ngrok", "frpc", "bore", "lt", "localtunnel", "zrok"]) expect(tunnelName([`/usr/bin/${p}`, "x"])).toBe(p);
    expect(tunnelName(["node", "/usr/lib/node_modules/localtunnel/bin/lt.js", "--port", "3000"])).toBe("lt");
  });
  it("ssh only with -R; tailscale only with funnel", () => {
    expect(tunnelName(["ssh", "-R", "80:localhost:3000", "host"])).toBe("ssh");
    expect(tunnelName(["ssh", "-R80:localhost:3000", "host"])).toBe("ssh");
    expect(tunnelName(["ssh", "host"])).toBeNull();
    expect(tunnelName(["tailscale", "funnel", "3000"])).toBe("tailscale");
    expect(tunnelName(["tailscale", "status"])).toBeNull();
    expect(tunnelName(["node", "server.js"])).toBeNull();
    expect(tunnelName([])).toBeNull();
  });
});

describe("tunnelsOf", () => {
  it("names the agent in both modes; strong protection falls back to the account of the process", () => {
    const fs = fsOf({ uids: { 20: 1001, 21: 1002, 22: 1000, 23: 4444 } });
    const tunnels = [
      { pid: 19, agentId: "a1", name: "cloudflared" },
      { pid: 20, agentId: null, name: "ngrok" },
      { pid: 21, agentId: null, name: "frpc" },
      { pid: 22, agentId: null, name: "bore" },
      { pid: 23, agentId: null, name: "lt" },
    ];
    expect(tunnelsOf({ fs, accounts: { workers: 1001, chief: 1002 }, tunnels })).toEqual([
      { name: "cloudflared", owner: { kind: "agent", agentId: "a1" } },
      { name: "ngrok", owner: { kind: "account", account: "workers" } },
      { name: "frpc", owner: { kind: "account", account: "chief" } },
    ]);
    expect(tunnelsOf({ fs, accounts: null, tunnels })).toEqual([{ name: "cloudflared", owner: { kind: "agent", agentId: "a1" } }]);
  });
});

describe("exposureWarnings: the words", () => {
  const label = (id: string): string | null => ({ a1: "Shop front", a2: "Blog", a3: "Docs", a4: "Mail" })[id] ?? null;
  const TODO = "Ask the agent to stop it. To show a site, the agent uses a site ticket.";
  const agent = (id: string) => ({ kind: "agent" as const, agentId: id });
  it("one port, one program: the exact texts", () => {
    const w = exposureWarnings({ ports: [{ port: 3000, owner: agent("a1") }], tunnels: [{ name: "cloudflared", owner: agent("a1") }], label });
    expect(w).toEqual([
      { id: "agent-port-open", level: "warn", title: "An agent's program is open to the outside", text: 'Port 3000 answers on all addresses of your server. Agent: "Shop front".', todo: TODO },
      { id: "agent-tunnel", level: "warn", title: "An agent runs a tunnel program", text: 'The program "cloudflared" runs in agent "Shop front". It can make a port public.', todo: TODO },
    ]);
  });
  it("several ports and programs: one warning of each kind, at most 3 named", () => {
    const ports = [3000, 5173, 8080, 9000, 9001].map((port) => ({ port, owner: agent("a1") }));
    const [p] = exposureWarnings({ ports, tunnels: [], label });
    expect(p.text).toBe('Ports 3000, 5173, 8080 and 2 more answer on all addresses of your server. Agent: "Shop front".');
    const two = exposureWarnings({ ports: [{ port: 3000, owner: agent("a1") }, { port: 5173, owner: agent("a2") }, { port: 3000, owner: agent("a1") }], tunnels: [], label });
    expect(two).toHaveLength(1);
    expect(two[0].text).toBe('Ports 3000 and 5173 answer on all addresses of your server. Agents: "Shop front" and "Blog".');
    const t = exposureWarnings({ ports: [], tunnels: [{ name: "ngrok", owner: agent("a1") }, { name: "ssh", owner: agent("a2") }], label });
    expect(t).toHaveLength(1);
    expect(t[0].text).toBe('The programs "ngrok" and "ssh" run in agents "Shop front" and "Blog". They can make a port public.');
  });
  it("strong protection: words with no name", () => {
    const w = exposureWarnings({
      ports: [{ port: 3000, owner: { kind: "account", account: "workers" } }, { port: 8080, owner: { kind: "account", account: "chief" } }],
      tunnels: [{ name: "cloudflared", owner: { kind: "account", account: "workers" } }, { name: "ngrok", owner: { kind: "account", account: "chief" } }],
      label,
    });
    expect(w[0].text).toBe("Ports 3000 and 8080 answer on all addresses of your server. An agent and a lead or the fleet master.");
    expect(w[1].text).toBe('The programs "cloudflared" and "ngrok" run for an agent and for a lead or the fleet master. They can make a port public.');
    expect(exposureWarnings({ ports: [{ port: 3000, owner: { kind: "account", account: "chief" } }], tunnels: [], label })[0].text)
      .toBe("Port 3000 answers on all addresses of your server. A lead or the fleet master.");
  });
  it("an agent that is gone from the list: no name, still a warning; nothing found: no warning", () => {
    expect(exposureWarnings({ ports: [{ port: 3000, owner: agent("zz") }], tunnels: [], label })[0].text).toBe("Port 3000 answers on all addresses of your server. An agent.");
    expect(exposureWarnings({ ports: [], tunnels: [], label })).toEqual([]);
  });
});

describe("readExposure", () => {
  it("joins the reads", () => {
    const fs = fsOf({ tcp: TCP4, fds: { 10: ["socket:[5001]"] } });
    const w = readExposure({
      fs, accounts: null, selfUid: 1001, label: () => "Shop front",
      seen: { agentPids: [{ pid: 10, agentId: "a1" }], tunnels: [{ pid: 10, agentId: "a1", name: "ngrok" }] },
    });
    expect(w.map((x) => x.id)).toEqual(["agent-port-open", "agent-tunnel"]);
  });
});
