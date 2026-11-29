// server/chief/queue/docRender.worker.mjs — the worker of docRender.ts: it loads the two renderers
// of a document (the Queue's form and the share's form), says "ready", renders the one text it gets
// in both forms and says "done". docRender.ts stops it at the limit.
import { parentPort } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

const { renderDocMarkdown } = await tsImport("../../../src/lib/markdown.ts", import.meta.url);
const { docHtml } = await tsImport("./shareDoc.ts", import.meta.url);
parentPort.once("message", (text) => {
  renderDocMarkdown(text);
  docHtml(text);
  parentPort.postMessage("done");
});
parentPort.postMessage("ready");
