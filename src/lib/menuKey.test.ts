import { describe, expect, it } from "vitest";
import { menuKey } from "./menuKey";

describe("menuKey", () => {
  it("wraps down from the last row to the first", () => expect(menuKey("ArrowDown", 1, 2)).toBe(0));
  it("moves down one row", () => expect(menuKey("ArrowDown", 0, 3)).toBe(1));
  it("wraps up from the first row to the last", () => expect(menuKey("ArrowUp", 0, 2)).toBe(1));
  it("moves up one row", () => expect(menuKey("ArrowUp", 2, 3)).toBe(1));
  it("goes to the first row on Home", () => expect(menuKey("Home", 2, 3)).toBe(0));
  it("goes to the last row on End", () => expect(menuKey("End", 0, 3)).toBe(2));
  it("activates on Enter and Space", () => {
    expect(menuKey("Enter", 0, 2)).toBe("activate");
    expect(menuKey(" ", 0, 2)).toBe("activate");
  });
  it("closes on Escape; Tab leaves the menu (its default is kept, so the focus moves on)", () => {
    expect(menuKey("Escape", 0, 2)).toBe("close");
    expect(menuKey("Tab", 0, 2)).toBe("leave");
  });
  it("ignores other keys", () => expect(menuKey("a", 0, 2)).toBeNull());
  it("ignores every key for an empty menu", () => {
    expect(menuKey("ArrowDown", 0, 0)).toBeNull();
    expect(menuKey("Enter", 0, 0)).toBeNull();
  });
});
