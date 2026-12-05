import { describe, expect, it, vi } from "vitest";
import { STEPS, TOUR_STEPS, type StepStatus } from "../../server/setup/steps";
import { loadEdition, resetEdition } from "./edition";
import { fetchSetup, fetchSetupHome, firstTurn, headline, progress, readHomeHint, setupRows, setupStatus, stateWord, writeHomeHint, SETUP_HOME_KEY, type SetupAnswer } from "./setup";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const step = (id: string, state: StepStatus["state"], text: string, extra: Partial<StepStatus> = {}): StepStatus =>
  ({ id, title: "t", why: "w", optional: false, state, text, ...extra } as StepStatus);
const answer = (steps: StepStatus[]): SetupAnswer => ({ steps, checkedAt: 1, home: true });

// A new install right after the pairing: 4 steps done, GitHub is the user's turn.
const HALF = answer([
  step("install", "done", "Node 22, the tools and the service are ready"), step("claude", "done", "Logged in"),
  step("access", "done", "The private address is ready"), step("pair", "done", "1 device paired"),
  step("github", "todo", "GitHub is not connected.", { error: "GitHub answered: not logged in." }),
  step("repo", "blocked", "First: Connect GitHub.", { blockedBy: "github" }),
  step("agent", "blocked", "First: Pick a repo."), step("merge", "blocked", "First: Start the first agent."),
  step("phone", "todo", "Only 1 device is paired."), step("telegram", "todo", "No Telegram bot is set up."),
  step("lead", "blocked", "First: Pick a repo."),
]);

describe("setupRows", () => {
  it("shows the whole list before any answer, and no step is done", () => {
    const rows = setupRows(null);
    // A step that a console may leave out (the second sign-in) waits for the answer that holds it.
    const always = STEPS.filter((s) => !s.sometimes);
    expect(rows.map((r) => r.id)).toEqual(always.map((s) => s.id));
    expect(rows.map((r) => r.title)).toEqual(always.map((s) => s.title));
    expect(rows.every((r) => r.state === "checking")).toBe(true);
    expect(headline(rows)).toBe("Checking the steps…");
    expect(progress(rows)).toEqual({ done: 0, total: 8 });
  });

  it("gives each step its state: done, your turn, waits, optional", () => {
    const rows = setupRows(HALF);
    expect(rows.map((r) => `${r.id}:${r.state}`)).toEqual([
      "install:done", "claude:done", "access:done", "pair:done", "github:turn", "repo:waits", "agent:waits", "merge:waits",
      "phone:optional", "telegram:optional", "lead:waits",
    ]);
    expect(rows.map(stateWord)).toEqual(["Done", "Done", "Done", "Done", "Your turn", "Waits", "Waits", "Waits", "Optional", "Optional", "Waits"]);
    expect(rows[4]).toMatchObject({ text: "GitHub is not connected.", error: "GitHub answered: not logged in." });
    expect(progress(rows)).toEqual({ done: 4, total: 8 });
    expect(firstTurn(rows)?.id).toBe("github");
    expect(headline(rows)).toBe("Step 5 of 8 · Connect GitHub");
  });

  it("takes its titles from the list, not from the answer, and never marks a step it did not get as done", () => {
    const rows = setupRows(answer([step("install", "done", "Ready", { title: "<b>x</b>" }), { id: "claude", state: "done" } as StepStatus]));
    expect(rows[0]).toMatchObject({ state: "done", title: STEPS[0].title });
    expect(rows[1].state).toBe("checking"); // no text: not a step of this list
    expect(rows[2].state).toBe("checking");
  });

  it("says when the set-up is done; the optional steps do not count", () => {
    const done = setupRows(answer(STEPS.map((s) => step(s.id, s.optional ? "todo" : "done", "x"))));
    expect(progress(done)).toEqual({ done: 8, total: 8 });
    expect(headline(done)).toBe("Set-up is done");
    expect(firstTurn(done)).toBeNull();
  });

  it("counts when every open step waits (the list was not checked here)", () => {
    const rows = setupRows(answer(STEPS.map((s) => step(s.id, "blocked", "First: x."))));
    expect(headline(rows)).toBe("0 of 8 steps done");
  });
});

describe("one step for GitHub with the ChoiBot app (githubApp)", () => {
  const app = (a: SetupAnswer): SetupAnswer => ({ ...a, githubApp: true });
  const withRepo = (gh: StepStatus, repo: StepStatus): SetupAnswer =>
    app({ ...HALF, steps: HALF.steps.map((x) => (x.id === "github" ? gh : x.id === "repo" ? repo : x)) });

  it("has no row 'Pick a repo': one step less, and what waited for it waits for Connect GitHub", () => {
    const rows = setupRows(app(HALF));
    expect(rows.map((r) => r.id)).not.toContain("repo");
    expect(progress(rows)).toEqual({ done: 4, total: 7 });
    expect(headline(rows)).toBe("Step 5 of 7 · Connect GitHub");
    expect(rows.find((r) => r.id === "github")).toMatchObject({ state: "turn", part: "github", app: true, text: "GitHub is not connected.", error: "GitHub answered: not logged in." });
    expect(rows.find((r) => r.id === "agent")?.text).toBe("First: Connect GitHub.");
    expect(rows.find((r) => r.id === "lead")?.text).toBe("First: Connect GitHub.");
  });

  it("after the approval, the same row is the choice of the repo; with both checks done it is done", () => {
    const approved = setupRows(withRepo(step("github", "done", "Connected as ana-dev"), step("repo", "todo", "No repo is on your server yet.")));
    expect(approved.find((r) => r.id === "github")).toMatchObject({ state: "turn", part: "repo", text: "No repo is on your server yet." });
    expect(approved.find((r) => r.id === "github")?.error).toBeUndefined();
    expect(progress(approved)).toEqual({ done: 4, total: 7 });
    const both = setupRows(withRepo(step("github", "done", "Connected as ana-dev"), step("repo", "done", "shop")));
    expect(both.find((r) => r.id === "github")).toMatchObject({ state: "done", text: "Connected as ana-dev · shop" });
    expect(progress(both)).toEqual({ done: 5, total: 7 });
  });

  it("the old gh login keeps its two rows", () => {
    const rows = setupRows(HALF);
    expect(rows.map((r) => r.id)).toContain("repo");
    expect(progress(rows)).toEqual({ done: 4, total: 8 });
    expect(rows.find((r) => r.id === "github")?.part).toBeUndefined();
  });

  it("reads the flag from the server's answer, and only a true", async () => {
    const f = vi.fn(async () => json(200, { steps: [], checkedAt: 1, home: true, githubApp: true }));
    expect((await fetchSetup({ fetch: f as never })).githubApp).toBe(true);
    const g = vi.fn(async () => json(200, { steps: [], checkedAt: 1, home: true, githubApp: "yes" }));
    expect((await fetchSetup({ fetch: g as never })).githubApp).toBeUndefined();
  });
});

describe("the name for commits on the GitHub row (commitName)", () => {
  it("fetchSetup keeps a true or a false, and nothing else", async () => {
    const read = (v: unknown) => fetchSetup({ fetch: (async () => json(200, { steps: [], checkedAt: 1, home: true, commitName: v })) as never });
    expect((await read(true)).commitName).toBe(true);
    expect((await read(false)).commitName).toBe(false);
    expect((await read("no")).commitName).toBeUndefined();
    expect("commitName" in (await fetchSetup({ fetch: (async () => json(200, { steps: [] })) as never }))).toBe(false);
  });

  it("only the GitHub row gets it, also as the one row of the ChoiBot app", () => {
    const rows = setupRows({ ...HALF, commitName: false });
    expect(rows.find((r) => r.id === "github")?.commitName).toBe(false);
    expect(rows.filter((r) => r.id !== "github").every((r) => !("commitName" in r))).toBe(true);
    expect(setupRows({ ...HALF, commitName: true }).find((r) => r.id === "github")?.commitName).toBe(true);
    expect(setupRows({ ...HALF, commitName: true, githubApp: true }).find((r) => r.id === "github")).toMatchObject({ app: true, part: "github", commitName: true });
    // An answer with no fact (an older server): the row has none.
    expect("commitName" in (setupRows(HALF).find((r) => r.id === "github") ?? {})).toBe(false);
  });
});

describe("a done step with a repo on the server that has no GitHub (local)", () => {
  const LOCAL = answer([
    ...HALF.steps.filter((x) => x.id !== "github" && x.id !== "repo"),
    step("github", "done", "No GitHub: your code stays on your server. You can connect GitHub later in Settings.", { local: "my-project" }),
    step("repo", "done", "my-project", { local: "my-project" }),
  ]);
  it("the GitHub row and the repo row name the repo in their one line", () => {
    const rows = setupRows(LOCAL);
    expect(rows.find((r) => r.id === "github")).toMatchObject({ state: "done", local: "my-project", why: "No GitHub. Your code is in my-project on your server." });
    expect(rows.find((r) => r.id === "repo")).toMatchObject({ state: "done", local: "my-project", why: "Your repo: my-project, on your server." });
    expect(rows.filter((r) => r.id !== "github" && r.id !== "repo").every((r) => !("local" in r))).toBe(true);
  });
  it("the one row of the ChoiBot app keeps it", () => {
    expect(setupRows({ ...LOCAL, githubApp: true }).find((r) => r.id === "github")).toMatchObject({ app: true, local: "my-project", why: "No GitHub. Your code is in my-project on your server." });
  });
  it("an open row, or a done row with a GitHub repo, keeps its own line", () => {
    expect("local" in (setupRows(HALF).find((r) => r.id === "github") ?? {})).toBe(false);
    const gh = setupRows(answer([...HALF.steps.filter((x) => x.id !== "github"), step("github", "todo", "GitHub is not connected.", { local: "my-project" })]));
    expect(gh.find((r) => r.id === "github")).toMatchObject({ why: "Your agents open pull requests with your GitHub account." });
    expect("local" in (gh.find((r) => r.id === "github") ?? {})).toBe(false);
  });
});

describe("a git too old for a repo with no GitHub (gitTooOld)", () => {
  const LINE = "Your server's git is too old for a repo with no GitHub. It needs git 2.38 or newer.";
  it("fetchSetup keeps a line, and nothing else", async () => {
    const read = (v: unknown) => fetchSetup({ fetch: (async () => json(200, { steps: [], checkedAt: 1, home: true, gitTooOld: v })) as never });
    expect((await read(LINE)).gitTooOld).toBe(LINE);
    for (const v of [true, "", 7]) expect("gitTooOld" in (await read(v)), String(v)).toBe(false);
  });

  it("only the GitHub row gets it, also as the one row of the ChoiBot app", () => {
    const rows = setupRows({ ...HALF, commitName: true, gitTooOld: LINE });
    expect(rows.find((r) => r.id === "github")?.gitTooOld).toBe(LINE);
    expect(rows.filter((r) => r.id !== "github").every((r) => !("gitTooOld" in r))).toBe(true);
    expect(setupRows({ ...HALF, commitName: true, gitTooOld: LINE, githubApp: true }).find((r) => r.id === "github")).toMatchObject({ app: true, gitTooOld: LINE });
    expect("gitTooOld" in (setupRows({ ...HALF, commitName: true }).find((r) => r.id === "github") ?? {})).toBe(false);
  });
});

describe("the Set-up row of Settings", () => {
  it("is green only when every required step is done, and quiet when steps are open", () => {
    expect(setupStatus(8, 8, true, false)).toEqual({ tone: "ok", text: "Set-up is done" });
    expect(setupStatus(3, 8, true, false)).toEqual({ tone: "off", text: "3 of 8 steps done" });
    expect(setupStatus(0, 8, false, false)).toEqual({ tone: "load", text: "Checking…" });
    expect(setupStatus(0, 8, false, true).tone).toBe("err");
    expect(setupStatus(3, 8, true, true).tone).toBe("off"); // the last list stays when a later read fails
  });
});

describe("the reads", () => {
  it("fetchSetup gives the list, and fails on an answer with no list", async () => {
    const ok = vi.fn(async () => json(200, HALF));
    expect(await fetchSetup({ fetch: ok as never })).toEqual({ ...HALF, protection: "basic" });
    expect((await fetchSetup({ fetch: (async () => json(200, { ...HALF, protection: "strong" })) as never })).protection).toBe("strong");
    expect((await fetchSetup({ fetch: (async () => json(200, { ...HALF, protection: "STRONG" })) as never })).protection).toBe("basic");
    expect(ok).toHaveBeenCalledWith("/api/setup/steps");
    await expect(fetchSetup({ fetch: (async () => json(403, { error: "pair-required" })) as never })).rejects.toThrow();
    await expect(fetchSetup({ fetch: (async () => json(200, {})) as never })).rejects.toThrow();
    expect((await fetchSetup({ fetch: (async () => json(200, { steps: [] })) as never })).home).toBe(false);
  });

  it("fetchSetupHome: true only when the server says so", async () => {
    const home = (status: number, body: unknown) => fetchSetupHome({ fetch: (async () => json(status, body)) as never });
    expect(await home(200, { home: true })).toBe(true);
    expect(await home(200, { home: false })).toBe(false);
    expect(await home(200, {})).toBe(false);
    expect(await home(404, {})).toBe(false);  // a server from before
    expect(await home(503, {})).toBeNull();   // no answer: keep what was known
    expect(await fetchSetupHome({ fetch: (async () => { throw new Error("down"); }) as never })).toBeNull();
  });

  it("keeps the last answer of home as a hint", () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } };
    expect(readHomeHint(store)).toBe(false);
    writeHomeHint(true, store);
    expect(data.get(SETUP_HOME_KEY)).toBe("1");
    expect(readHomeHint(store)).toBe(true);
    writeHomeHint(false, store);
    expect(readHomeHint(store)).toBe(false);
    expect(readHomeHint(null)).toBe(false);
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(readHomeHint(broken)).toBe(false);
    expect(() => writeHomeHint(true, broken)).not.toThrow();
  });
});

describe("the second sign-in's row", () => {
  it("is on the page only when the answer of the server holds it, as an optional row", () => {
    const without = setupRows(answer([step("install", "done", "Ready")]));
    expect(without.map((r) => r.id)).not.toContain("persistent");
    const withIt = setupRows(answer([step("install", "done", "Ready"), step("persistent", "todo", "The fleet master waits for this sign-in.")]));
    expect(withIt.find((r) => r.id === "persistent")).toMatchObject({ state: "optional", optional: true, text: "The fleet master waits for this sign-in.", title: "Sign in for your assistant" });
    // It never counts in the required steps.
    expect(progress(withIt).total).toBe(progress(without).total);
  });
});

describe("the list of a console with a tour", () => {
  it("draws the tour order only when the answer says tour; the lead is required and has its tour title", () => {
    const steps = TOUR_STEPS.map((s) => step(s.id, "todo", "x"));
    const rows = setupRows({ ...answer(steps), tour: true });
    expect(rows.map((r) => r.id)).toEqual(TOUR_STEPS.map((s) => s.id));
    expect(rows.find((r) => r.id === "lead")).toMatchObject({ title: "Make your lead", optional: false, state: "turn" });
    expect(rows.find((r) => r.id === "agent")).toMatchObject({ title: "Ask your lead for a page" });
    expect(rows.find((r) => r.id === "merge")).toMatchObject({ title: "Pin your first page" });
    expect(progress(rows).total).toBe(9);
    // No tour (every console before it, and an older server): the old list, as it was.
    const old = setupRows(answer(steps));
    expect(old.map((r) => r.id)).toEqual(STEPS.filter((s) => !s.sometimes).map((s) => s.id));
    expect(old.find((r) => r.id === "lead")).toMatchObject({ title: "A lead for your repo", optional: true });
    expect(setupRows({ ...answer(steps), tour: "yes" as never }).map((r) => r.id)).toEqual(old.map((r) => r.id));
  });

  it("the one GitHub row still takes the wait of the repo in the tour list", () => {
    const steps = [step("github", "todo", "GitHub is not connected."), step("repo", "blocked", "First: Connect GitHub."), step("lead", "blocked", "First: Pick a repo.")];
    const rows = setupRows({ ...answer(steps), tour: true, githubApp: true });
    expect(rows.find((r) => r.id === "lead")).toMatchObject({ state: "waits", text: "First: Connect GitHub." });
  });

  it("fetchSetup keeps tour only when it is true", async () => {
    const read = (body: unknown) => fetchSetup({ fetch: (async () => json(200, body)) as never });
    expect((await read({ ...HALF, tour: true })).tour).toBe(true);
    expect(await read({ ...HALF, tour: 1 })).not.toHaveProperty("tour");
    expect(await read(HALF)).not.toHaveProperty("tour");
  });

  it("keeps the next line of the tour; anything that is not an object gives null; no key for an old server", async () => {
    const line = { step: "lead", phase: "make", text: "Make your lead", target: { kind: "stage", step: "lead" }, repo: "shop" };
    const of = async (extra: object) => fetchSetup({ fetch: (async () => json(200, { steps: [], checkedAt: 1, home: true, ...extra })) as never });
    expect((await of({ tour: true, next: line })).next).toEqual(line);
    expect((await of({ tour: true, next: null })).next).toBeNull();
    expect((await of({ tour: true, next: "junk" })).next).toBeNull();
    expect("next" in (await of({}))).toBe(false);
  });

  it("the stage line of a tour row is the count only (its card has the title); the old list keeps the title", () => {
    const tour = TOUR_STEPS.map((s) => step(s.id, ["lead", "agent", "merge", "phone", "telegram"].includes(s.id) ? (s.id === "lead" ? "done" : "todo") : "done", "x"));
    const rows = setupRows({ ...answer(tour), tour: true });
    expect(headline(rows)).toBe("Step 8 of 9");
    expect(headline(setupRows(HALF))).toBe("Step 5 of 8 · Connect GitHub");
  });

  it("the mission goes to the rows agent and merge (the same object), the making state to the row lead; only with a tour", () => {
    const mission = { state: "sent", area: "shop", repo: "shop", ask: "Make a page", tries: 1, ticket: null } as const;
    const making = { busy: true, failed: false };
    const steps = TOUR_STEPS.map((s) => step(s.id, "todo", "x"));
    const rows = setupRows({ ...answer(steps), tour: true, mission, making });
    expect(rows.find((r) => r.id === "agent")?.mission).toBe(mission);
    expect(rows.find((r) => r.id === "merge")?.mission).toBe(mission);
    expect(rows.find((r) => r.id === "lead")?.making).toEqual(making);
    expect(rows.filter((r) => r.mission).map((r) => r.id)).toEqual(["agent", "merge"]);
    expect(rows.filter((r) => r.making).map((r) => r.id)).toEqual(["lead"]);
    const old = setupRows({ ...answer(steps), mission, making });
    expect(old.some((r) => r.mission || r.making)).toBe(false);
  });

  it("fetchSetup keeps a mission with a known state and the making state as two yes/no", async () => {
    const of = async (extra: object) => fetchSetup({ fetch: (async () => json(200, { steps: [], checkedAt: 1, home: true, ...extra })) as never });
    const mission = { state: "helper", area: "shop", repo: "shop", ask: "a", tries: 1, ticket: null };
    expect((await of({ mission })).mission).toEqual(mission);
    expect(await of({ mission: { state: "junk" } })).not.toHaveProperty("mission");
    expect(await of({ mission: "x" })).not.toHaveProperty("mission");
    expect((await of({ making: { busy: true, failed: "yes" } })).making).toEqual({ busy: true, failed: false });
    expect(await of({})).not.toHaveProperty("making");
  });
});

// A local edition: the server's answer has no step "access" and no step "phone"; the page's rows
// have none either, so the list can be complete.
describe("setupRows in a local edition", () => {
  it("has no rows for access and phone, and every required step done is complete", async () => {
    resetEdition();
    await loadEdition({ fetch: (async () => json(200, { edition: "local-mac" })) as never });
    try {
      const done = answer(STEPS.filter((s) => s.id !== "access" && s.id !== "phone").map((s) => step(s.id, "done", "Done")));
      const rows = setupRows(done);
      expect(rows.map((r) => r.id)).not.toContain("access");
      expect(rows.map((r) => r.id)).not.toContain("phone");
      const p = progress(rows);
      expect(p.done).toBe(p.total);
    } finally {
      resetEdition();
    }
  });

  it("the server edition keeps the two rows", () => {
    resetEdition();
    const ids = setupRows(answer([])).map((r) => r.id);
    expect(ids).toContain("access");
    expect(ids).toContain("phone");
  });
});
