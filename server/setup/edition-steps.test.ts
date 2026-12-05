// server/setup/edition-steps.test.ts — the words of the step list per edition: a local edition
// says "this Mac" (never "your server") and has no step "access" and no step "phone".
import { afterEach, describe, expect, it, vi } from "vitest";
import { PERSISTENT_NOT_READY_TEXTS, STEPS, TOUR_STEPS, noGithub, persistentNotReady, runSteps, stepsFor, type BoxFacts, type Probes } from "./steps.js";

const BOX: BoxFacts = {
  linux: true, node: "22.11.0", userServices: true, missingTools: [], checkout: true, settings: true,
  queue: true, staysOn: true, unknownFailures: 0, service: "running", answers: true,
};

// Probes that fail in the ways that name the machine.
function bad(over: Partial<Probes> = {}): Partial<Probes> {
  return {
    box: async () => ({ ...BOX, userServices: false }),
    claude: async () => ({ installed: false, loggedIn: false }),
    access: async () => ({ state: "none" }),
    github: async () => ({ installed: false, login: null, commitName: false }),
    repos: async () => ({ onBox: 0, canPush: null, local: 0, firstLocal: null }),
    persistentLogin: async () => ({ wanted: true, ready: false, loggedIn: false, waits: [] }),
    ...over,
  } as Partial<Probes>;
}
const texts = (steps: { why: string; text: string; error?: string }[]): string => steps.map((s) => `${s.why} ${s.text} ${s.error ?? ""}`).join("\n");

afterEach(() => vi.unstubAllEnvs());

describe("the step list in a local edition", () => {
  it("leaves out the steps access and phone, in the list and in the tour list", () => {
    vi.stubEnv("CHOIBOT_EDITION", "local-mac");
    for (const tour of [false, true]) {
      const ids = stepsFor(tour).map((s) => s.id);
      expect(ids).not.toContain("access");
      expect(ids).not.toContain("phone");
      expect(ids).toContain("pair");
      expect(ids).toContain("telegram");
    }
  });

  it("keeps the tour order for the filtered tour list", async () => {
    vi.stubEnv("CHOIBOT_EDITION", "local-mac");
    const steps = await runSteps(bad({ claude: async () => ({ installed: true, loggedIn: true }) }), { steps: stepsFor(true) });
    expect(steps.map((s) => s.id)).not.toContain("access");
    // In the tour order a step with an open need is blocked, whatever its own check says.
    expect(steps.find((s) => s.id === "repo")?.state).toBe("blocked");
  });

  it("says this Mac, never your server", async () => {
    vi.stubEnv("CHOIBOT_EDITION", "local-mac");
    const steps = await runSteps(bad(), { steps: stepsFor(false) });
    const all = texts(steps) + "\n" + noGithub() + "\n" + persistentNotReady();
    expect(all).not.toMatch(/your server/i);
    expect(all).toContain("This Mac needs Node");
    expect(all).toContain("The Claude program is not on this Mac.");
    expect(noGithub()).toBe("No GitHub: your code stays on this Mac. You can connect GitHub later in Settings.");
  });

  it("names this Mac where the check said this server, with no SSH step", async () => {
    vi.stubEnv("CHOIBOT_EDITION", "local-mac");
    const run = async (box: Partial<BoxFacts>) =>
      (await runSteps(bad({ box: async () => ({ ...BOX, ...box }) }), { steps: stepsFor(false) })).find((s) => s.id === "install")?.text;
    expect(await run({ linux: false })).toBe("This Mac does not run Linux. ChoiBot needs Linux.");
    expect(await run({ node: "18.0.0" })).toMatch(/^This Mac has Node 18\./);
    expect(await run({ userServices: false })).toBe("This user cannot run services on this Mac.");
    expect(await run({ answers: false })).toBe("ChoiBot does not answer on this Mac.");
  });

  it("a stepsFor with the edition given: the page's own list", () => {
    expect(stepsFor(false, true).map((s) => s.id)).not.toContain("access");
    expect(stepsFor(true, false)).toBe(TOUR_STEPS);
  });

  it("says this PC in a Windows edition", () => {
    vi.stubEnv("CHOIBOT_EDITION", "local-windows");
    expect(persistentNotReady()).toMatch(/^This PC is not ready/);
  });
});

describe("the step list with no edition", () => {
  it("is the list and the words of today", async () => {
    expect(stepsFor(false)).toBe(STEPS);
    expect(stepsFor(true)).toBe(TOUR_STEPS);
    expect(STEPS.map((s) => s.id)).toContain("access");
    expect(STEPS.map((s) => s.id)).toContain("phone");
    expect(noGithub()).toBe("No GitHub: your code stays on your server. You can connect GitHub later in Settings.");
    expect(persistentNotReady()).toBe("Your server is not ready for this sign-in yet. Run strong-setup again on your server, as root, then press Check again.");
    const steps = await runSteps(bad(), { steps: STEPS });
    expect(texts(steps)).toContain("Your server needs Node, some tools and the console service.");
    expect(texts(steps)).toContain("The Claude program is not on your server.");
    const run = async (box: Partial<BoxFacts>) =>
      (await runSteps(bad({ box: async () => ({ ...BOX, ...box }) }), { steps: STEPS })).find((s) => s.id === "install")?.text;
    expect(await run({ linux: false })).toBe("This server does not run Linux. ChoiBot needs Linux.");
    expect(await run({ userServices: false })).toBe("This user cannot run services on your server. Log in to your server as this user with SSH, not with su.");
    expect(await run({ answers: false })).toBe("ChoiBot does not answer on this server.");
  });

  it("the page knows the text of each edition", () => {
    expect(PERSISTENT_NOT_READY_TEXTS).toEqual([
      persistentNotReady(),
      "This Mac is not ready for this sign-in yet. Run strong-setup again on this Mac, as root, then press Check again.",
      "This PC is not ready for this sign-in yet. Run strong-setup again on this PC, as root, then press Check again.",
    ]);
  });
});
