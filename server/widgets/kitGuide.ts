// server/widgets/kitGuide.ts — what `widget html` says about the kit (kit/1): how to make a page that
// looks good, the parts, the places for an agent's own look, and one whole page to start from.
// kitGuide.test.ts runs that page and checks each name against the kit.

// data.json and widget.html of the example. The data is real JSON, so the test can use it.
export const KIT_EXAMPLE_DATA = `{"days":[{"day":"2 Dec","orders":31,"paid":24}],
 "steps":{"week":[{"label":"Visits","value":2310},{"label":"Baskets","value":640},{"label":"Orders","value":282}],
  "month":[{"label":"Visits","value":9120},{"label":"Baskets","value":2480},{"label":"Orders","value":1112}]},
 "shops":{"week":[{"label":"Lisbon","value":163},{"label":"Porto","value":119}],
  "month":[{"label":"Lisbon","value":640},{"label":"Porto","value":472}]},
 "hours":[0,0,0,0,0,1,2,6,9,12,14,18,22,17,12,10,11,16,24,21,13,7,3,1]}`;

export const KIT_EXAMPLE_PAGE = `<!doctype html>
<style>
  :root { --k-accent: #ffb84d; }
  :root[data-theme="light"] { --k-accent: #8a5200; }
</style>
<script>
const { hero, area, tabs, sheet, river, columns, list, draw, el } = kit;
const sum = (rows) => rows.reduce((n, row) => n + row.orders, 0);

kit.page(({ data, size, view }) => {
  const n = view.range === "week" ? 7 : 30;
  const orders = sum(data.days.slice(-n)), before = sum(data.days.slice(-2 * n, -n));
  const number = hero({
    label: size === "box" ? "Last 7 days" : "", value: orders,
    change: before ? { value: Math.round((orders / before - 1) * 100), label: "on the " + view.range + " before" } : null,
  });
  const chart = area({
    name: "Orders", second: "Paid", lit: n,
    points: data.days.slice(-30).map((d) => ({ label: d.day, value: d.orders, second: d.paid })),
  });
  if (size === "box") return [number, chart];

  const most = Math.max(...data.hours, 1);
  const clock = draw({ height: 120, label: "Orders by hour of the day" }, ({ add, width, color }) => {
    data.hours.forEach((v, i) => {
      const x = (i + 0.5) * (width / 24);
      add("circle", { cx: x, cy: 46, r: 2 + (v / most) * Math.min(14, width / 48), fill: color.accent, opacity: 0.25 + 0.75 * (v / most) });
      if (i % 6 === 0) add("text", { x, y: 112, "text-anchor": "middle" }, i + " h");
    });
  });
  return [
    number,
    tabs({ name: "range", options: [{ value: "week", label: "7 days" }, { value: "month", label: "30 days" }] }),
    chart,
    sheet(
      river({ label: "From visit to order", steps: data.steps[view.range] }),
      columns(list({ title: "Shops", rows: data.shops[view.range] }), [el("h2", {}, "Hour of the day"), clock]),
    ),
  ];
}, { view: { range: "week" }, empty: { say: "The first order wakes the robot." } });
</script>`;

export function kitReference(): string {
  return `THE KIT: "kit": 1 in meta.json. Use it for each page that a person will look at.
The console puts its font, a look for dark and light and the global \`kit\` into the frame. The page
then fills the whole page area, to its edges. The kit is a base, not a cage: change what you want.

How to make it look good
1. Choose the one number that matters. It is the hero: the largest thing, shown one time.
2. Choose the form from the data. Time: area, or bars for up to 16 points. Steps: river. Names with
   counts: list. Two to four small numbers: stats. All else: your own drawing.
3. Say each thing one time. The console writes the widget's title and the age of its data over the
   page: no title, no label and no line that repeats them, no sentence that the picture says.
4. No small print: 13 px or more. No card in a card, no frame round each part: room separates them.
5. One accent, for the chosen data. Green and red are only for a change.
6. The box (260 x 180) holds the number and one chart. The page must work at 1280 and at 390 px.
7. Dark and light, and the state with no data: look at each.
8. The kit moves one time at the first drawing, then only for a new value. Add no loop.

The page
kit.page(fn, {view?, empty?: {label?, say}, into?})  Draws, and draws again on new data, on a new
  theme and when \`size\` changes ("box" or "large"). fn({data, history, state, size, theme, view})
  returns a list of parts. With no data.json the kit draws \`empty\` (the robot sleeps). view: the
  first choice of each switch, by its name; a page with tabs must have it. into: an element of your
  page, when the parts are only one area of it. One call for a page: a second one replaces the first.
  The result is a function that draws again.

The parts. Text goes in as text, never as html. A value that is not a number shows as "–".
"format" is your own function from a number to a text ((v) => "€" + kit.number(v)).
kit.hero({label?, value, change?, note?, format?, robot?})  label: only what the title does not say.
  change: percent as a number, or {value, label, good: "up"|"down"} ("down": less is better).
  note: the words under the number when there is no change.label.
  robot: false = no robot.
kit.area({name, points: [{label, value, second?}], second?, lit?, height?, format?})  second: the name
  of the second value. lit: how many of the last points are the chosen ones.
kit.bars({...the same, with no second})  Both have a tooltip for the pointer, the finger and the keys.
kit.tabs({name, options: [{value, label}]})  A switch; the choice is view[name]. It changes the view
  of the page and calls nothing.
kit.sheet(...parts)  The layer that comes over the chart. Put the details in it; one is enough.
kit.columns(...parts)  Side by side; one column on a phone. A list [a, b] goes in one column.
kit.river({label, steps: [{label, value}], format?})  The numbers of each step are counts, not shares.
kit.list({title, rows: [{label, value}], max?, format?})  Shows 8 rows, then "12 more".
kit.stats([{label, value, change?, note?, format?}])
kit.empty({label?, say})  Return it when data.json is there but holds nothing yet.
kit.robot({asleep?})  The hero brings one; use this only for a place of your own.
kit.number(v, {short?, digits?})  12,345 or 0.0042; with short: 1e6 also 1.2M.  kit.percent(part, whole)  25%
The kit has no button that runs something. For a button, a form or a state that a person changes,
make a second widget from parts (\`widget parts\`): the console asks the person before each run.

Your own look: three places
1. Variables. Set them in your <style>, for both themes. The tones of the accent and of the large
   number follow.
   :root { --k-accent: #7fd1ff; --k-bg: #071018; --k-sheet: #0d1a24; --k-radius: 8px; }
   :root[data-theme="light"] { --k-accent: #005f94; --k-bg: #eef4f8; --k-sheet: #fff; }
   Also --k-ink (text), --k-ink-1 and --k-ink-2 (softer text), --k-line and --k-font. In light, the
   accent must be dark enough to read on white.
   Each rule of your <style> wins over the kit's: .k-full .k-number { font-size: 160px; } is enough
   (.k-full is the page, .k-box is the box).
2. Your own drawing. kit.draw({height, label}, ({svg, width, height, x, y, color, theme, add}) => {...})
   gives an empty svg at its real size and runs again on a new size. add(tag, attributes, text?) puts
   in a shape. x(i, n) and y(value, max) are scales. color: accent, ink, soft, line, good, bad, bg.
   kit.curve([[x, y], ...]) is the path of a smooth line.
3. Your own html. Put any element between the parts: kit.el("p", {class: "note"}, "Text"), or one from
   document.createElement. Your own <style>, html and script work as in a page with no kit.
In a frame with the kit, scripts, styles and fonts come inline or from cdn.jsdelivr.net,
cdnjs.cloudflare.com, unpkg.com and Google Fonts; images only as data:; no fetch. Data comes from
data.json.

The last step
widget look <id> makes pictures of the box and of the page at 1280 and 390 px, dark and light, and
names the faults that it finds. Open each picture, repair what you see, run it again, and only then
say that it is done. Where the machine has no Chromium, it says so and names the faults of the files;
the kit also looks at the page when a person opens it, and the next run names what it found.

A whole page to start from. Change the number, the forms and the accent to your data.
meta.json: {"title":"Orders","kit":1,"autoRefresh":300}
data.json (60 days; one shown):
${KIT_EXAMPLE_DATA}
widget.html:
${KIT_EXAMPLE_PAGE}`;
}
