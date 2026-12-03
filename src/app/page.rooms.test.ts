// src/app/page.rooms.test.ts — the page's ways into a room while the tour keeps it closed (lead
// review of #186). The page has no render test: these read its source, as server/setup/tour.test.ts
// reads server/index.ts.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const page = readFileSync(fileURLToPath(new URL("./page.tsx", import.meta.url)), "utf8");
const layout = readFileSync(fileURLToPath(new URL("./layout.tsx", import.meta.url)), "utf8");
const css = readFileSync(fileURLToPath(new URL("./globals.css", import.meta.url)), "utf8");
const count = (re: RegExp) => (page.match(re) ?? []).length;

describe("the page and the closed rooms of the tour", () => {
  it("F2: the \"+\" of a new agent shows only once the Agents room is open (a console with no tour: open from the first frame)", () => {
    expect(page).toContain(`const newAgentShown = rooms.ready && rooms.open("agents");`);
    expect(count(/\{newAgentShown && \(\s*<MenuButton className=\{s\.(newBtn|round)\}/g)).toBe(2);
  });

  it("F2: the keys of the Queue (\"g q\") work only while its room is open", () => {
    expect(page).toMatch(/useQueueKeys\(\{\s*active: queueShown && rooms\.open\("queue"\),/);
  });

  it("F5: one \"Open all rooms\" per screen: the desktop's Set-up page has none (the list foot has it), only the tour's Skip; the phone's Set-up screen has it", () => {
    expect(page).not.toMatch(/const setupNav: SetupNav = \{[^}]*onOpenAll/);
    expect(page).toContain(`const sideNav: SetupNav = openAll ? { ...setupNav, onOpenAll: openAll, skipOnly: true } : setupNav;`);
    expect(page).toContain(`<SetupPage setup={setup} nav={sideNav} />`);
    expect(page).toContain(`<SetupPage setup={setup} nav={soloNav} onBack=`);
    // The desktop's whole-page stage (T4) has no list: its stage line has it.
    expect(page).toMatch(/<SetupPage setup=\{setup\} nav=\{soloNav\} brand=/);
  });

  it("F4: the \"tour\" event reads the rooms and the set-up cards; the phone's Set-up screen and the desktop's whole-page stage (no list, no stream) hear it themselves", () => {
    expect(page).toContain(`const roomsProp = { view: rooms.view, fresh: rooms.fresh, changed: tourChanged };`);
    expect(page).toMatch(/const tourChanged = useCallback\(\(\) => \{ roomsRefresh\(\); if \(setupHome\) void setupRefresh\(\); \}/);
    expect(page).toContain(`useEvents((e) => { if (e.type === "tour") tourChanged(); }, (phoneSetupShown || full) && tourClosed);`);
  });
});

describe("T4: the whole-page stage on a desktop (design C7)", () => {
  // The desktop branch: from "if (!isMobile) {" to the phone's part.
  const desktop = page.slice(page.indexOf("if (!isMobile) {"), page.indexOf("// Phone (A · Inset)"));
  const solo = desktop.slice(desktop.indexOf("if (full) {"), desktop.indexOf("const side = sideRow(tab, center);"));

  it("the rule: a desktop, the Set-up screen of a tour, while the Leads room is closed (lib/stageMove stageFull)", () => {
    expect(page).toContain(`const onSetupScreen = tab === "agents" && center === "empty";`);
    expect(page).toContain(`const fullWanted = stageFull({ desktop: !isMobile, setupHome, tourClosed, leadsOpen: rooms.open("leads"), onSetup: onSetupScreen });`);
  });

  it("the whole page: the stage alone, with no sidebar, no list, no \"+\"; the gear, the theme and the account stay", () => {
    expect(solo.length).toBeGreaterThan(0);
    expect(solo).toContain(`data-stage-full=""`);
    expect(solo).not.toMatch(/<aside|<AgentList|New agent|newBtn|openAllBtn/);
    expect(solo).toMatch(/<AccountLine onSignIn=\{onSignIn\} \/>/);
    expect(solo).toMatch(/<SettingsGear /);
    expect(solo).toMatch(/<ThemeToggle \/>/);
  });

  it("the move: only when the rooms open on the Set-up screen; one change inside the view transition; the lead's thread after it", () => {
    expect(page).toMatch(/const change = stageChange\(full, fullWanted, onSetupScreen\);/);
    expect(page).toMatch(/if \(change === "now"\) \{ setFull\(fullWanted\); return; \}/);
    expect(page).toMatch(/runMove\(\(\) => flushSync\(\(\) => \{ setFull\(false\); if \(lead && onSetupNow\.current\) openLead\(lead\); \}\)\)/);
  });

  it("G1: the first paint: the boot mark hides the shell until it stays; the stage is never marked (lead review of #188)", () => {
    expect(layout).toContain(`<script dangerouslySetInnerHTML={{ __html: SHELL_BOOT }} />`);
    expect(css).toMatch(/html\[data-shell-wait\] \[data-shell\] \{ visibility: hidden;/);
    // The desktop shell has the mark; the whole-page stage has not (it shows only once it is known).
    expect(desktop).toContain(`<div className={\`\${s.app} \${s.shell}\`} data-shell="">`);
    expect(solo).not.toContain("data-shell");
    expect(page).toMatch(/const shellShown = shellHold \|\| stageKnown\(\{/);
    expect(page).toContain(`useLayoutEffect(() => { if (shellShown) document.documentElement.removeAttribute(SHELL_WAIT_ATTR); }, [shellShown]);`);
    // Its own hold (G1b): a slow tunnel answers after the rooms' hold; a console with no tour ends the wait with its rooms' answer.
    expect(page).toMatch(/setTimeout\(\(\) => setShellHold\(true\), SHELL_HOLD_MS\)/);
    expect(page).not.toMatch(/setShellHold\(true\), ROOMS_HOLD_MS/);
    expect(css).toMatch(/html\[data-shell-wait\] \[data-shell\] \{[^}]*animation: shell-late 0s linear 3s forwards;/);
  });

  it("G2: the lead's message box says the next act while the tour's helper step is open (not the Coordinator's)", () => {
    const coord = page.slice(page.indexOf("leadSel.id === COORDINATOR_ID"), page.indexOf(": leadSel.waits"));
    expect(coord).not.toContain("composerHint");
    expect(page).toContain(`composerHint={leadComposerHint(setupRows(setup.answer), leadSel.id)}`);
  });

  it("wave 2: the whole-page stage has the next-step context (the lead card reads the repo, the example task shows) and no second line", () => {
    const full = page.slice(page.indexOf("if (full) {"), page.indexOf("const side = sideRow"));
    expect(full).toContain("<NextStepContext.Provider value={nextValue}>");
    expect(full).not.toContain("<NextStepLine");
  });
  it("wave 2: the lead wait card gets the back press of the lead pane", () => {
    expect(page).toContain('<WaitsForSignIn who="Your lead" login={leadSel.waitsLogin === true} onBack={onBack} />');
  });
});
