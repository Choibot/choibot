// server/agents/addrepo.test.ts — "Add repo" (POST /api/repos) of a GitHub address, with a made-up
// `git` on the PATH: a console with no SSH key for GitHub (ssh stops with "Host key verification
// failed", as on a console with strong protection) whose git has the GitHub login over HTTPS (the
// set-up's credential helper), and an older install whose SSH key works.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { registerAgentApi } from "./api.js";
import { addFailure, addRepoProblem, cloneGithub, githubSlug } from "./addrepo.js";
import { setGithubTokenSource } from "../gh/handoff.js";
import { SessionStore } from "./store.js";
import { EventHub } from "../events.js";

const run = promisify(execFile);

// The made-up git: every call goes to the log. A clone of an SSH address fails as ssh does with no
// known host (FAKE_SSH_OK=1: the SSH key works; FAKE_LEAVE=1: a folder is at the target after it;
// FAKE_SLOW=1: it waits 5 s). A clone of an https address of acme/secret is refused as GitHub
// refuses a repo that the login cannot read. Any other clone makes a repo with
// one commit at its last argument. Every other call goes to the real git.
const FAKE_GIT = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GIT_LOG"
if [ "$1" = "clone" ]; then
  for a in "$@"; do dest="$a"; done
  for a in "$@"; do
    case "$a" in
      git@*|ssh://*)
        [ "$FAKE_SLOW" = "1" ] && exec sleep 5
        if [ "$FAKE_SSH_OK" != "1" ]; then
          [ "$FAKE_LEAVE" = "1" ] && mkdir -p "$dest"
          echo "Host key verification failed." >&2
          echo "fatal: Could not read from remote repository." >&2
          exit 128
        fi
        break ;;
      https://*/acme/secret*)
        echo "remote: Repository not found." >&2
        echo "fatal: repository '$a/' not found" >&2
        exit 128 ;;
    esac
  done
  "$REAL_GIT" init -q -b main "$dest" && exec "$REAL_GIT" -C "$dest" -c user.name=test -c user.email=test commit -q --allow-empty -m init
fi
exec "$REAL_GIT" "$@"
`;

function fakeTerminals() {
  return { spawn() {}, kill() {}, has() { return false; }, write() {}, resize() {}, attach() { return null; } };
}

describe("POST /api/repos, a GitHub address", () => {
  let dir: string;
  let workspaceDir: string;
  let log: string;
  let store: SessionStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "addrepo-"));
    workspaceDir = join(dir, "ws");
    await run("mkdir", [workspaceDir]);
    const bin = join(dir, "bin");
    await run("mkdir", [bin]);
    await writeFile(join(bin, "git"), FAKE_GIT);
    await chmod(join(bin, "git"), 0o755);
    const realGit = (await run("sh", ["-c", "command -v git"])).stdout.trim();
    log = join(dir, "git.log");
    vi.stubEnv("REAL_GIT", realGit);
    vi.stubEnv("FAKE_GIT_LOG", log);
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    store = new SessionStore(join(dir, "store"));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    setGithubTokenSource(null);
    await rm(dir, { recursive: true, force: true });
  });

  const add = async (url: string) => {
    const app = Fastify();
    registerAgentApi(app, { terminals: fakeTerminals() as any, store, hub: new EventHub(), workspaceDir });
    return app.inject({ method: "POST", url: "/api/repos", payload: { url } });
  };
  const clones = async (): Promise<string[]> =>
    existsSync(log) ? (await readFile(log, "utf8")).split("\n").filter((l) => l.startsWith("clone ")) : [];

  it("no SSH key, the GitHub login over HTTPS: a private repo and a public repo of another owner are added", async () => {
    for (const [url, name] of [["https://github.com/acme/private-app", "private-app"], ["https://github.com/other-owner/public-lib.git", "public-lib"]]) {
      const res = await add(url);
      expect(res.statusCode, url).toBe(201);
      expect(res.json().repo, url).toEqual({ name, path: join(workspaceDir, name), branch: "main" });
    }
    // Today's SSH clone first, then the HTTPS address of the same owner/repo.
    expect(await clones()).toEqual([
      `clone git@github.com:acme/private-app.git ${join(workspaceDir, "private-app")}`,
      `clone https://github.com/acme/private-app.git ${join(workspaceDir, "private-app")}`,
      `clone git@github.com:other-owner/public-lib.git ${join(workspaceDir, "public-lib")}`,
      `clone https://github.com/other-owner/public-lib.git ${join(workspaceDir, "public-lib")}`,
    ]);
  });

  it("an older install whose SSH key works: one clone, the argv of today", async () => {
    vi.stubEnv("FAKE_SSH_OK", "1");
    const res = await add("https://github.com/acme/app");
    expect(res.statusCode).toBe(201);
    expect(await clones()).toEqual([`clone git@github.com:acme/app.git ${join(workspaceDir, "app")}`]);
  });

  it("the address with capital letters in the host (the way around of before) keeps working: one HTTPS clone, unchanged", async () => {
    const res = await add("https://GitHub.com/acme/app.git");
    expect(res.statusCode).toBe(201);
    expect(res.json().repo.path).toBe(join(workspaceDir, "app"));
    expect(await clones()).toEqual([`clone https://GitHub.com/acme/app.git ${join(workspaceDir, "app")}`]);
  });

  it("GitHub refuses the repo: one line with the set-up's words, no git text, no folder", async () => {
    const res = await add("https://github.com/acme/secret");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: addRepoProblem("auth", false), reason: "auth" });
    expect(res.json().error).toBe("GitHub refused the copy. Check on github.com that your account can read this repo. For a repo of an organisation, an owner must allow “GitHub CLI” first.");
    expect(await clones()).toHaveLength(2);
    expect(existsSync(join(workspaceDir, "secret"))).toBe(false);
  });

  it("with the ChoiBot GitHub app, a refusal says to change the repos on GitHub", async () => {
    vi.stubEnv("GITHUB_APP_LOGIN", "1");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.test-client");
    setGithubTokenSource(async () => "ghu_madeUpToken0000000000");
    const res = await add("git@github.com:acme/secret.git");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: "GitHub refused the copy. Change the repos on GitHub, then add the repo again.", reason: "auth", app: true });
    expect(await clones()).toEqual([
      `clone git@github.com:acme/secret.git ${join(workspaceDir, "secret")}`,
      `clone https://github.com/acme/secret.git ${join(workspaceDir, "secret")}`,
    ]);
  });

  it("the app switch on but the app not connected: the line of the gh login", async () => {
    vi.stubEnv("GITHUB_APP_LOGIN", "1");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.test-client");
    const res = await add("https://github.com/acme/secret");
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: addRepoProblem("auth", false), reason: "auth" });
  });

  it("strong protection: both clones take the address after \"--\"", async () => {
    for (const [k, v] of Object.entries({ CHIEF_ENABLED: "1", CHIEF_USER_AUTH: "log", CHIEF_CONSOLE_URL: "http://127.0.0.1:4999", CHIEF_AGENT_UID: "1001" })) vi.stubEnv(k, v);
    const res = await add("https://github.com/acme/app");
    expect(res.statusCode).toBe(201);
    expect(await clones()).toEqual([
      `clone -- git@github.com:acme/app.git ${join(workspaceDir, "app")}`,
      `clone -- https://github.com/acme/app.git ${join(workspaceDir, "app")}`,
    ]);
  });

  it("a folder at the target after the first clone: no second clone", async () => {
    vi.stubEnv("FAKE_LEAVE", "1");
    const res = await add("https://github.com/acme/app");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBe("auth");
    expect(await clones()).toHaveLength(1);
  });

  it("an SSH address that is not GitHub: one clone and git's text, as before", async () => {
    const res = await add("git@git.example.org:acme/app.git");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBeUndefined();
    expect(res.json().error).toMatch(/Host key verification failed/);
    expect(await clones()).toEqual([`clone git@git.example.org:acme/app.git ${join(workspaceDir, "app")}`]);
  });

  it("a first clone stopped on its time limit: no second clone", async () => {
    vi.stubEnv("FAKE_SLOW", "1");
    const dest = join(workspaceDir, "app");
    expect(await cloneGithub("acme/app", "git@github.com:acme/app.git", ["clone", "git@github.com:acme/app.git", dest], dest, 300)).toBe("timeout");
    expect(await clones()).toHaveLength(1);
  });

  it("an address that is not GitHub: one clone and git's text, as before", async () => {
    const res = await add("https://git.example.org/acme/secret.git");
    expect(res.statusCode).toBe(400);
    expect(res.json().reason).toBeUndefined();
    expect(res.json().error).toMatch(/Repository not found/);
    expect(await clones()).toEqual([`clone https://git.example.org/acme/secret.git ${join(workspaceDir, "secret")}`]);
  });
});

describe("githubSlug", () => {
  it("takes the GitHub addresses that a person writes", () => {
    for (const u of ["https://github.com/acme/app", "https://github.com/acme/app.git", " https://github.com/acme/app/ ", "https://GitHub.com/acme/app.git",
      "git@github.com:acme/app.git", "git@github.com:acme/app", "ssh://git@github.com/acme/app.git"]) expect(githubSlug(u), u).toBe("acme/app");
    expect(githubSlug("https://github.com/my-org/my.repo_1.git")).toBe("my-org/my.repo_1");
  });
  it("takes no other host, no option-like part, nothing more than owner/repo", () => {
    for (const u of ["https://gitlab.com/acme/app", "https://github.com.example.org/acme/app", "https://user:x@github.com/acme/app", "https://github.com/-x/app",
      "https://github.com/acme/-app", "https://github.com/acme/app/tree/main", "https://github.com/acme/app?x=1", "https://github.com/acme/app#x",
      "git@github.com:acme/app b", "http://github.com/acme/app", "/home/acme/app", "--upload-pack=x", ""]) expect(githubSlug(u), u).toBeNull();
  });
});

describe("addFailure", () => {
  it("reads git's words", () => {
    expect(addFailure({ stderr: "remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found" })).toBe("auth");
    expect(addFailure({ stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" })).toBe("auth");
    expect(addFailure({ stderr: "fatal: unable to access 'https://github.com/a/b.git/': The requested URL returned error: 403" })).toBe("auth");
    expect(addFailure({ stderr: "fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com" })).toBe("network");
    expect(addFailure({ stderr: "fatal: write error: No space left on device" })).toBe("disk");
    expect(addFailure({ killed: true, signal: "SIGTERM", stderr: "" })).toBe("timeout");
    expect(addFailure({ stderr: "fatal: something else" })).toBe("failed");
  });
});
