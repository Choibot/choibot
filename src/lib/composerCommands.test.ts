import { describe, expect, it } from "vitest";
import { boxKey, commandKey, commandMatches, COMPOSER_COMMANDS } from "./composerCommands";

const names = (text: string) => commandMatches(text).map((c) => c.name);

describe("the commands of the message box", () => {
  it("one list: two commands, each with its words; the model has its own button", () => {
    expect(COMPOSER_COMMANDS).toEqual([
      { name: "/compact", what: "Make the chat shorter" },
      { name: "/clear", what: "Start an empty chat" },
    ]);
  });
  it("'/' shows both, more letters show the ones that start with them; a capital of a phone's keyboard counts too", () => {
    expect(names("/")).toEqual(["/compact", "/clear"]);
    expect(names("/c")).toEqual(["/compact", "/clear"]);
    expect(names("/co")).toEqual(["/compact"]);
    expect(names("/cl")).toEqual(["/clear"]);
    expect(names("/CL")).toEqual(["/clear"]);
  });
  it("nothing for a complete command, a space, a new line, an unknown command and a text that does not start with '/'", () => {
    for (const t of ["", "/clear", "/compact", "/ ", "/co ", "/\n", "/co\nmore", "/model", "/compactx", "a /co", " /co", "co"]) expect(names(t), JSON.stringify(t)).toEqual([]);
  });
});

describe("the keys of the open list (commandKey)", () => {
  it("up and down go round, Enter and Tab pick, Esc closes; each other key is for the text", () => {
    expect(commandKey("ArrowDown", 0, 2)).toBe(1);
    expect(commandKey("ArrowDown", 1, 2)).toBe(0);
    expect(commandKey("ArrowUp", 0, 2)).toBe(1);
    expect(commandKey("Enter", 0, 2)).toBe("pick");
    expect(commandKey("Tab", 1, 2)).toBe("pick");
    expect(commandKey("Escape", 0, 2)).toBe("close");
    for (const k of ["a", " ", "Home", "End", "Backspace", "ArrowLeft"]) expect(commandKey(k, 0, 2)).toBeNull();
    expect(commandKey("Enter", 0, 0)).toBeNull();
  });
});

describe("a key in the message box (boxKey)", () => {
  const key = (k: string, over: Partial<Parameters<typeof boxKey>[0]> = {}, index = 0, count = 0) =>
    boxKey({ key: k, shift: false, mod: false, composing: false, coarse: false, ...over }, index, count);
  it("no list: Enter sends; Shift+Enter and a phone's Enter are a new line; Tab, Esc and the arrows are the browser's", () => {
    expect(key("Enter")).toBe("send");
    expect(key("Enter", { mod: true })).toBe("send");
    expect(key("Enter", { shift: true })).toBeNull();
    expect(key("Enter", { coarse: true })).toBeNull();
    for (const k of ["Tab", "Escape", "ArrowUp", "ArrowDown"]) expect(key(k)).toBeNull();
  });
  it("an open list gets its keys first; Enter and Tab pick on a phone too", () => {
    expect(key("ArrowDown", {}, 0, 2)).toBe(1);
    expect(key("Escape", {}, 0, 2)).toBe("close");
    for (const coarse of [false, true]) for (const k of ["Enter", "Tab"]) expect(key(k, { coarse }, 1, 2)).toBe("pick");
  });
  it("Shift+Enter and Shift+Tab do not pick", () => {
    expect(key("Enter", { shift: true }, 0, 2)).toBeNull();
    expect(key("Tab", { shift: true }, 0, 2)).toBeNull();
  });
  it("an input method that composes keeps each key", () => {
    for (const k of ["Enter", "Tab", "Escape", "ArrowDown"]) {
      expect(key(k, { composing: true }, 0, 2)).toBeNull();
      expect(key(k, { composing: true })).toBeNull();
    }
  });
});
