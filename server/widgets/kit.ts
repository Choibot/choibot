// server/widgets/kit.ts — the widget kit: the css and the js that the console gives to a widget.html
// whose meta.json has "kit": 1. The text comes only from the console's own files (kit/<version>/ next
// to this module), never from the widget's folder.
import { readFile } from "node:fs/promises";

export type KitVersion = 1;
export type KitSource = { css: string; js: string };
// The names of `window.kit` (kit/1/kit.js; kit.test.ts holds the two together).
export const KIT_NAMES = ["version", "page", "hero", "stats", "area", "bars", "river", "list", "columns", "tabs", "sheet", "empty", "robot", "draw", "el", "number", "percent", "curve"] as const;

// Only the number 1. Any other value of "kit" is no kit: the page stays as it is.
export const kitVersion = (v: unknown): KitVersion | undefined => (v === 1 ? 1 : undefined);

async function read(v: KitVersion): Promise<KitSource> {
  const file = (name: string) => readFile(new URL(`./kit/${v}/${name}`, import.meta.url), "utf8");
  const [css, js] = await Promise.all([file("kit.css"), file("kit.js")]);
  return { css, js };
}

const kept = new Map<KitVersion, Promise<KitSource>>();

// Production: one read for a process. Development: a read on each call, so a change of the files
// shows. A read that fails is not kept: the next call tries again.
export function kitSource(v: KitVersion): Promise<KitSource> {
  if (process.env.NODE_ENV !== "production") return read(v);
  let p = kept.get(v);
  if (!p) {
    p = read(v);
    kept.set(v, p);
    p.catch(() => kept.delete(v));
  }
  return p;
}
