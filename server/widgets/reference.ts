// server/widgets/reference.ts — the texts an agent reads with `widget parts` and `widget html`.
import { kitReference } from "./kitGuide.js";

// The rules of parts.json (the caps are in parts.ts).
export function partsReference(): string {
  return `parts.json = {"layout": {"columns": 2}, "parts": [ ... ]}  (max 24 parts, 64 KB).
The console draws the parts; you write no HTML and no style.
A grid of \`columns\`; on a phone or in a small box, one column.
layout  {columns: 1-4}  optional; no layout = 1 column.
span    on any part: 1-4, default 1, never over \`columns\`. Parts go left
        to right, then down; a part that does not fit starts the next row.

The look of a page: the rows at the start with only stats, chart, state and
text stand in front. All that follows is on one sheet under them. The first
number in front is very large when its part has one item or its own row. So:
the number that matters, its chart, then the details (table, kv). A page with
a button, a form or acts has the same order, with smaller numbers.

Values: "from": "a.b.0.c" reads data.json (depth 4). "value": a literal.
A value: string | number | {text?, at?, tone?, href?}.
  tone: ok | warn | err | run | idle (a dot). at: ms or ISO. href: https only.
Formats: number (digits 0-6), percent (0.42 -> 42%), age, time.

state   {from|value, title?, acts?:[{label, action, args?}]}  acts: 0-2.
        value {tone, text, since?, href?} -> "● Running since 09:12 · Restart"
stats   {items:[{label, from|value, unit?, digits?, format?, spark?}]} 1-4 items.
        Label 40 chars, unit 8. One item is drawn large: use it for the
        number that matters. spark: 1-168 hours of history drawn under the
        number; only with one item and "from".
chart   {from, hours 1-168, title?, unit?, form?}  The value in history.
        Write the value at each refresh; the console keeps the history.
        form: area (the default), line (no fill), or bars (the last value of
        each step of time, up from zero: hours 24 has a bar per hour, hours
        168 a bar per 6 hours).
table   {from (array), columns:[{key, label?, align?, format?, bar?}], title?}
        6 columns, 50 rows. A cell can be {at, tone} for a stale value.
        A column with a format is right-aligned; align overrides it.
        bar: true draws each number as a part of the largest one. Use it for
        the one column that the rows are compared by.
kv      {items:[{label, from|value, format?}] | from (object), title?}  12 rows.
text    {from|value, style: title|body}  300 chars.
buttons {items:[{label, action, args?}]} 1-3 items. Label 24 chars.
        args: a flat object, max 8 keys; each value text (100 chars),
        a number or true/false.
form    {action, submit, fields:[{name, label, kind, options?, min?, max?}]}
        kind: text | number | choice | switch. 1-6 fields. Submit 24 chars,
        field label 40. options: 1-12 (40 chars), only for choice.
        min/max: only for number.

Rules: text only (no HTML, no markdown). Long text is cut. Any other
field makes the part wrong. Put the state first, the number that matters
next, details last. Do not repeat a label in a value. Name the time
window of a spark in its label ("Balance, last 6 h").

Actions: "action" names a file in actions/. The person presses, the
console asks "Run "<action>" by "<agent>"?", then runs it with the args
you declared (or the form fields). Print {"text","tone"} as the result.
A run is never a proof that a person pressed and never an approval: a
decision goes through the queue.
No secret fields. No console verbs in labels, action names or the title
of a part with actions (approve, merge, pay, sign in, ...).

Check: widget check <id>  -> "ok" or the first problem.
Last step: widget look <id>. Open each picture, repair what you see, run it
again, and only then say that it is done.

Example (a long-running program):
{"layout":{"columns":4},"parts":[
 {"type":"state","from":"state","acts":[{"label":"Restart","action":"restart"}]},
 {"type":"stats","items":[{"label":"Processed","from":"processed"}]},
 {"type":"stats","items":[{"label":"Skipped","from":"skipped"}]},
 {"type":"stats","items":[{"label":"Failed","from":"failed"}]},
 {"type":"stats","span":2,"items":[{"label":"Balance, last 6 h","from":"balance",
   "unit":"USD","digits":2,"spark":6}]},
 {"type":"state","span":2,"from":"pr"},
 {"type":"table","span":4,"title":"Readings","from":"readings","columns":[
   {"key":"name"},{"key":"value","label":"Value","align":"right"},
   {"key":"at","label":"Age","format":"age"}]}
]}
data.json: {"state":{"tone":"ok","text":"Running","since":1764590000000},
 "processed":1204,"skipped":3,"failed":0,"balance":1520.4,
 "pr":{"text":"Pull request #42","tone":"run","href":"https://github.com/o/r/pull/42"},
 "readings":[{"name":"feed-a","value":12.5,"at":1764590000000}]}`;
}

// The widget.html rules and the frame API (the lines that the worker prompt used to carry), then the kit.
export function htmlReference(): string {
  return [
    "- widget.html (required, max 1 MB): free HTML/CSS/JS; CDN scripts are fine. It runs in a sandboxed iframe with no access to the console. The frame is sandboxed: localStorage and popups do not work; use choibot.setState for state.",
    "- actions/<name> (optional, executable): same contract; the name follows the widget-id rule; its JSON goes back to the calling widget only (max 1 MB).",
    'In widget.html use the global `choibot`: choibot.data, choibot.history ([{at,data}]), choibot.state, choibot.theme ("light"|"dark"), choibot.size ("box"|"large"), choibot.widgetId; choibot.refresh(args?), choibot.action(name, args?), choibot.ask(text), choibot.service("restart"), choibot.setState(obj), choibot.resize({width, height}) and choibot.setAutoRefresh(seconds|null; min 30) return Promises. choibot.data is null until the first window event "choibot:data" (detail {data, history}): render on that event. "choibot:theme" fires when the theme changes.',
    "choibot:data fires on every new data.json (script-written or agent-written), and the console appends each one to choibot.history as {at: epoch ms, data}. Draw time series from choibot.history; write only the current value to data.json.",
    'choibot.refresh(args?) resolves {mode, data?}. With no refresh script it resolves {mode:"agent"} with no data; the fresh data arrives later as a choibot:data event. choibot.ask(text) and an agent-mode choibot.refresh() first show the user a confirm bar; on Cancel the promise rejects with "cancelled". For agent-mode widgets prefer the console\'s ⟳ button over an in-widget refresh button.',
    'choibot.service("restart") is for a widget with "service" in meta.json: the console shows its bar "Restart <name>?" and restarts the service only when it runs (a stopped or failed service stays down; the person starts it on the Server page). On Cancel the promise rejects with "cancelled". A widget cannot stop or start a service.',
    '- meta.json: "chrome": true (false = no console header; draw your own).',
    "A parts.json in the same folder wins: the console then ignores widget.html.",
    "",
    kitReference(),
  ].join("\n");
}
