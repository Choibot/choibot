// server/chief/queue/docRender.test.ts — the render check of a doc item's document: both forms
// (the Queue's and the share's) in a worker thread, with a limit of 2 s. Each slow input below takes
// many seconds on the main thread (measured on the review); the check stops it at the limit.
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DOC_RENDER_MS, DOC_RENDER_WAIT_MAX, DOC_TOO_SLOW, docRenderActive, docRenderCheck } from "./docRender.js";

const SLOW: [string, string][] = [
  ["40 KB of \"**a \"", "**a ".repeat(10_000)],
  ["40 KB of \"__a \"", "__a ".repeat(10_000)],
  ["40 KB of \"~a \"", "~a ".repeat(13_334)],
  ["200 KB of backslashes", "\\".repeat(200_000)],
  ["a rust block of 150 KB of r#\"", "```rust\n" + "r#\"".repeat(50_000) + "\n```\n"],
  ["100 KB of \"!\"", "!".repeat(100_000)],
];

const GOOD = [
  "# Plan\n\nSome **bold** text, a [link](https://example.com/a) and `code`.\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n",
  "```ts\nconst x: number = 1;\n```\n",
  "- one\n- two\n  - three\n\n> a quote\n",
].join("\n");

const dir = mkdtempSync(join(tmpdir(), "chief-doc-render-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
const workerFile = (name: string, src: string): URL => {
  const p = join(dir, name);
  writeFileSync(p, src);
  return pathToFileURL(p);
};

describe("docRenderCheck", () => {
  it("a document that renders in time passes, and its worker ends", async () => {
    expect(await docRenderCheck(GOOD)).toEqual({ ok: true });
    expect(await docRenderCheck("a".repeat(300 * 1024))).toEqual({ ok: true });
    expect(docRenderActive()).toBe(0);
  }, 30_000);

  for (const [what, text] of SLOW) {
    it(`${what}: refused at the limit, and its worker is stopped`, async () => {
      const t0 = Date.now();
      expect(await docRenderCheck(text)).toEqual({ ok: false, status: 400, error: DOC_TOO_SLOW });
      expect(Date.now() - t0).toBeGreaterThanOrEqual(DOC_RENDER_MS);
      expect(docRenderActive()).toBe(0);
    }, 30_000);
  }

  it("the words and the limit", () => {
    expect(DOC_RENDER_MS).toBe(2000);
    expect(DOC_TOO_SLOW).toBe("too slow to render: make it shorter or simpler");
  });

  it("at most 2 renders at a time; the others wait, and each gets its own answer", async () => {
    const runs = [docRenderCheck(SLOW[0][1]), docRenderCheck(SLOW[1][1]), docRenderCheck(GOOD)];
    await new Promise((r) => setTimeout(r, 50));
    expect(docRenderActive()).toBeLessThanOrEqual(2);
    expect(await Promise.all(runs)).toEqual([
      { ok: false, status: 400, error: DOC_TOO_SLOW }, { ok: false, status: 400, error: DOC_TOO_SLOW }, { ok: true },
    ]);
    expect(docRenderActive()).toBe(0);
  }, 30_000);

  it("a worker that fails, or does not start in time: 503, the add can be tried again (never a pass)", async () => {
    const broken = workerFile("broken.mjs", "throw new Error('broken');\n");
    expect(await docRenderCheck(GOOD, { worker: broken })).toEqual({ ok: false, status: 503, error: expect.stringMatching(/try again/) });
    const mute = workerFile("mute.mjs", "setInterval(() => {}, 1000);\n");
    const t0 = Date.now();
    expect(await docRenderCheck(GOOD, { worker: mute, startMs: 300 })).toEqual({ ok: false, status: 503, error: expect.stringMatching(/try again/) });
    expect(Date.now() - t0).toBeLessThan(5000);
    const wrong = workerFile("wrong.mjs", "import { parentPort } from 'node:worker_threads';\nparentPort.postMessage('ready');\nparentPort.once('message', () => parentPort.postMessage('what'));\n");
    expect(await docRenderCheck(GOOD, { worker: wrong })).toEqual({ ok: false, status: 503, error: expect.stringMatching(/try again/) });
    expect(docRenderActive()).toBe(0);
  }, 30_000);

  it("at most 8 wait: with 2 renders and 8 waiting, the next check is a 503 at once (try again)", async () => {
    expect(DOC_RENDER_WAIT_MAX).toBe(8);
    const mute = workerFile("mute-cap.mjs", "setInterval(() => {}, 1000);\n");
    const runs = Array.from({ length: 2 + DOC_RENDER_WAIT_MAX }, () => docRenderCheck(GOOD, { worker: mute, startMs: 300 }));
    const t0 = Date.now();
    expect(await docRenderCheck(GOOD)).toEqual({ ok: false, status: 503, error: "the check of the document did not run: try again" });
    expect(Date.now() - t0).toBeLessThan(250);
    for (const r of await Promise.all(runs)) expect(r).toMatchObject({ ok: false, status: 503 });
    // The list is free again: a check runs.
    expect(await docRenderCheck(GOOD)).toEqual({ ok: true });
    expect(docRenderActive()).toBe(0);
  }, 30_000);

  it("a worker that does not exit after its stop: the answer comes after the second limit, with one log line", async () => {
    // The worker waits in a native call (the open of a FIFO with no writer): a stop cannot end it
    // until the call returns.
    const fifo = join(dir, "hold.fifo");
    execFileSync("mkfifo", [fifo]);
    const stuck = workerFile("stuck.mjs", `import { readFileSync } from "node:fs";\nreadFileSync(${JSON.stringify(fifo)});\n`);
    const logs: string[] = [];
    const t0 = Date.now();
    const r = await docRenderCheck(GOOD, { worker: stuck, startMs: 300, exitMs: 400, log: (s) => logs.push(s) });
    expect(r).toEqual({ ok: false, status: 503, error: "the check of the document did not run: try again" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(700);
    expect(logs).toEqual(["[queue] a document check worker did not exit 400 ms after its stop: the answer goes on without it"]);
    expect(docRenderActive()).toBe(1);
    // Let the native call return: the stop then ends the worker.
    closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
    for (let i = 0; i < 100 && docRenderActive() > 0; i++) await new Promise((x) => setTimeout(x, 50));
    expect(docRenderActive()).toBe(0);
    expect(logs).toHaveLength(1);
  }, 30_000);

  it("the second limit is 5 s by default", async () => {
    const { DOC_RENDER_EXIT_MS } = await import("./docRender.js");
    expect(DOC_RENDER_EXIT_MS).toBe(5000);
  });
});
