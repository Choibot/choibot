import { describe, expect, it } from "vitest";
import { afterRemoveFailed, confirmLines, DELETE_FAILED_LINE, FOLDER_LEFT_LINE, removedLine, removedRowLines, workersLeftLine } from "./leadRemoval";

const DAY = 24 * 60 * 60 * 1000;

describe("confirmLines", () => {
  it("has the three lines for a lead with no idle worker", () => {
    expect(confirmLines(0, false)).toEqual([
      "The lead stops.",
      "You can bring it back for 7 days. After that the console deletes it.",
      "Its repos, branches and pull requests stay. Another lead can take the repos.",
    ]);
  });
  it("names the idle workers", () => {
    expect(confirmLines(1, false)[0]).toBe("The lead stops. Its 1 idle worker closes with it.");
    expect(confirmLines(3, false)[0]).toBe("The lead stops. Its 3 idle workers close with it.");
  });
  it("ends with the work folder line for a job lead", () => {
    const l = confirmLines(0, true);
    expect(l).toHaveLength(3);
    expect(l[2]).toBe("Its work folder stays.");
    expect(l[1]).toBe("You can bring it back for 7 days. After that the console deletes it.");
  });
});

describe("removedLine", () => {
  const at = 1_000_000_000_000;
  it("counts whole days of 24 h", () => {
    expect(removedLine(at, at + 5)).toBe("Removed today · deleted in 7 days");
    expect(removedLine(at, at + DAY - 1)).toBe("Removed today · deleted in 7 days");
    expect(removedLine(at, at + DAY)).toBe("Removed 1 day ago · deleted in 6 days");
    expect(removedLine(at, at + 3 * DAY + 1000)).toBe("Removed 3 days ago · deleted in 4 days");
    expect(removedLine(at, at + 6 * DAY)).toBe("Removed 6 days ago · deleted in 1 day");
    expect(removedLine(at, at + 7 * DAY)).toBe("Removed 7 days ago · deleted today");
    expect(removedLine(at, at + 9 * DAY)).toBe("Removed 9 days ago · deleted today");
  });
  it("treats a clock before the removal as today", () => {
    expect(removedLine(at, at - 5000)).toBe("Removed today · deleted in 7 days");
  });
});

describe("removedRowLines", () => {
  const at = 1_000_000_000_000;
  it("shows the age line and Bring back", () => {
    expect(removedRowLines({ removedAt: at, deleteFailed: false, folderLeft: false }, at)).toEqual({
      lines: ["Removed today · deleted in 7 days"], canBringBack: true,
    });
  });
  it("adds the failed-delete line", () => {
    expect(removedRowLines({ removedAt: at, deleteFailed: true, folderLeft: false }, at)).toEqual({
      lines: ["Removed today · deleted in 7 days", DELETE_FAILED_LINE], canBringBack: true,
    });
  });
  it("shows the folder line and no Bring back when the folder is left", () => {
    expect(removedRowLines({ removedAt: at, deleteFailed: false, folderLeft: true }, at)).toEqual({
      lines: [FOLDER_LEFT_LINE], canBringBack: false,
    });
  });
  it("shows the failed-delete line only when both are set", () => {
    expect(removedRowLines({ removedAt: at, deleteFailed: true, folderLeft: true }, at)).toEqual({
      lines: [DELETE_FAILED_LINE], canBringBack: false,
    });
  });
  it("keeps the exact texts", () => {
    expect(DELETE_FAILED_LINE).toBe("The delete did not finish. The console tries again each hour.");
    expect(FOLDER_LEFT_LINE).toBe("The folder of this lead stays on the server until the next server image.");
  });
});

describe("workersLeftLine", () => {
  it("names the workers that did not close; none gives no line", () => {
    expect(workersLeftLine(["w9"])).toBe("The lead is removed. The worker w9 did not close. Close it in the agent list.");
    expect(workersLeftLine(["w9", "w10"])).toBe("The lead is removed. The workers w9, w10 did not close. Close them in the agent list.");
    expect(workersLeftLine([])).toBeNull();
    expect(workersLeftLine(undefined)).toBeNull();
  });
});

describe("afterRemoveFailed", () => {
  const panel = { area: "app", job: false, info: { idle: 2, running: 0, openItems: 1, refusal: null }, error: "", busy: true };
  it("a 409 turns the confirm into the refusal: its line, no error line", () => {
    const line = "Not now. 1 worker runs. Stop the worker first.";
    expect(afterRemoveFailed(panel, { ok: false, error: line, refused: true }))
      .toEqual({ ...panel, busy: false, error: "", info: { idle: 2, running: 0, openItems: 1, refusal: line } });
    expect(afterRemoveFailed({ ...panel, info: null }, { ok: false, error: line, refused: true }).info)
      .toEqual({ idle: 0, running: 0, openItems: 0, refusal: line });
  });
  it("another failure keeps the confirm, with the error line", () => {
    expect(afterRemoveFailed(panel, { ok: false, error: "The console did not answer" }))
      .toEqual({ ...panel, busy: false, error: "The console did not answer" });
  });
});
