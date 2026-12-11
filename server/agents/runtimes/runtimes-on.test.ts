// server/agents/runtimes/runtimes-on.test.ts — the switch AGENT_RUNTIMES: switches.mjs runtimeList
// (the words of the switch) and index.ts runtimesOn (the runtimes that a new agent can run on).
import { describe, it, expect } from "vitest";
import { RUNTIMES_KEY, runtimeList } from "../switches.mjs";
import { isRuntimeId, runtimesOn } from "./index.js";
import { DEFAULT_RUNTIMES, RUNTIMES } from "../../../src/lib/runtimes.js";

const on = (v: string | undefined) => runtimesOn({ AGENT_RUNTIMES: v });

describe("runtimeList", () => {
  it("the words of AGENT_RUNTIMES: split at commas, trimmed, lower case, each once; null with no word", () => {
    expect(RUNTIMES_KEY).toBe("AGENT_RUNTIMES");
    expect(runtimeList({ AGENT_RUNTIMES: "claude,codex" })).toEqual(["claude", "codex"]);
    expect(runtimeList({ AGENT_RUNTIMES: "  Codex , CLAUDE ,codex,, " })).toEqual(["codex", "claude"]);
    expect(runtimeList({ AGENT_RUNTIMES: "codex,other-tool,x9" })).toEqual(["codex", "other-tool", "x9"]);
    // A word of another form is dropped.
    expect(runtimeList({ AGENT_RUNTIMES: "codex,9x,-a,a b,toolong" + "x".repeat(40) + ",c_d,é" })).toEqual(["codex"]);
    for (const v of [undefined, "", " ", ",,", "9x,-a"]) expect(runtimeList({ AGENT_RUNTIMES: v })).toBeNull();
    expect(runtimeList({})).toBeNull();
  });
});

describe("runtimesOn", () => {
  it("no value (or no word) gives the catalog's default: Claude and Codex", () => {
    expect([...DEFAULT_RUNTIMES]).toEqual(RUNTIMES.filter((r) => r.on).map((r) => r.id));
    for (const v of [undefined, "", "  ", ",", "9x"]) expect(on(v)).toEqual([...DEFAULT_RUNTIMES]);
    expect(on(undefined)).toEqual(["claude", "codex"]);
    expect(runtimesOn({})).toEqual(["claude", "codex"]);
  });

  it("Claude is always on: put first when the switch does not name it", () => {
    expect(on("codex")).toEqual(["claude", "codex"]);
    expect(on("claude")).toEqual(["claude"]);
    expect(on("codex,claude")).toEqual(["codex", "claude"]);
  });

  it("an id that is not in the catalog is dropped (also a word of the prototype)", () => {
    expect(on("other")).toEqual(["claude"]);
    expect(on("codex,other,gemini")).toEqual(["claude", "codex"]);
    expect(on("constructor,tostring")).toEqual(["claude"]);
    expect(isRuntimeId("constructor")).toBe(false);
    expect(isRuntimeId("toString")).toBe(false);
    expect(isRuntimeId("codex")).toBe(true);
  });
});
