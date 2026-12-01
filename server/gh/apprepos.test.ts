// server/gh/apprepos.test.ts — the repos that the ChoiBot app reaches, read from a fake GitHub
// API (testkit.ts): the token only in the Authorization header, no read at all with no token,
// a push only where the person may push AND the installation may write, GitHub's own settings
// pages only as the links to change the repos, the signed-in login and whose each repo is (own,
// an organisation's, or shared by another person), own repos first.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppReposError, listAppRepos } from "./apprepos.js";
import { FAKE_ACCESS, fakeGithub, type FakeGithub } from "./testkit.js";

let gh: FakeGithub;
// The signed-in login of every test (a made-up account), unless a test answers /user itself.
beforeEach(async () => { gh = await fakeGithub(); gh.answer("/user", { body: { login: "ana", id: 101, type: "User" } }); });
afterEach(async () => { await gh.close(); });

const install = (id: number, login: string, contents: string, html = `https://github.com/settings/installations/${id}`, type = "User") => ({
  id, account: { login, type }, html_url: html, repository_selection: "selected", permissions: { contents, metadata: "read" },
});
const orgInstall = (id: number, login: string, contents = "write") =>
  install(id, login, contents, `https://github.com/organizations/${login}/settings/installations/${id}`, "Organization");
const repo = (full: string, o: { push?: boolean; pushed?: string; archived?: boolean } = {}) => ({
  full_name: full, private: true, archived: o.archived ?? false, language: "TypeScript", pushed_at: o.pushed ?? "2026-11-20T10:00:00Z", size: 1200,
  permissions: { admin: false, push: o.push ?? true, pull: true },
});

describe("listAppRepos", () => {
  it("reads nothing with no token", async () => {
    await expect(listAppRepos({ token: async () => null, api: gh.base })).rejects.toMatchObject({ why: "not-connected" });
    expect(gh.requests).toEqual([]);
  });

  it("lists the repos of each installation, newest push first, with the links to change them", async () => {
    gh.answer("/user/installations", { body: { total_count: 2, installations: [
      install(11, "ana", "write"),
      orgInstall(12, "acme", "read"),
    ] } });
    gh.answer("/user/installations/11/repositories", { body: { total_count: 2, repositories: [repo("ana/site", { pushed: "2026-11-01T00:00:00Z" }), repo("ana/old", { archived: true })] } });
    gh.answer("/user/installations/12/repositories", { body: { total_count: 1, repositories: [repo("acme/shop", { pushed: "2026-11-25T00:00:00Z" })] } });
    const r = await listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base });
    expect(r.repos.map((x) => [x.slug, x.push, x.archived])).toEqual([
      // The person's own repos first, then the organisation's. acme's installation may only read
      // contents: no push there, whatever the person may do.
      ["ana/old", true, true], ["ana/site", true, false], ["acme/shop", false, false],
    ]);
    expect(r.manage).toEqual([
      { account: "ana", url: "https://github.com/settings/installations/11" },
      { account: "acme", url: "https://github.com/organizations/acme/settings/installations/12" },
    ]);
    expect(r.capped).toBe(false);
    for (const q of gh.requests) {
      expect(q.method).toBe("GET");
      expect(q.headers.authorization).toBe(`Bearer ${FAKE_ACCESS}`);
      expect(q.query).not.toContain(FAKE_ACCESS);
    }
  });

  it("says the signed-in login and, for each installation, its account, its type and if it is the person's own", async () => {
    gh.answer("/user", { body: { login: "Rin-Dev", id: 202, type: "User" } });
    gh.answer("/user/installations", { body: { installations: [
      install(21, "kai-lab", "write"), install(22, "rin-dev", "write"), orgInstall(23, "orbit-co"),
    ] } });
    gh.answer("/user/installations/21/repositories", { body: { repositories: [repo("kai-lab/tool", { pushed: "2026-11-29T00:00:00Z" })] } });
    gh.answer("/user/installations/22/repositories", { body: { repositories: [repo("rin-dev/notes", { pushed: "2026-10-01T00:00:00Z" })] } });
    gh.answer("/user/installations/23/repositories", { body: { repositories: [repo("orbit-co/app", { pushed: "2026-11-28T00:00:00Z" })] } });
    const r = await listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base });
    expect(r.login).toBe("Rin-Dev");
    // own: the account is the signed-in login, with no regard to case.
    expect(r.installs).toEqual([
      { account: "kai-lab", type: "User", own: false },
      { account: "rin-dev", type: "User", own: true },
      { account: "orbit-co", type: "Organization", own: false },
    ]);
    // Own repos first, then the organisation's, then the ones another person shares; in each
    // group the newest push first.
    expect(r.repos.map((x) => [x.slug, x.whose])).toEqual([["rin-dev/notes", "own"], ["orbit-co/app", "org"], ["kai-lab/tool", "shared"]]);
    // Never the link to change the installation of another person's account: only that person
    // can change it.
    expect(r.manage.map((m) => m.account)).toEqual(["rin-dev", "orbit-co"]);
    // The token reads the login in its header too, never in the address.
    const me = gh.requests.find((q) => q.path === "/user");
    expect(me?.headers.authorization).toBe(`Bearer ${FAKE_ACCESS}`);
  });

  it("with no installation on the person's own account: every repo of another person is shared", async () => {
    gh.answer("/user/installations", { body: { installations: [install(31, "kai-lab", "write")] } });
    gh.answer("/user/installations/31/repositories", { body: { repositories: [repo("kai-lab/tool")] } });
    const r = await listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base });
    expect(r.installs).toEqual([{ account: "kai-lab", type: "User", own: false }]);
    expect(r.repos.map((x) => x.whose)).toEqual(["shared"]);
    expect(r.manage).toEqual([]);
  });

  it("gives no list when GitHub gives no login", async () => {
    gh.answer("/user", { body: { id: 7 } });
    gh.answer("/user/installations", { body: { installations: [] } });
    await expect(listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base })).rejects.toMatchObject({ why: "no-answer" });
  });

  it("follows the pages of an installation", async () => {
    gh.answer("/user/installations", { body: { installations: [install(11, "ana", "write")] } });
    const full = Array.from({ length: 100 }, (_, i) => repo(`ana/r${i}`));
    gh.answer("/user/installations/11/repositories", { body: { repositories: full } }, { body: { repositories: [repo("ana/last")] } });
    const r = await listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base });
    expect(r.repos).toHaveLength(101);
    expect(gh.requests.filter((q) => q.path.endsWith("/repositories")).map((q) => q.query)).toEqual(["?per_page=100&page=1", "?per_page=100&page=2"]);
  });

  it("never gives a link that is not one of GitHub's settings pages", async () => {
    gh.answer("/user/installations", { body: { installations: [install(11, "ana", "write", "https://evil.example/settings/installations/11")] } });
    gh.answer("/user/installations/11/repositories", { body: { repositories: [] } });
    expect((await listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base })).manage).toEqual([]);
  });

  it("says refused on a 401, and no-answer on a 5xx", async () => {
    gh.answer("/user/installations", { status: 401, body: { message: "Bad credentials" } });
    await expect(listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base })).rejects.toBeInstanceOf(AppReposError);
    await expect(listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base })).rejects.toMatchObject({ why: "refused" });
    gh.answer("/user/installations", { status: 502, body: { message: "x" } });
    await expect(listAppRepos({ token: async () => FAKE_ACCESS, api: gh.base })).rejects.toMatchObject({ why: "no-answer" });
  });
});
