// src/lib/consoleFont.ts — the console's two fonts as @font-face rules with data: addresses, so a page
// in a frame has the console's letters with no request from the frame (a ticket's page: QueueRich; a
// widget with the kit: WidgetFrame). Each face is read once from the console's own style sheets; ""
// (the system's fonts) when it cannot be read.
import { geistMono, geistSans } from "../app/fonts";
import { chiefFetch } from "./chief";

export type ConsoleFace = "Console Sans" | "Console Mono";
const FONTS = { "Console Sans": geistSans, "Console Mono": geistMono } as const;

const firstFamily = (list: string): string => (list.split(",")[0] ?? "").trim().replace(/^["']|["']$/g, "");
function fontUrl(family: string): string | null {
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    for (const r of Array.from(rules)) {
      if (!(r instanceof CSSFontFaceRule) || firstFamily(r.style.getPropertyValue("font-family")) !== family) continue;
      const m = /url\(["']?([^"')]+)["']?\)/.exec(r.style.getPropertyValue("src"));
      if (m?.[1]?.startsWith("/") && !m[1].startsWith("//")) return m[1];
    }
  }
  return null;
}
const dataUrl = (b: Blob): Promise<string> => new Promise((resolve, reject) => {
  const fr = new FileReader();
  fr.onload = () => resolve(String(fr.result));
  fr.onerror = () => reject(fr.error);
  fr.readAsDataURL(b);
});
async function loadFace(name: ConsoleFace): Promise<string> {
  const url = fontUrl(firstFamily(FONTS[name].style.fontFamily));
  const res = url ? await chiefFetch(url) : null;
  if (!res?.ok) return "";
  const data = await dataUrl(await res.blob());
  if (!/^data:[\w/+.-]*;base64,[A-Za-z0-9+/=]+$/.test(data)) return "";
  return `@font-face{font-family:"${name}";src:url(${data}) format("woff2");font-weight:100 900;font-display:block}`;
}

const faces = new Map<ConsoleFace, Promise<string>>();
export function consoleFontFace(name: ConsoleFace): Promise<string> {
  let p = faces.get(name);
  if (!p) {
    p = loadFace(name).catch(() => "");
    faces.set(name, p);
  }
  return p;
}
