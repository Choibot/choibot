// src/lib/widgetFaults.ts — a page with the kit looks at itself after each drawing and tells the console
// what is wrong: a text that is cut, a part with no values, a page that is too wide, an error of its
// script. The console keeps the last report in the widget's folder (server/widgets/faults.ts), so the
// agent that made the page can read it on a server with no browser.
import { cleanFaults, FAULT_GAP_MS, type FaultReport } from "../../server/widgets/faults";

export type FaultsSeen = Omit<FaultReport, "at">;

// A message of the frame as a report, or null. Only known kinds, part names and numbers stay.
export function faultsSeen(message: unknown): FaultsSeen | null {
  const r = cleanFaults(message, 0);
  return r && { size: r.size, width: r.width, height: r.height, theme: r.theme, faults: r.faults };
}

// The script that looks, inside the frame, next to the bootstrap. It reads the kit's own parts by their
// class names and changes nothing. It waits until the motion of the kit is over.
export const FAULT_WAIT_MS = 1200;
export function faultScript(nonce: string): string {
  return `(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var choibot = window.choibot, parentWin = window.parent, timer = 0, errors = [];
  function q(name, root) { return Array.prototype.slice.call((root || document).querySelectorAll(name)); }
  function add(text, to) {
    text = String(text);
    if (to.indexOf(text) < 0 && to.length < 2) to.push(text);
  }
  function measure() {
    var W = window.innerWidth, H = window.innerHeight, top = document.documentElement, main = q(".k-page")[0];
    if (!W || !H || document.hidden) return;
    // The line of an error that the kit shows goes with the next good drawing, so it is read each time.
    var said = errors.slice();
    q(".k-error").forEach(function (n) { add(n.textContent.replace(/^This page has an error: /, ""), said); });
    var faults = said.map(function (text) { return { kind: "script", pageText: text.slice(0, 200) }; });
    var waits = choibot.data === null || choibot.data === undefined || q(".k-say").length > 0;
    function part(name, texts, isEmpty) {
      q(".k-" + name).forEach(function (node, i) {
        var over = 0;
        texts(node).forEach(function (n) { over = Math.max(over, n.scrollWidth - n.clientWidth, n.offsetWidth - n.parentNode.clientWidth); });
        if (over > 1) faults.push({ kind: "cut", part: name, n: i + 1, over: over });
        if (!waits && isEmpty(node)) faults.push({ kind: "empty", part: name, n: i + 1 });
      });
    }
    function dash(name) { return function (node) { return q(name, node).some(function (n) { return n.textContent === "\\u2013"; }); }; }
    function chart(node) { return /: no data yet\\.$/.test(node.getAttribute("aria-label") || ""); }
    function none() { return []; }
    part("hero", function (n) { return q(".k-label", n).concat(q(".k-number", n)); }, dash(".k-number"));
    part("stats", function (n) { return q(".k-label", n).concat(q("strong", n)); }, dash("strong"));
    part("area", none, chart);
    part("bars", none, chart);
    part("river", function (n) { return q("p", n).concat(q("strong", n)); }, function (n) { return !q(".k-step", n).length; });
    part("list", function (n) { return q(".k-row", n).map(function (row) { return row.children[0]; }); }, function (n) { return !q(".k-row", n).length; });
    if (top.scrollWidth - top.clientWidth > 1) faults.push({ kind: "wide", over: top.scrollWidth - top.clientWidth });
    // The robot stands 4 px under the edge of the box: that is no fault.
    if (choibot.size === "box" && main && main.scrollHeight - main.clientHeight > 4) faults.push({ kind: "tall", over: main.scrollHeight - main.clientHeight });
    parentWin.postMessage({ choibot: 1, nonce: NONCE, type: "faults", size: choibot.size, theme: choibot.theme, width: W, height: H, faults: faults }, "*");
  }
  function soon() { clearTimeout(timer); timer = setTimeout(measure, ${FAULT_WAIT_MS}); }
  ["choibot:data", "choibot:theme", "resize", "click"].forEach(function (name) { window.addEventListener(name, soon); });
  document.addEventListener("visibilitychange", soon);
  window.addEventListener("error", function (e) { if (e.error || e.message) add((e.error && e.error.message) || e.message, errors); soon(); });
  window.addEventListener("unhandledrejection", function (e) { add((e.reason && e.reason.message) || e.reason, errors); soon(); });
})();`;
}

// Sends the reports of one widget's frame. The agent and the widget are the ones of the component that
// draws the frame; a report has no place for an id. A report goes when it is not the one sent last for
// this mount of the frame, and one in FAULT_GAP_MS (the server takes no more). A failure is quiet: the
// next report tries again.
export function faultSender(o: { agentId: string; widgetId: string; put: (agentId: string, wid: string, report: FaultsSeen) => Promise<void> }) {
  let sent = "", next: { text: string; report: FaultsSeen } | null = null, last = -FAULT_GAP_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const go = () => {
    timer = null;
    if (!next || next.text === sent) return;
    const { text, report } = next;
    sent = text;
    last = Date.now();
    o.put(o.agentId, o.widgetId, report).catch(() => { if (sent === text) sent = ""; });
  };
  return {
    push(mount: string, report: FaultsSeen) {
      next = { text: mount + JSON.stringify(report), report };
      timer ??= setTimeout(go, Math.max(0, last + FAULT_GAP_MS - Date.now()));
    },
    stop() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
