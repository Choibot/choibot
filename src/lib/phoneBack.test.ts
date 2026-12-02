// src/lib/phoneBack.test.ts — the mark of the way back from the account page of "Add your phone".
import { afterEach, describe, expect, it } from "vitest";
import { markPhoneBack, phoneBack, setupBackWay } from "./phoneBack";

afterEach(() => markPhoneBack(null));

describe("the mark of the way back", () => {
  it("is not there until the start page sets it, and the card takes it away", () => {
    expect(phoneBack()).toBeNull();
    markPhoneBack("setup");
    expect(phoneBack()).toBe("setup");
    markPhoneBack("settings");
    expect(phoneBack()).toBe("settings");
    markPhoneBack(null);
    expect(phoneBack()).toBeNull();
  });
});

describe("the way back to the set-up step", () => {
  it("waits for the one answer on the set-up home, then goes to the place of the steps", () => {
    expect(setupBackWay({ answered: false, home: false, moved: false })).toBe("wait");
    // The hint of the last load is not the answer.
    expect(setupBackWay({ answered: false, home: true, moved: false })).toBe("wait");
    expect(setupBackWay({ answered: true, home: true, moved: false })).toBe("stage");
    expect(setupBackWay({ answered: true, home: false, moved: false })).toBe("settings");
  });

  it("does not move the view when the person went to another view meanwhile", () => {
    expect(setupBackWay({ answered: false, home: true, moved: true })).toBe("drop");
    expect(setupBackWay({ answered: true, home: true, moved: true })).toBe("drop");
    expect(setupBackWay({ answered: true, home: false, moved: true })).toBe("drop");
  });
});
