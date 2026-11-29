import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AT_NOT_CHECKED, JOBS_HINT, LINGER_DIR, SSHD_DIRS, SSHD_DROPIN, SSH_HINT, jobRule, jobsLine, realJobsIo, sshLine, type FileRead, type JobsIo } from "./agentjobs.js";

const PASSWD = "root:x:0:0:root:/root:/bin/bash\nchoibot-agent:x:1001:1001::/nonexistent:/usr/sbin/nologin\nchoibot-chief:x:1002:1002::/nonexistent:/usr/sbin/nologin\n";

// Files by path: a text, "unreadable", or absent. Linger files: the names that have one.
function io(files: Record<string, string>, linger: string[] | "unreadable" = []): JobsIo {
  return {
    read: (p): FileRead => (p in files ? (files[p] === "unreadable" ? { unreadable: "EACCES" } : { text: files[p] }) : { missing: true }),
    exists: (p) => {
      if (linger === "unreadable") return { unreadable: "EACCES" };
      return p.startsWith(`${LINGER_DIR}/`) && linger.includes(p.slice(LINGER_DIR.length + 1));
    },
  };
}
const DENIED = { "/etc/passwd": PASSWD, "/etc/cron.deny": "choibot-agent\nchoibot-chief\n", "/etc/at.deny": "daemon\nchoibot-agent\nchoibot-chief\n" };

describe("jobRule", () => {
  it("cron: the allow file wins, else the deny file, else every account", () => {
    expect(jobRule(io({ "/etc/cron.allow": "root\nchoibot\n" }), "cron", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({ "/etc/cron.allow": "root\nchoibot-agent\n", "/etc/cron.deny": "choibot-agent\n" }), "cron", "choibot-agent"))
      .toEqual({ use: true, why: "listed in /etc/cron.allow" });
    expect(jobRule(io({ "/etc/cron.deny": "# choibot-agent\nchoibot-agentx\n" }), "cron", "choibot-agent"))
      .toEqual({ use: true, why: "not listed in /etc/cron.deny" });
    // A deny line counts only with its new line (crontab drops the last character of each line it
    // reads); an allow file counts its last line too.
    expect(jobRule(io({ "/etc/cron.deny": "x\nchoibot-agent" }), "cron", "choibot-agent"))
      .toEqual({ use: true, why: "listed in /etc/cron.deny only as its last line, with no new line after it" });
    expect(jobRule(io({ "/etc/at.deny": "choibot-agent" }), "at", "choibot-agent"))
      .toEqual({ use: true, why: "listed in /etc/at.deny only as its last line, with no new line after it" });
    expect(jobRule(io({ "/etc/cron.deny": "x\nchoibot-agent\n" }), "cron", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({ "/etc/cron.allow": "root\nchoibot-agent" }), "cron", "choibot-agent")).toEqual({ use: true, why: "listed in /etc/cron.allow" });
    expect(jobRule(io({}), "cron", "choibot-agent")).toEqual({ use: true, why: "no /etc/cron.allow and no /etc/cron.deny" });
  });

  it("a name is an exact line, as cron and at compare it: a space or a carriage return makes another name", () => {
    expect(jobRule(io({ "/etc/cron.allow": "root\n choibot-agent \n" }), "cron", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({ "/etc/at.allow": "choibot-agent\r\n" }), "at", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({ "/etc/cron.deny": " choibot-agent\n" }), "cron", "choibot-agent")).toEqual({ use: true, why: "not listed in /etc/cron.deny" });
    expect(jobRule(io({ "/etc/at.deny": "choibot-agent \nchoibot-agent\r\n" }), "at", "choibot-agent")).toEqual({ use: true, why: "not listed in /etc/at.deny" });
  });

  it("at: the allow file wins, else the deny file, else root only", () => {
    expect(jobRule(io({ "/etc/at.allow": "root\n" }), "at", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({ "/etc/at.allow": "choibot-agent\n" }), "at", "choibot-agent")).toEqual({ use: true, why: "listed in /etc/at.allow" });
    expect(jobRule(io({ "/etc/at.deny": "daemon\n" }), "at", "choibot-agent")).toEqual({ use: true, why: "not listed in /etc/at.deny" });
    expect(jobRule(io({ "/etc/at.deny": "choibot-agent\n" }), "at", "choibot-agent")).toEqual({ use: false });
    expect(jobRule(io({}), "at", "choibot-agent")).toEqual({ use: false });
  });

  it("a file that cannot be read gives no answer", () => {
    expect(jobRule(io({ "/etc/at.allow": "unreadable", "/etc/at.deny": "choibot-agent\n" }), "at", "choibot-agent")).toEqual({ unreadable: "/etc/at.allow", code: "EACCES" });
    expect(jobRule(io({ "/etc/at.deny": "unreadable" }), "at", "choibot-agent")).toEqual({ unreadable: "/etc/at.deny", code: "EACCES" });
    expect(jobRule(io({ "/etc/cron.deny": "unreadable" }), "cron", "choibot-agent")).toEqual({ unreadable: "/etc/cron.deny", code: "EACCES" });
  });
});

describe("jobsLine", () => {
  it("ok: both accounts denied by the deny files (the strong set-up)", () => {
    expect(jobsLine([1001, 1002], io(DENIED))).toEqual({ ok: true, detail: "choibot-agent and choibot-chief: cannot add cron or at jobs, no linger file" });
  });

  it("ok: the allow files of the hosted image", () => {
    const files = { "/etc/passwd": PASSWD, "/etc/cron.allow": "root\nchoibot\n", "/etc/at.allow": "root\nchoibot\n" };
    expect(jobsLine([1001], io(files))).toEqual({ ok: true, detail: "choibot-agent: cannot add cron or at jobs, no linger file" });
  });

  it("names each account that can add cron or at jobs, and each linger file", () => {
    const r = jobsLine([1001, 1002], io({ "/etc/passwd": PASSWD, "/etc/at.deny": "choibot-agent\n" }, ["choibot-chief"]));
    expect(r).toEqual({
      ok: false,
      detail: "choibot-agent can add cron jobs (no /etc/cron.allow and no /etc/cron.deny); "
        + "choibot-chief can add cron jobs (no /etc/cron.allow and no /etc/cron.deny); choibot-chief can add at jobs (not listed in /etc/at.deny); "
        + "choibot-chief has a linger file (/var/lib/systemd/linger/choibot-chief)",
      hint: JOBS_HINT,
    });
  });

  it("an /etc/at.deny for root only (the at package's mode): at is not checked, with no warning", () => {
    expect(jobsLine([1001, 1002], io({ ...DENIED, "/etc/at.deny": "unreadable" })))
      .toEqual({ ok: true, detail: `choibot-agent and choibot-chief: cannot add cron jobs, no linger file; ${AT_NOT_CHECKED}` });
    // Another problem still warns, and the line names the at part too.
    const r = jobsLine([1001], io({ "/etc/passwd": PASSWD, "/etc/at.deny": "unreadable" }));
    expect(r).toEqual({ ok: false, detail: `choibot-agent can add cron jobs (no /etc/cron.allow and no /etc/cron.deny); ${AT_NOT_CHECKED}`, hint: JOBS_HINT });
    // An at.allow that cannot be read, or another error on at.deny, is "not readable".
    expect(jobsLine([1001], io({ ...DENIED, "/etc/at.allow": "unreadable" }))).toEqual({ ok: false, detail: "not readable: /etc/at.allow", hint: JOBS_HINT });
    const eio: JobsIo = { ...io(DENIED), read: (p) => (p === "/etc/at.deny" ? { unreadable: "EIO" } : io(DENIED).read(p)) };
    expect(jobsLine([1001], eio)).toEqual({ ok: false, detail: "not readable: /etc/at.deny", hint: JOBS_HINT });
  });

  it("says 'not readable', never 'ok', for a file it cannot read", () => {
    expect(jobsLine([1001], io({ ...DENIED, "/etc/cron.deny": "unreadable" }))).toEqual({ ok: false, detail: "not readable: /etc/cron.deny", hint: JOBS_HINT });
    expect(jobsLine([1001], io(DENIED, "unreadable"))).toMatchObject({ ok: false, detail: `not readable: ${LINGER_DIR}` });
    expect(jobsLine([1001], io({ ...DENIED, "/etc/passwd": "unreadable" })))
      .toMatchObject({ ok: false, detail: "/etc/passwd is not readable (EACCES): the accounts are not known" });
  });

  it("names a uid with no account, and checks one uid once", () => {
    expect(jobsLine([1001, 1009], io(DENIED))).toMatchObject({ ok: false, detail: "uid 1009 has no account name in /etc/passwd" });
    expect(jobsLine([1001, 1001], io(DENIED))).toEqual({ ok: true, detail: "choibot-agent: cannot add cron or at jobs, no linger file" });
  });
});

describe("sshLine: the drop-in file of sshd that the root step writes", () => {
  // Files by path; sshd: the path of the sshd program that is there (or one that cannot be
  // looked at), or none.
  const sio = (files: Record<string, string>, sshd: string | null | { unreadable: string } = "/usr/sbin/sshd"): JobsIo => ({
    read: (p): FileRead => (p in files ? (files[p] === "unreadable" ? { unreadable: "EACCES" } : { text: files[p] }) : { missing: true }),
    exists: (p) => (sshd !== null && typeof sshd === "object" ? (p === "/usr/sbin/sshd" ? sshd : false) : p === sshd),
  });
  const LINE = "DenyUsers choibot-agent choibot-chief\n";

  it("ok: one DenyUsers line with both accounts (the line of the root step)", () => {
    expect(SSHD_DROPIN).toBe("/etc/ssh/sshd_config.d/choibot-agents.conf");
    expect(sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD, [SSHD_DROPIN]: LINE }))).toEqual({
      ok: true, detail: `${SSHD_DROPIN} denies choibot-agent and choibot-chief (the proof with sshd -T is the root step's "ssh" line)`,
    });
  });

  it("no SSH server: ok, with no file; the test is the root step's (an sshd program in the same folders, a link counts)", () => {
    const none = `no sshd in ${SSHD_DIRS.join(", ")}: no SSH server`;
    expect(sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD }, null))).toEqual({ ok: true, detail: none });
    // An sshd_config with no sshd program is no SSH server; an sshd in any of the folders is one.
    expect(sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD, "/etc/ssh/sshd_config": "Port 22\n" }, "/etc/ssh/sshd_config"))).toEqual({ ok: true, detail: none });
    for (const d of SSHD_DIRS) expect(sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD }, `${d}/sshd`)).ok).toBe(false);
    // A folder that cannot be looked at is no answer: not ok.
    expect(sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD }, { unreadable: "EACCES" })).ok).toBe(false);
  });

  it("not ok, with the one hint: no file, a file it cannot read, another text, an account missing, no new line", () => {
    const bad = (files: Record<string, string>) => sshLine([1001, 1002], sio({ "/etc/passwd": PASSWD, ...files }));
    expect(bad({})).toEqual({ ok: false, detail: `no ${SSHD_DROPIN}: sshd may let choibot-agent and choibot-chief log in`, hint: SSH_HINT });
    expect(bad({ [SSHD_DROPIN]: "unreadable" })).toEqual({ ok: false, detail: `${SSHD_DROPIN} is not readable (EACCES)`, hint: SSH_HINT });
    expect(bad({ [SSHD_DROPIN]: "DenyUsers choibot-agent\n" })).toEqual({ ok: false, detail: `${SSHD_DROPIN} is not one DenyUsers line with choibot-chief`, hint: SSH_HINT });
    for (const text of ["DenyUsers choibot-agent choibot-chief", `${LINE}PermitRootLogin yes\n`, `# x\n${LINE}`, "DenyUsers  choibot-agent choibot-chief\n", "denyusers choibot-agent choibot-chief\n"]) {
      expect(bad({ [SSHD_DROPIN]: text })).toEqual({ ok: false, detail: `${SSHD_DROPIN} is not one DenyUsers line with choibot-agent and choibot-chief`, hint: SSH_HINT });
    }
    expect(sshLine([1001, 1009], sio({ "/etc/passwd": PASSWD, [SSHD_DROPIN]: LINE }))).toMatchObject({ ok: false, detail: "uid 1009 has no account name in /etc/passwd" });
    expect(SSH_HINT).toContain('its "ssh" step writes that file and proves it with sshd -T');
  });
});

describe("realJobsIo", () => {
  it("reads a text, a missing file and a file it cannot open; a link counts as there", () => {
    const root = mkdtempSync(join(tmpdir(), "jobsio-"));
    try {
      writeFileSync(join(root, "a"), "x\n");
      expect(realJobsIo.read(join(root, "a"))).toEqual({ text: "x\n" });
      expect(realJobsIo.read(join(root, "none"))).toEqual({ missing: true });
      mkdirSync(join(root, "dir"));
      expect(realJobsIo.read(join(root, "dir"))).toEqual({ unreadable: "EISDIR" });
      symlinkSync(join(root, "gone"), join(root, "link"));
      expect(realJobsIo.exists(join(root, "link"))).toBe(true);
      expect(realJobsIo.exists(join(root, "none"))).toBe(false);
      expect(realJobsIo.exists(join(root, "a", "b"))).toEqual({ unreadable: "ENOTDIR" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
