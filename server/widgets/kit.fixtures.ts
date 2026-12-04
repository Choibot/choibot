// server/widgets/kit.fixtures.ts — a small stand-in for the widget's frame, so the tests can run the
// kit and a page that uses it with no browser. It holds only what the kit needs. Every element has
// one size (`resize` changes it); there is no layout and no CSS. `innerHTML` and its like throw: a kit that writes
// html fails each test.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";

const file = (name: string): string => readFileSync(fileURLToPath(new URL(`./kit/1/${name}`, import.meta.url)), "utf8");
export const kitJs = file("kit.js");
export const kitCss = file("kit.css");

type Handler = (ev: Record<string, unknown>) => void;
const SIZE = { width: 800, height: 300 };
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

export class FakeNode {
  parentNode: FakeNode | null = null;
  kids: FakeNode[] = [];
  attrs = new Map<string, string>();
  vars = new Map<string, string>();
  on = new Map<string, Handler[]>();
  dataset: Record<string, string> = {};
  tabIndex = -1;
  constructor(readonly tag: string, public text = "") {}

  get style(): object {
    const vars = this.vars;
    return new Proxy({}, {
      get: (_t, k) => (k === "setProperty" ? (n: string, v: unknown) => void vars.set(n, String(v)) : vars.get(String(k)) ?? ""),
      set: (_t, k, v) => { vars.set(String(k), String(v)); return true; },
    });
  }
  get classes(): string[] { return (this.attrs.get("class") ?? "").split(" ").filter(Boolean); }
  get classList(): object {
    const put = (name: string, on: boolean) => this.attrs.set("class", [...this.classes.filter((c) => c !== name), ...(on ? [name] : [])].join(" "));
    return { contains: (n: string) => this.classes.includes(n), add: (n: string) => put(n, true), remove: (n: string) => put(n, false), toggle: put };
  }
  get children(): FakeNode[] { return this.kids.filter((k) => k.tag !== "#text"); }
  get lastElementChild(): FakeNode | null { return this.children.at(-1) ?? null; }
  get previousElementSibling(): FakeNode | null {
    const all = this.parentNode?.children ?? [];
    return all[all.indexOf(this) - 1] ?? null;
  }
  get isConnected(): boolean { return this.tag === "html" || !!this.parentNode?.isConnected; }
  get clientWidth(): number { return SIZE.width; }
  get clientHeight(): number { return SIZE.height; }
  get offsetWidth(): number { return 100; }
  over = 0; // how much the content of the page is larger than its place
  get scrollWidth(): number { return this.tag === "html" ? SIZE.width + this.over : this.textContent.length * 20; }
  get scrollHeight(): number { return SIZE.height + this.over; }
  get offsetHeight(): number { return 40; }
  get textContent(): string { return this.tag === "#text" ? this.text : this.kids.map((k) => k.textContent).join(""); }
  set textContent(v: string) { this.replaceChildren(String(v)); }
  set innerHTML(_v: string) { throw new Error("the kit wrote html"); }
  set outerHTML(_v: string) { throw new Error("the kit wrote html"); }
  insertAdjacentHTML(): void { throw new Error("the kit wrote html"); }

  private take(list: (FakeNode | string)[]): FakeNode[] {
    return list.map((x) => {
      const node = x instanceof FakeNode ? x : new FakeNode("#text", String(x));
      node.remove();
      node.parentNode = this;
      return node;
    });
  }
  append(...list: (FakeNode | string)[]): void { this.kids.push(...this.take(list)); }
  prepend(...list: (FakeNode | string)[]): void { this.kids.unshift(...this.take(list)); }
  replaceChildren(...list: (FakeNode | string)[]): void {
    for (const k of this.kids) k.parentNode = null;
    this.kids = [];
    this.append(...list);
  }
  replaceWith(next: FakeNode): void {
    const up = this.parentNode!, i = up.kids.indexOf(this);
    next.remove();
    next.parentNode = up;
    up.kids[i] = next;
    this.parentNode = null;
  }
  remove(): void {
    if (this.parentNode) this.parentNode.kids = this.parentNode.kids.filter((k) => k !== this);
    this.parentNode = null;
  }
  contains(n: FakeNode | null): boolean { return !!n && (n === this || this.contains(n.parentNode)); }
  setAttribute(n: string, v: unknown): void { this.attrs.set(n, String(v)); }
  getAttribute(n: string): string | null { return this.attrs.get(n) ?? null; }
  getBoundingClientRect(): object { return { left: 0, top: 0, right: SIZE.width, bottom: SIZE.height, ...SIZE }; }
  addEventListener(type: string, fn: Handler): void { this.on.set(type, [...(this.on.get(type) ?? []), fn]); }
  fire(type: string, ev: Record<string, unknown> = {}): void { for (const fn of this.on.get(type) ?? []) fn({ preventDefault() {}, ...ev }); }
  matches(): boolean { return true; }
  focus(): void { this.fire("focus"); }
  all(): FakeNode[] { return this.kids.flatMap((k) => [k, ...k.all()]); }
  // A class name (".k-hero") or a tag name; the kit asks for nothing else.
  querySelectorAll(sel: string): FakeNode[] {
    return this.all().filter((n) => (sel.startsWith(".") ? n.classes.includes(sel.slice(1)) : n.tag === sel));
  }
  querySelector(sel: string): FakeNode | null { return this.querySelectorAll(sel)[0] ?? null; }
  // The html that a browser would write for this node: a value that became an element shows here.
  html(): string {
    if (this.tag === "#text") return esc(this.text);
    const attrs = [...this.attrs].map(([n, v]) => ` ${n}="${esc(v)}"`).join("");
    const style = this.vars.size ? ` style="${esc([...this.vars].map(([n, v]) => `${n}:${v}`).join(";"))}"` : "";
    return `<${this.tag}${attrs}${style}>${this.kids.map((k) => k.html()).join("")}</${this.tag}>`;
  }
}

export type Frame = {
  body: FakeNode;
  root: FakeNode;
  kit: Record<string, (...args: never[]) => unknown> & { version: number };
  calls: string[]; // each call of window.choibot that does something outside the frame
  posted: Record<string, unknown>[]; // each message to the console
  emit(type: string, ev?: Record<string, unknown>): void; // an event of the frame's window
  run(code: string): void;
  send(next: { data?: unknown; history?: unknown; state?: unknown; size?: "box" | "large" }): void;
  theme(t: "dark" | "light"): void;
  settle(): void; // runs the motion to its end
  step(ms: number): void; // runs the steps of motion that wait, `ms` later
  moving(): number; // steps of motion that wait
  timers(): number[]; // runs what waits for a time, and gives those times
  resize(width: number): void;
  watched(): number; // elements that the kit watches for a new size
  fail(error: Error): void; // an error in the page's own script
  parsed(): void; // with `head`: the page is read to its end, so there is a body now
};

// A frame with the kit in it and no page yet. `calm`: the person wants reduced motion. `head`: the
// page's script runs in the head, so there is no body yet. `before`: a script that comes before the kit.
export function kitFrame(opts: { calm?: boolean; phone?: boolean; head?: boolean; before?: string } = {}): Frame {
  const root = new FakeNode("html"), body = new FakeNode("body");
  if (!opts.head) root.append(body);
  SIZE.width = 800;
  let waiting: { fn: () => void; ms: number }[] = [], parsed: (() => void)[] = [];
  const watchers = new Map<object, { tell: (all: { target: FakeNode }[]) => void; nodes: FakeNode[] }>();
  class Watcher {
    constructor(tell: (all: { target: FakeNode }[]) => void) { watchers.set(this, { tell, nodes: [] }); }
    observe(n: FakeNode) { watchers.get(this)!.nodes.push(n); }
    disconnect() { watchers.get(this)!.nodes = []; }
  }
  const win = new Map<string, Handler[]>(), calls: string[] = [], posted: Record<string, unknown>[] = [];
  let frames = new Map<number, (t: number) => void>(), seq = 0, clock = 0;
  const call = (name: string) => () => { calls.push(name); return Promise.resolve(); };
  const choibot = {
    data: null as unknown, history: [] as unknown, state: {} as unknown, theme: "dark", size: "large", widgetId: "w",
    refresh: call("refresh"), action: call("action"), ask: call("ask"), setState: call("setState"), resize: call("resize"), setAutoRefresh: call("setAutoRefresh"),
  };
  const emit = (type: string, ev = {}) => { for (const fn of win.get(type) ?? []) fn(ev); };
  const scope: Record<string, unknown> = {
    choibot, console,
    document: {
      documentElement: root, get body() { return root.kids[0] ?? null; }, activeElement: null,
      addEventListener: (type: string, fn: () => void) => void (type === "DOMContentLoaded" && parsed.push(fn)),
      createElement: (t: string) => new FakeNode(t), createElementNS: (_ns: string, t: string) => new FakeNode(t),
      createTextNode: (s: string) => new FakeNode("#text", s), querySelector: (s: string) => root.querySelector(s),
      querySelectorAll: (s: string) => root.querySelectorAll(s), hidden: false,
    },
    addEventListener: (t: string, fn: Handler) => void win.set(t, [...(win.get(t) ?? []), fn]),
    matchMedia: (q: string) => ({ matches: q.includes("reduced-motion") ? !!opts.calm : !!opts.phone }),
    getComputedStyle: (n: FakeNode) => ({ fontSize: "112px", fontFamily: "x", getPropertyValue: (k: string) => n.vars.get(k) ?? (k === "--k-pad" ? "40px" : "") }),
    ResizeObserver: Watcher,
    requestAnimationFrame: (fn: (t: number) => void) => { frames.set(++seq, fn); return seq; },
    cancelAnimationFrame: (id: number) => void frames.delete(id),
    setTimeout: (fn: () => void, ms: number) => { const t = { fn, ms }; waiting.push(t); return t; },
    clearTimeout: (t: unknown) => { waiting = waiting.filter((x) => x !== t); },
    parent: { postMessage: (m: Record<string, unknown>) => void posted.push(JSON.parse(JSON.stringify(m))) },
    innerWidth: 800, innerHeight: 600,
  };
  scope.window = scope;
  createContext(scope);
  const run = (code: string) => void runInContext(code, scope);
  if (opts.before) run(opts.before);
  run(kitJs);
  const step = (ms: number) => {
    const now = frames;
    frames = new Map();
    clock += ms;
    for (const fn of now.values()) fn(clock);
  };
  return {
    root, body, calls, posted, emit, run, kit: scope.kit as Frame["kit"],
    send(next) { Object.assign(choibot, next); emit("choibot:theme"); emit("choibot:data"); },
    theme(t) { choibot.theme = t; emit("choibot:theme"); },
    moving: () => frames.size,
    step,
    settle() { for (let i = 0; i < 200 && frames.size; i++) step(50); },
    timers() {
      const now = waiting;
      waiting = [];
      for (const t of now) t.fn();
      return now.map((t) => t.ms);
    },
    resize(width) {
      SIZE.width = width;
      for (const w of watchers.values()) w.tell(w.nodes.map((target) => ({ target })));
    },
    watched: () => [...watchers.values()].reduce((n, w) => n + w.nodes.length, 0),
    fail: (error) => emit("error", { error }),
    parsed() {
      root.append(body);
      for (const fn of parsed.splice(0)) fn();
    },
  };
}
