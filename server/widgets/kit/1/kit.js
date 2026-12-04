"use strict";
// Kit 1: the parts of a widget page with "kit": 1 in its meta.json. The console puts this file into
// the widget's frame, after the frame's own script and before the page's code. No build step.
// The parts draw; they do not act. No part runs an action, asks, saves or loads: the page's own code
// does that, in the open. Every value goes in as text, never as html.
(function () {
  const choibot = window.choibot;
  const top = document.documentElement;
  const NS = "http://www.w3.org/2000/svg";
  const NONE = "–";
  // The robot: 12 x 12 cells. The kit has its own copy, so a page keeps its robot.
  const HEAD = "M5 1h2v1h-2zM5 2h2v1h-2zM2 3h8v1h-8zM1 6h10v1h-10zM1 7h2v1h-2zM4 7h4v1h-4zM9 7h2v1h-2zM1 8h3v1h-3zM8 8h3v1h-3zM2 9h8v1h-8zM2 10h2v1h-2zM8 10h2v1h-2z";
  const OPEN = "M1 4h2v1h-2zM5 4h2v1h-2zM9 4h2v1h-2zM1 5h2v1h-2zM5 5h2v1h-2zM9 5h2v1h-2z";
  const SHUT = "M1 4h10v1h-10zM1 5h2v1h-2zM5 5h2v1h-2zM9 5h2v1h-2z";
  const SNORE = "M0 0h4v1h-4zM2 1h1v1h-1zM1 2h1v1h-1zM0 3h4v1h-4z";

  // ---- elements, numbers ----------------------------------------------------

  const words = (v) => (v === null || v === undefined ? "" : String(v));
  const flat = (v) => (Array.isArray(v) ? v.flatMap(flat) : v === null || v === undefined || v === false || v === true ? [] : [v]);
  function build(node, attrs, kids) {
    for (const [name, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false || typeof v === "function" || /^on/i.test(name)) continue;
      node.setAttribute(name, String(v));
    }
    for (const kid of flat(kids)) node.append(typeof kid === "object" ? kid : document.createTextNode(String(kid)));
    return node;
  }
  const el = (tag, attrs, ...kids) => build(document.createElement(tag), attrs, kids);
  const svgEl = (tag, attrs, ...kids) => build(document.createElementNS(NS, tag), attrs, kids);
  const div = (name, ...kids) => el("div", { class: name }, kids);

  // A number, or null: no number in the data shows as a dash, never as 0 and never as "NaN".
  function num(v) {
    const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
    return Number.isFinite(n) ? n || 0 : null;
  }
  // Under 1: two digits that count, so 0.0042 does not show as 0.
  const decimals = (n) => (Number.isInteger(n) ? 0 : Math.abs(n) < 1 ? Math.min(12, 1 - Math.floor(Math.log10(Math.abs(n)))) : Math.abs(n) < 10 ? 2 : Math.abs(n) < 1000 ? 1 : 0);
  // 12,345. With `short`, a number from that size on is short: number(1234567, { short: 1e6 }) is 1.2M.
  function number(v, opts) {
    const n = num(v);
    if (n === null) return NONE;
    if (opts && opts.short && Math.abs(n) >= opts.short) return n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 1 });
    const text = n.toLocaleString("en-US", { maximumFractionDigits: opts && opts.digits !== undefined ? opts.digits : decimals(n) });
    return text === "-0" ? "0" : text;
  }
  function percent(part, whole) {
    const a = num(part), b = whole === undefined ? 1 : num(whole);
    return a === null || !b ? NONE : `${number(Math.round((a / b) * 100))}%`;
  }
  // The text of a part's number: the page's own `format`, else 12,345.
  function writer(format, opts) {
    return (v) => (num(v) === null ? NONE : typeof format === "function" ? words(format(num(v))) : number(v, opts));
  }

  // ---- one drawing of the page ----------------------------------------------

  let drawPage = null, options = {}, view = {}, ready = false, waits = false, page = null, before = "";
  let why = "load"; // "load", "data" (new data), "view" (a switch of the view), "look" (theme, own code)
  let asleep = false, wasAsleep = false, fresh = false;
  let parts = [], moves = [], runs = [], nth = new Map();
  const seen = new Map(); // the value that a part showed last

  const isBox = () => choibot.size !== "large";
  const calm = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  function keyOf(kind, label) {
    const k = `${kind}:${words(label)}`, n = nth.get(k) || 0;
    nth.set(k, n + 1);
    return `${k}:${n}`;
  }
  // A part that needs its real width: `paint` runs when it is in the page, and again on a new size.
  function later(node, paint, first) {
    const part = { node, paint, w: -1, h: -1 };
    if (first) parts.unshift(part); else parts.push(part);
    return node;
  }
  function paintPart(part) {
    const w = part.node.clientWidth, h = part.node.clientHeight, again = part.w >= 0;
    if (!w || (w === part.w && h === part.h)) return;
    part.w = w;
    part.h = h;
    try {
      part.paint(again);
    } catch (e) {
      part.node.replaceChildren(errorLine(e));
    }
  }
  const sizes = new ResizeObserver((all) => {
    for (const part of parts) if (all.some((x) => x.target === part.node)) paintPart(part);
  });
  // A style value that moves from the one shown last (the CSS has the transition).
  function glide(node, prop, key, to) {
    const from = seen.has(key) ? seen.get(key) : to;
    seen.set(key, to);
    node.style.setProperty(prop, from);
    if (from !== to) moves.push(() => node.style.setProperty(prop, to));
  }
  function tween(ms, step) {
    if (calm()) return step(1);
    let start = null;
    const run = { id: 0 };
    const tick = (t) => {
      if (start === null) start = t;
      const p = Math.min(1, (t - start) / ms);
      step(1 - (1 - p) ** 4);
      if (p < 1) run.id = requestAnimationFrame(tick);
    };
    run.id = requestAnimationFrame(tick);
    runs.push(run);
  }
  function errorLine(e) {
    let say = "unknown"; // a thrown value can be one that has no text
    try { say = words((e && e.message) || e); } catch { /* the word above stays */ }
    return el("p", { class: "k-error", role: "alert" }, `This page has an error: ${say}`);
  }

  // Where the keyboard is, as a path of child numbers: the page is built again, the focus stays.
  function focusPath() {
    const path = [];
    let n = document.activeElement;
    if (!page || !n || n === page || !page.contains(n)) return null;
    for (; n !== page; n = n.parentNode) path.unshift([...n.parentNode.children].indexOf(n));
    return path;
  }

  function redraw(reason) {
    if (!drawPage || !ready) return;
    if (!document.body) return void document.addEventListener("DOMContentLoaded", () => redraw(reason), { once: true });
    why = page ? reason : "load";
    for (const run of runs) cancelAnimationFrame(run.id);
    parts = [];
    moves = [];
    runs = [];
    nth = new Map();
    wasAsleep = asleep;
    asleep = false;
    fresh = false;
    let list;
    try {
      const none = choibot.data === null || choibot.data === undefined;
      list = flat(none ? empty(options.empty) : drawPage({ data: choibot.data, history: choibot.history, state: choibot.state, size: choibot.size, theme: choibot.theme, view: { ...view } }));
    } catch (e) {
      parts = [];
      list = [errorLine(e)];
    }
    const path = focusPath(), next = layout(list);
    sizes.disconnect();
    if (page && page.isConnected) page.replaceWith(next);
    else (options.into || document.body).append(next);
    page = next;
    if (early) early = early.remove(); // the page draws all the same
    for (const part of parts) if (part.node.isConnected) paintPart(part);
    for (const part of parts) if (part.node.isConnected) sizes.observe(part.node);
    if (moves.length) {
      void page.offsetWidth; // the old value is drawn, so the new one moves
      for (const move of moves) move();
    }
    if (path) {
      const at = path.reduce((n, i) => n && n.children[i], page);
      if (at) at.focus({ preventScroll: true });
    }
    if (why === "data" && (fresh || (wasAsleep && !asleep))) {
      for (const n of page.querySelectorAll(".k-bot")) n.classList.add("k-hop");
      for (const n of page.querySelectorAll(".k-ring")) n.classList.add("k-go");
    }
    // Each motion runs one time: its class goes, so a turn of the phone does not start it again.
    setTimeout(() => {
      next.classList.remove("k-load");
      for (const n of next.querySelectorAll(".k-hop")) n.classList.remove("k-hop");
      for (const n of next.querySelectorAll(".k-go")) n.classList.remove("k-go");
    }, 1000);
  }

  const has = (node, name) => !!node.classList && node.classList.contains(name);
  // The number, the switch and the charts stand on the stage; a sheet comes over it; the robot
  // stands on the edge of the first sheet.
  function layout(list) {
    const out = el("main", { class: `k-page ${isBox() ? "k-box" : "k-full"}${why === "load" ? " k-load" : why === "view" ? " k-view" : ""}` });
    let stage = null, head = null, sheetAt = null, bot = false;
    for (const item of list) {
      const node = typeof item === "object" ? item : el("p", {}, item);
      if (has(node, "k-sheet")) {
        stage = null;
        sheetAt = sheetAt || node;
        out.append(node);
        continue;
      }
      if (!stage) {
        out.append((stage = el("section", { class: "k-stage" })));
        head = null;
      }
      if (has(node, "k-hero") || has(node, "k-tabs")) {
        if (!head) stage.append((head = div("k-top")));
        if (has(node, "k-hero")) head.prepend(node); else head.append(node);
        bot = bot || has(node, "k-with-bot");
      } else stage.append(node);
    }
    if (bot) (sheetAt && !isBox() ? sheetAt : out).prepend(robot({ asleep }));
    return out;
  }

  // Draws the page from one function, and again on new data, a new theme and a switch of the view.
  function start(fn, opts) {
    drawPage = fn;
    options = opts || {};
    view = { ...(options.view || {}) };
    redraw("look");
    return () => redraw("look");
  }
  window.addEventListener("choibot:theme", () => {
    if (top.dataset.theme === choibot.theme) return;
    top.dataset.theme = choibot.theme;
    redraw("look");
  });
  window.addEventListener("choibot:data", () => {
    const now = JSON.stringify([choibot.data, choibot.history, choibot.state, choibot.size]);
    if (ready && now === before) return; // the same data again: nothing moves
    before = now;
    if (ready) return redraw("data");
    if (waits) return;
    // The first drawing measures text, so it waits for the letters (they are in the page already).
    waits = true;
    const go = () => { ready = true; redraw("data"); };
    const type = document.fonts && document.body ? document.fonts.load(`600 16px ${getComputedStyle(document.body).fontFamily}`) : null;
    if (type) type.then(go, go); else go();
  });
  // An error in the page's own code before the first drawing: one line, not a blank page. A script at
  // the top of a page runs before there is a body.
  let early = null;
  function failed(e) {
    if (page || early) return;
    if (document.body) document.body.append((early = errorLine(e)));
    else document.addEventListener("DOMContentLoaded", () => failed(e), { once: true });
  }
  window.addEventListener("error", (e) => failed(e.error || e.message));

  // ---- parts ------------------------------------------------------------------

  function changeLine(change, note) {
    const c = change !== null && typeof change === "object" ? change : { value: change };
    const n = num(c.value);
    if (n === null) return note ? el("p", { class: "k-change" }, el("span", {}, note)) : null;
    const good = n === 0 ? "" : n > 0 === (c.good !== "down") ? "k-good" : "k-bad";
    const arrow = n === 0 ? null : svgEl("svg", { viewBox: "0 0 12 12", class: n < 0 ? "k-down" : null, "aria-hidden": "true" }, svgEl("path", { d: "M6 10V2M2.5 5.5 6 2l3.5 3.5" }));
    const sign = n === 0 ? null : el("span", { class: "k-sr" }, n > 0 ? "up" : "down");
    return el("p", { class: "k-change" }, el("b", { class: good }, sign, arrow, `${number(Math.abs(n))}%`), c.label || note ? el("span", {}, c.label || note) : null);
  }

  // Makes the text smaller until it is not wider than the room.
  function fit(node, room) {
    node.style.fontSize = "";
    const w = node.scrollWidth;
    if (w > room && room > 0) node.style.fontSize = `${Math.max(16, Math.floor((parseFloat(getComputedStyle(node).fontSize) * room) / w))}px`;
  }

  // The one large number. It counts to a new value.
  function hero(o) {
    o = o || {};
    const value = num(o.value), write = writer(o.format, isBox() ? { short: 1e6 } : null);
    const key = keyOf("hero", o.label), old = seen.get(key);
    const from = old !== undefined && old !== null ? old : why === "load" ? 0 : value;
    if (why === "data" && old !== undefined && old !== value) fresh = true;
    seen.set(key, value);
    const shown = el("div", { class: "k-number", "aria-hidden": "true" }, write(value));
    const node = div(`k-hero${o.robot === false ? "" : " k-with-bot"}`, words(o.label) ? el("p", { class: "k-label" }, words(o.label)) : null, el("span", { class: "k-sr" }, write(value)), shown, changeLine(o.change, o.note));
    return later(node, (again) => {
      const a = write(from), b = write(value), now = shown.textContent;
      shown.textContent = !again && a.length > b.length ? a : b;
      fit(shown, node.clientWidth);
      shown.textContent = now; // in a new size the count goes on from where it is
      if (again || value === null || from === value) return;
      const unit = 10 ** decimals(value);
      if (!calm()) shown.textContent = a;
      tween(600, (p) => { shown.textContent = p === 1 ? b : write(Math.round((from + (value - from) * p) * unit) / unit); });
    }, true);
  }

  function stats(items) {
    return div("k-stats", flat(items).map((s) => {
      const value = el("strong", {}, writer(s.format, { short: 1e6 })(s.value));
      const node = div("k-stat", el("p", { class: "k-label" }, words(s.label)), value, changeLine(s.change, s.note));
      return later(node, () => fit(value, value.clientWidth));
    }));
  }

  // A switch of the view. The choice is in `view` of the page function; nothing else happens.
  function tabs(o) {
    const list = flat(o.options), at = Math.max(0, list.findIndex((x) => x.value === view[o.name]));
    const thumb = el("i", {}), node = el("div", { class: "k-tabs", role: "group", "aria-label": words(o.label || o.name) }, thumb);
    node.style.setProperty("--n", String(list.length || 1));
    glide(thumb, "--at", keyOf("tabs", o.name), String(at));
    list.forEach((x, i) => {
      const b = el("button", { type: "button", "aria-pressed": String(i === at) }, words(x.label));
      b.addEventListener("click", () => {
        if (view[o.name] === x.value) return;
        view[o.name] = x.value;
        redraw("view");
      });
      node.append(b);
    });
    return node;
  }

  const sheet = (...kids) => div("k-sheet", kids);
  const columns = (...kids) => div("k-columns", kids.filter(Boolean).map((k) => el("div", {}, k)));

  // Names with their counts, each with a bar in a groove.
  function list(o) {
    const rows = flat(o.rows), max = num(o.max) || 8, write = writer(o.format);
    const most = Math.max(0, ...rows.map((r) => num(r.value) || 0));
    const node = el("section", { class: "k-list" }, o.title ? el("h2", {}, o.title) : null);
    rows.slice(0, max).forEach((r, i) => {
      const n = num(r.value) || 0, bar = el("i", {}), row = div("k-row", el("span", { title: words(r.label) }, words(r.label)), div("k-groove", bar), el("b", {}, write(r.value)));
      row.style.setProperty("--i", String(i));
      glide(bar, "--w", keyOf(`row:${words(o.title)}`, r.label), n > 0 && most > 0 ? `${Math.max(4, (n / most) * 100).toFixed(1)}%` : "0%");
      node.append(row);
    });
    if (!rows.length) node.append(el("p", { class: "k-more" }, "No rows yet."));
    if (rows.length > max) node.append(el("p", { class: "k-more" }, `${number(rows.length - max)} more`));
    return node;
  }

  // The state with no data: the number 0, a line of light, the robot sleeps, one sentence.
  function empty(o) {
    o = o || {};
    asleep = true;
    return [hero({ value: 0, label: o.label }), area({ points: [] }), sheet(el("p", { class: "k-say" }, words(o.say || "No data yet.")))];
  }

  function robot(o) {
    const zz = !!(o && o.asleep), z = () => svgEl("svg", { class: "k-z", viewBox: "0 0 4 4" }, svgEl("path", { d: SNORE }));
    return el("div", { class: "k-bot", "aria-hidden": "true" }, svgEl("svg", { viewBox: "0 0 12 12" }, svgEl("path", { d: HEAD + (zz ? SHUT : OPEN) })), zz ? [z(), z()] : null);
  }

  // ---- charts -----------------------------------------------------------------

  const px = (n) => (Math.round(n * 10) / 10).toString();
  // A smooth line through the points [x, y] that never goes over or under them (monotone cubic).
  function curve(p) {
    if (!p.length) return "";
    const n = p.length, d = [], m = [];
    for (let i = 0; i < n - 1; i++) d.push((p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0] || 1));
    for (let i = 0; i < n; i++) {
      const a = i ? d[i - 1] : d[0] || 0, b = i < n - 1 ? d[i] : a;
      m.push(a * b <= 0 ? 0 : (2 * a * b) / (a + b));
    }
    let s = `M${px(p[0][0])},${px(p[0][1])}`;
    for (let i = 0; i < n - 1; i++) {
      const h = (p[i + 1][0] - p[i][0]) / 3;
      s += `C${px(p[i][0] + h)},${px(p[i][1] + m[i] * h)} ${px(p[i + 1][0] - h)},${px(p[i + 1][1] - m[i + 1] * h)} ${px(p[i + 1][0])},${px(p[i + 1][1])}`;
    }
    return s;
  }
  // The largest round number (1, 2, 2.5, 5 x 10, 100, ...) that is not over n.
  function round(n) {
    const ten = 10 ** Math.floor(Math.log10(n));
    return [5, 2.5, 2, 1].map((k) => k * ten).find((k) => k <= n) || ten;
  }
  const wide = (text, size) => text.length * (size || 13) * 0.55;
  const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  let ids = 0;
  const stop = (color, at, opacity) => svgEl("stop", { offset: at, "stop-color": color, "stop-opacity": opacity });
  const down = (id, y1, y2, ...stops) => svgEl("linearGradient", { id, gradientUnits: "userSpaceOnUse", x1: 0, x2: 0, y1: px(y1), y2: px(y2) }, stops);

  function chart(kind, o) {
    o = o || {};
    const bars = kind === "bars", write = writer(o.format);
    const P = flat(o.points).map((p) => ({ label: words(p.label), value: num(p.value), second: num(p.second) }));
    const n = P.length, known = P.map((p, i) => i).filter((i) => P[i].value !== null), last = known[known.length - 1];
    const two = !bars && known.length > 0 && P.some((p) => p.second !== null);
    const lit = num(o.lit) === null ? n : Math.max(1, Math.min(n, Math.round(num(o.lit))));
    const all = known.map((i) => P[i].value).concat(two ? P.map((p) => p.second || 0) : []);
    const peak = known.length ? known.reduce((a, i) => (P[i].value > P[a].value ? i : a), known[0]) : -1;
    const quiet = !all.some((v) => v !== 0), single = !bars && !quiet && known.length === 1;
    const lo = Math.min(0, ...all) * (single ? 2 : 1), hi = quiet ? 1 : Math.max(0, ...all) * (single ? 2 : 1.09) || (lo < 0 ? 0 : 1);

    const node = el("div", { class: `k-chart k-${kind}`, role: "group" }), key = keyOf(kind, o.name);
    if (num(o.height)) node.style.setProperty("--k-height", `${num(o.height)}px`);
    node.setAttribute("aria-label", !known.length ? `${words(o.name) || "Chart"}: no data yet.`
      : `${words(o.name) || "Chart"}. Most: ${write(P[peak].value)}, ${P[peak].label}. Last: ${write(P[last].value)}, ${P[last].label}. Use the arrow keys to read each value.`);

    let show = () => {}, at = null, indexAt = () => 0;
    const go = (i) => { if (i !== at) { at = i; seen.set(key, i); show(i); } };
    if (known.length && !isBox()) {
      node.tabIndex = 0;
      const point = (e) => go(indexAt(e.clientX - node.getBoundingClientRect().left));
      node.addEventListener("pointermove", point);
      node.addEventListener("pointerdown", point);
      node.addEventListener("pointerleave", () => go(null));
      node.addEventListener("blur", () => go(null));
      node.addEventListener("focus", () => { if (at === null && node.matches(":focus-visible")) go(n - 1); });
      node.addEventListener("keydown", (e) => {
        const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
        if (by) {
          e.preventDefault();
          go(Math.max(0, Math.min(n - 1, at === null ? n - 1 : at + by)));
        } else if (e.key === "Escape") go(null);
      });
    }

    return later(node, () => {
      const W = node.clientWidth, H = node.clientHeight, onStage = has(node.parentNode, "k-stage"), box = isBox() && onStage, phone = W < 700;
      const pad = box ? 0 : onStage ? parseFloat(getComputedStyle(node).getPropertyValue("--k-pad")) || 16 : 6;
      const gut = box ? (node.parentNode.querySelector(".k-with-bot") ? 78 : 20) : onStage ? (phone ? 60 : 72) : 52;
      const base = H - (box ? (quiet ? 12 : 6) : !onStage ? 30 : phone ? 56 : 62), foot0 = base - (bars && lo < 0 && !box ? 22 : 0);
      let head = box ? 10 : phone ? 30 : 34;
      const left = pad, right = W - pad - gut, step = bars ? (right - left) / Math.max(1, n) : (right - left) / Math.max(1, n - 1);
      const x = (i) => (bars ? left + (i + 0.5) * step : n < 2 ? right : left + i * step);
      const y = (v) => foot0 - ((v - lo) / (hi - lo)) * (foot0 - head);
      const thick = Math.min(64, step * 0.64), edge = (i) => (single ? left : x(i) - (bars ? thick / 2 : 0));
      const lead = onStage && node.previousElementSibling && node.previousElementSibling.querySelector(".k-hero");
      const here = node.getBoundingClientRect();
      if (box && lead) { // in the box the line stays under the number
        const r = lead.querySelector(".k-number").getBoundingClientRect(), low = r.bottom - here.top + 4;
        if (low < base - 24 && known.some((i) => edge(i) < r.right - here.left + 12 && y(P[i].value) < low)) head = low;
      }
      const zero = y(0);
      indexAt = (at) => Math.max(0, Math.min(n - 1, bars ? Math.floor((at - left) / step) : Math.round((at - left) / step)));

      const id = `k${++ids}`, url = (s) => `url(#${id}${s})`;
      const svg = svgEl("svg", { "aria-hidden": "true" }), defs = svgEl("defs"), drawn = svgEl("g", { class: "k-wipe" });
      const dot = (X, Y) => [svgEl("circle", { class: "k-ring", cx: px(X), cy: px(Y), r: 6, fill: "var(--k-accent)" }), svgEl("circle", { cx: px(X), cy: px(Y), r: 5, fill: "var(--k-accent)", stroke: "var(--k-bg)", "stroke-width": 2.5 })];
      const stroke = (d, w, more) => svgEl("path", { d, fill: "none", stroke: "var(--k-accent)", "stroke-width": w, "stroke-linejoin": "round", ...more });
      svg.append(defs, drawn);

      const from = lit < n ? (bars ? left + (n - lit) * step : x(n - lit - 0.5)) : 0;
      if (onStage) node.parentNode.style.setProperty("--k-beam", `${px(((quiet ? right - (right - left) / 14 : lit < n ? (from + right) / 2 : W / 2) / W) * 100)}%`);

      if (quiet || single) {
        const Y = quiet ? zero : y(P[last].value), line = `M${px(left)},${px(Y)}L${px(right)},${px(Y)}`, light = svgEl("linearGradient", { id: `${id}q`, gradientUnits: "userSpaceOnUse", x1: px(left), x2: px(right), y1: 0, y2: 0 }, stop("var(--k-accent)", 0, 0.1), stop("var(--k-accent)", 1, 1));
        defs.append(light);
        drawn.append(stroke(line, 7, { class: "k-bloom", stroke: url("q") }), stroke(line, 2.25, { stroke: url("q") }));
        svg.append(svgEl("g", {}, dot(right, Y)));
      } else {
        const foot = box && lo >= 0 ? H : zero;
        // Full at the highest value of the lit part, weak at zero, and full again at the lowest one under zero.
        const fade = (s, name, a, b) => {
          const from = Math.min(y(Math.max(0, ...P.slice(n - lit).map((p) => p[name] || 0))), foot - 1), low = Math.min(0, ...P.map((p) => p[name] || 0));
          const to = low < 0 ? y(low) : foot;
          defs.append(down(id + s, from, to, stop(a, 0), stop(b, px((foot - from) / (to - from) * 1000) / 1000), low < 0 ? stop(a, 1) : null));
        };
        fade("a", "value", two ? "var(--k-back-a)" : "var(--k-one-a)", "var(--k-back-b)");
        if (bars) {
          const bar = (i) => {
            const v = P[i].value, a = x(i) - thick / 2, b = a + thick, h = Math.max(2, Math.abs(y(v) - zero)), s = v < 0 ? 1 : -1, r = Math.min(8, thick / 2, h), Y = zero + s * h;
            return `M${px(a)},${px(zero)}V${px(Y - s * r)}Q${px(a)},${px(Y)} ${px(a + r)},${px(Y)}H${px(b - r)}Q${px(b)},${px(Y)} ${px(b)},${px(Y - s * r)}V${px(zero)}Z`;
          };
          const join = (list) => list.map(bar).join("");
          fade("b", "value", "var(--k-accent)", "var(--k-bar-b)");
          const now = known.filter((i) => i >= n - lit), old = known.filter((i) => i < n - lit);
          if (old.length) drawn.append(svgEl("path", { d: join(old), fill: url("b"), opacity: 0.34 }));
          drawn.append(svgEl("g", { class: "k-lit" }, svgEl("path", { class: "k-bloom", d: join(now), fill: url("b") }), svgEl("path", { d: join(now), fill: url("b") })));
        } else {
          const line = (name) => P.map((q, i) => [x(i), q[name]]).filter((q) => q[1] !== null).map((q) => [q[0], y(q[1])]);
          const fill = (p) => `${curve(p)}L${px(p[p.length - 1][0])},${px(foot)}L${px(p[0][0])},${px(foot)}Z`;
          const one = line("value"), sub = two ? line("second") : null;
          if (two) fade("f", "second", "var(--k-front-a)", "var(--k-front-b)");
          if (lit < n) {
            const H2 = H + 160;
            defs.append(svgEl("linearGradient", { id: `${id}s` }, stop("#000", 0), stop("#fff", 1)), svgEl("mask", { id: `${id}m`, maskUnits: "userSpaceOnUse", x: 0, y: -40, width: W, height: H2 },
              svgEl("rect", { x: px(from - 20), y: -40, width: 20.6, height: H2, fill: url("s") }), svgEl("rect", { x: px(from), y: -40, width: px(W - from), height: H2, fill: "#fff" })));
            drawn.append(svgEl("g", { opacity: 0.34 }, svgEl("path", { d: fill(one), fill: url("a") }), sub && svgEl("path", { d: fill(sub), fill: url("f"), opacity: 0.7 }), stroke(curve(one), 2)));
          }
          drawn.append(svgEl("g", { class: "k-lit", mask: lit < n ? url("m") : null }, svgEl("path", { d: fill(one), fill: url("a") }), stroke(curve(one), 7, { class: "k-bloom" }),
            sub && [svgEl("path", { d: fill(sub), fill: url("f") }), stroke(curve(sub), 1.5, { stroke: "var(--k-dim)" })], stroke(curve(one), 2.25)));
          svg.append(svgEl("g", { class: "k-late" }, dot(x(last), y(P[last].value))));
        }
      }

      // The words: few, 13 px or more. A bar with room has its own number, so it needs no scale.
      if (!box && n) {
        const text = (X, Y, anchor, name, s) => svgEl("text", { x: px(X), y: px(Y), "text-anchor": anchor, class: name }, s);
        const over = (v) => (typeof o.format === "function" ? write(v) : number(v, { short: 1e4 }));
        const own = bars && !quiet && n <= 16 && known.every((i) => wide(over(P[i].value), 15) + 8 <= step);
        const late = svgEl("g", { class: "k-late" });
        if (own) for (const i of known) late.append(text(x(i), P[i].value < 0 ? y(P[i].value) + 20 : y(P[i].value) - 12, "middle", "k-peak", over(P[i].value)));
        else if (!quiet) {
          const mark = round(Math.max(Math.abs(hi), Math.abs(lo)) * 0.56) * (hi >= -lo ? 1 : -1);
          svg.prepend(svgEl("line", { class: "k-grid", x1: px(left), x2: px(right), y1: px(y(mark)), y2: px(y(mark)) }));
          svg.append(text(right + 14, y(mark) + 4, "start", null, over(mark)));
          if (peak !== last && P[peak].value > 0) late.append(text(Math.max(left + wide(over(P[peak].value), 15) / 2, x(peak)), y(P[peak].value) - 12, "middle", "k-peak", over(P[peak].value)));
          const name = words(o.second);
          if (two && name && P[last].second !== null && wide(name) <= gut + pad - 16 && Math.abs(y(P[last].second) - y(mark)) > 18) late.append(text(right + 14, y(P[last].second) + 5, "start", "k-name", name));
        }
        svg.append(late);
        const each = bars && P.every((p) => wide(p.label) + 10 <= step), many = each ? n : Math.max(2, Math.min(n, 5, Math.floor((right - left) / 130)));
        let end = -Infinity;
        const lastWord = cut(P[n - 1].label, 16), lastFrom = each ? x(n - 1) - wide(lastWord) / 2 : right - wide(lastWord);
        for (let t = 0; t < (n === 1 ? 1 : many); t++) {
          const i = n === 1 ? 0 : Math.round((t * (n - 1)) / (many - 1)), s = cut(P[i].label, 16), w = wide(s), mid = bars && (each || n === 1);
          const X = mid || (i > 0 && i < n - 1) ? x(i) : i ? right : n === 1 ? right : left;
          const anchor = mid ? "middle" : i === n - 1 ? "end" : i === 0 ? "start" : "middle", a = anchor === "start" ? X : anchor === "end" ? X - w : X - w / 2;
          if (!s || a < end + 14 || (i !== n - 1 && a + w > lastFrom - 14)) continue;
          end = a + w;
          svg.append(text(X, base + 22, anchor, null, s));
        }
      }

      // One value under the pointer, the finger or the arrow keys.
      const line = svgEl("line", { y1: px(head - 10), y2: px(base), stroke: "var(--k-dim)" }), mark = () => svgEl("circle", { r: 5, fill: "var(--k-accent)", stroke: "var(--k-bg)", "stroke-width": 2.5 });
      const a = mark(), b = mark(), tip = el("div", { class: "k-tip", role: "status" });
      svg.append(svgEl("g", { class: "k-cross" }, line, bars ? null : a, two ? b : null));
      node.replaceChildren(svg, tip);
      show = (i) => {
        node.classList.toggle("k-on", i !== null);
        if (i === null) return;
        const p = P[i], X = x(i), Y = y(p.value || 0);
        line.setAttribute("x1", px(X));
        line.setAttribute("x2", px(X));
        for (const [c, v] of [[a, p.value], [b, p.second]]) {
          c.setAttribute("cx", px(X));
          c.setAttribute("cy", px(y(v || 0)));
          c.setAttribute("opacity", v === null ? 0 : 1);
        }
        const row = (name, v) => div("", el("span", {}, name), el("b", {}, write(v)));
        tip.replaceChildren(el("p", {}, p.label), row(words(o.name), p.value), ...(two ? [row(words(o.second), p.second)] : []));
        const w = tip.offsetWidth, side = X + 16 + w > W - 8 ? X - 16 - w : X + 16;
        tip.style.transform = `translate(${Math.round(Math.max(8, Math.min(W - w - 8, side)))}px,${Math.round(Math.max(0, Math.min(Y - 40, H - tip.offsetHeight)))}px)`;
      };
      if (at === null && why !== "load" && typeof seen.get(key) === "number" && seen.get(key) < n) at = seen.get(key);
      if (at !== null) show(at);

      // The chart goes under the large number. If the line would run through it, the chart goes lower.
      if (box || !lead) return;
      node.classList.remove("k-clear");
      const up = node.getBoundingClientRect(), not = [...lead.children].filter((c) => !has(c, "k-sr") && !has(c, "k-label")).map((c) => (has(c, "k-change") ? c.lastElementChild : c).getBoundingClientRect());
      const low = Math.max(...not.map((r) => r.bottom)) - up.top, far = Math.max(...not.map((r) => r.right)) - up.left;
      node.classList.toggle("k-clear", known.some((i) => edge(i) < far + 24 && y(P[i].value) - 32 < low));
    });
  }
  const area = (o) => chart("area", o);
  const bars = (o) => chart("bars", o);

  // The river: each step is as wide as its share of the largest one. On a phone it runs down.
  function river(o) {
    const S = flat(o.steps), v = S.map((s) => Math.max(0, num(s.value) || 0)), n = S.length, write = writer(o.format, { short: 1e6 });
    const svg = svgEl("svg", { "aria-hidden": "true" }), node = el("section", { class: "k-river", "aria-label": words(o.label || "Steps") }, svg);
    node.style.setProperty("--n", String(Math.max(1, n)));
    S.forEach((s, i) => node.append(div("k-step", el("p", { title: words(s.label) }, words(s.label)), el("strong", {}, write(s.value)), el("span", {}, i && num(s.value) !== null && v[i - 1] > 0 ? percent(v[i], v[i - 1]) : ""))));
    if (!n) return node;
    return later(node, () => {
      const tall = window.matchMedia("(max-width: 760px)").matches, W = svg.clientWidth, H = svg.clientHeight;
      const lead = tall ? 0 : parseFloat(getComputedStyle(node).getPropertyValue("--k-pad")) || 0, long = tall ? H : W, broad = tall ? W : H, mid = broad / 2, sw = (long - lead * 2) / n;
      const at = (a, b) => (tall ? `${px(b)},${px(a)}` : `${px(a)},${px(b)}`);
      const most = Math.max(...v, 0) || 1, half = v.map((x) => Math.max(1.5, (x / most) * (mid - 4)));
      const ribbon = (k) => {
        const up = half.map((h) => mid - h * k), dn = half.map((h) => mid + h * k);
        const bend = (e, i, j) => {
          const a = lead + sw * (Math.min(i, j) + 0.42), b = lead + sw * (Math.min(i, j) + 1.3), s = i < j ? a : b, t = i < j ? b : a;
          return `L${at(s, e[i])}C${at((a + b) / 2, e[i])} ${at((a + b) / 2, e[j])} ${at(t, e[j])}`;
        };
        let d = `M${at(0, up[0])}`;
        for (let i = 0; i < n - 1; i++) d += bend(up, i, i + 1);
        d += `L${at(long, up[n - 1])}L${at(long, dn[n - 1])}`;
        for (let i = n - 1; i > 0; i--) d += bend(dn, i, i - 1);
        return `${d}L${at(0, dn[0])}Z`;
      };
      const id = `k${++ids}`, way = tall ? { x1: 0, y1: 0, x2: 0, y2: 1 } : {};
      svg.setAttribute("viewBox", `0 0 ${px(W)} ${px(H)}`);
      svg.replaceChildren(svgEl("defs", {},
        svgEl("linearGradient", { id: `${id}r`, ...way }, stop("var(--k-dim)", 0, 0), stop("var(--k-dim)", 0.14, 0.6), stop("var(--k-accent)", 0.5, 0.95), stop("var(--k-accent)", 1, 0.95)),
        svgEl("linearGradient", { id: `${id}h`, ...way }, stop("var(--k-halo)", 0, 0), stop("var(--k-halo)", 0.12, 1))),
        ...[1, 0.84, 0.68, 0.52].map((k) => svgEl("path", { d: ribbon(k), fill: `url(#${id}h)` })), svgEl("path", { d: ribbon(0.36), fill: `url(#${id}r)` }));
    });
  }

  // The page's own drawing: `paint` gets an empty svg, its size, two scales and the colours of the
  // theme, and runs again on a new size.
  const color = Object.freeze({ accent: "var(--k-accent)", ink: "var(--k-ink)", soft: "var(--k-ink-1)", line: "var(--k-line)", good: "var(--k-good)", bad: "var(--k-bad)", bg: "var(--k-bg)" });
  function draw(o, paint) {
    const node = el("div", { class: "k-draw", role: "img", "aria-label": words(o && o.label) });
    if (o && num(o.height)) node.style.setProperty("--k-height", `${num(o.height)}px`);
    return later(node, () => {
      const width = node.clientWidth, height = node.clientHeight, svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}` });
      node.replaceChildren(svg);
      paint({
        svg, width, height, color, theme: choibot.theme,
        add: (tag, attrs, ...kids) => { const made = svgEl(tag, attrs, kids); svg.append(made); return made; },
        x: (i, n) => (n > 1 ? 8 + (i / (n - 1)) * (width - 16) : width / 2),
        y: (v, max, min) => height - 8 - (((num(v) || 0) - (min || 0)) / (max - (min || 0) || 1)) * (height - 16),
      });
    });
  }

  window.kit = Object.freeze({ version: 1, page: start, hero, stats, area, bars, river, list, columns, tabs, sheet, empty, robot, draw, el, number, percent, curve });
})();
