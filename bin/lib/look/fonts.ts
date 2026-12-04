// bin/lib/look/fonts.ts — stands in for src/app/fonts.ts in the page of `widget look`: the same two fonts
// with the same exports, but with no next/font (its loader is a part of the console's build). look.ts
// serves the two files and the rules (FONT_CSS).
const face = (name: string, variable: string) => ({ variable, className: variable, style: { fontFamily: `"${name}"` } });

export const geistSans = face("Look Sans", "look-sans");
export const geistMono = face("Look Mono", "look-mono");

const rule = (name: string, cls: string, key: string, file: string) =>
  `@font-face{font-family:"${name}";src:url("/${file}") format("woff2");font-weight:100 900;font-display:block}.${cls}{${key}:"${name}"}`;
export const FONT_FILES = ["Geist-Variable.woff2", "GeistMono-Variable.woff2"] as const;
export const FONT_CSS = rule("Look Sans", "look-sans", "--font-geist", FONT_FILES[0]) + rule("Look Mono", "look-mono", "--font-geist-mono", FONT_FILES[1]);
