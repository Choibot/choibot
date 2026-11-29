// server/chief/queue/docRender.ts — the render check of a doc item's document, at add time. The
// Queue renders the document in the user's browser and the share renders it on the server, both
// with marked; some short inputs make marked take seconds or minutes (a run of its rules that grows
// faster than the text). The check renders both forms once in a worker thread, with a limit of
// DOC_RENDER_MS from the moment the worker is ready: over it, the worker is stopped and the add is
// refused. A worker that fails or does not start refuses the add too (503: try again), never a pass.
// The share (share.ts) runs the same check on the stored text before it renders it.
import { Worker } from "node:worker_threads";

export const DOC_RENDER_MS = 2000;
export const DOC_TOO_SLOW = "too slow to render: make it shorter or simpler";
const NOT_RUN = "the check of the document did not run: try again";
// The start of a worker (it loads the renderers) is not part of the limit, but it has its own.
const START_MS = 30_000;
// At most this many renders at a time; the others wait for a free place, at most
// DOC_RENDER_WAIT_MAX of them: one more gets the 503 (try again) at once.
const MAX_RUNS = 2;
export const DOC_RENDER_WAIT_MAX = 8;
// After a stop, the answer waits for the worker's exit at most this long (a worker in a native call
// does not exit before the call returns): then the answer goes on, with one log line.
export const DOC_RENDER_EXIT_MS = 5000;
const WORKER = new URL("./docRender.worker.mjs", import.meta.url);

export type DocRenderResult = { ok: true } | { ok: false; status: 400 | 503; error: string };
const tooSlow: DocRenderResult = { ok: false, status: 400, error: DOC_TOO_SLOW };
const notRun: DocRenderResult = { ok: false, status: 503, error: NOT_RUN };

let live = 0;
// The workers that run now (a test checks that each one is stopped).
export const docRenderActive = (): number => live;

let used = 0;
const waiting: (() => void)[] = [];
function take(): Promise<void> {
  if (used < MAX_RUNS) { used++; return Promise.resolve(); }
  return new Promise((r) => waiting.push(r));
}
// A free place goes straight to the next one that waits (no new caller can take it between).
function give(): void {
  const next = waiting.shift();
  if (next) next(); else used--;
}

export type DocRenderOpts = { worker?: URL; startMs?: number; exitMs?: number; log?: (s: string) => void };

export async function docRenderCheck(text: string, o: DocRenderOpts = {}): Promise<DocRenderResult> {
  if (used >= MAX_RUNS && waiting.length >= DOC_RENDER_WAIT_MAX) return notRun;
  await take();
  try {
    return await run(text, o.worker ?? WORKER, o.startMs ?? START_MS, o.exitMs ?? DOC_RENDER_EXIT_MS, o.log ?? ((s) => console.warn(s)));
  } finally { give(); }
}

// The answer comes when the worker has exited, or DOC_RENDER_EXIT_MS after its stop.
function run(text: string, file: URL, startMs: number, exitMs: number, log: (s: string) => void): Promise<DocRenderResult> {
  return new Promise((resolve) => {
    let w: Worker;
    try {
      w = new Worker(file, { execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 } });
    } catch {
      resolve(notRun);
      return;
    }
    live++;
    let state: "starting" | "rendering" = "starting";
    let result: DocRenderResult | null = null;
    let backstop: ReturnType<typeof setTimeout> | undefined;
    const finish = (r: DocRenderResult): void => {
      if (result) return;
      result = r;
      clearTimeout(timer);
      void w.terminate();
      backstop = setTimeout(() => {
        log(`[queue] a document check worker did not exit ${exitMs} ms after its stop: the answer goes on without it`);
        resolve(r);
      }, exitMs);
    };
    let timer = setTimeout(() => finish(notRun), startMs);
    w.on("message", (m: unknown) => {
      if (state === "starting" && m === "ready") {
        state = "rendering";
        clearTimeout(timer);
        timer = setTimeout(() => finish(tooSlow), DOC_RENDER_MS);
        w.postMessage(text);
      } else if (state === "rendering" && m === "done") {
        finish({ ok: true });
      } else {
        finish(notRun);
      }
    });
    w.on("error", (e: NodeJS.ErrnoException) => finish(e.code === "ERR_WORKER_OUT_OF_MEMORY" ? tooSlow : notRun));
    w.on("exit", () => {
      live--;
      clearTimeout(timer);
      clearTimeout(backstop);
      resolve(result ?? notRun);
    });
  });
}
