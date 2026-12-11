// src/lib/newTab.ts — the one way the console opens untrusted content in a tab of its own: a
// ticket's page (/page-tab/<key>, server/chief/queue/pageTab.ts) and a site's copy
// (/site-preview/<key>/ with a tab key, server/sites/previewRoutes.ts).
//
// The tab opens empty in the press itself (a browser blocks a tab that opens after a wait, Safari
// first of all), and the caller sees a blocked tab (null). Its opener is cut at once: the page in it
// gets window.opener null and no handle on the console. When the console has the key, the empty tab
// goes to the page with a link of its own marked noreferrer: the page is told nothing of the
// console's address. Then the console lets go of the tab. Only the console's own addresses: a path
// that starts with one "/", and whose full address has the console's origin (a URL parser drops a
// tab or a line end, so "/\t/example.com" is "//example.com").
const OWN_PATH = /^\/(?![/\\])/;

function ownAddress(url: string, here: Pick<Location, "href" | "origin">): string | null {
  if (!OWN_PATH.test(url)) return null;
  try {
    const full = new URL(url, here.href);
    return full.origin === here.origin ? full.href : null;
  } catch {
    return null;
  }
}

export type NewTab = {
  /** Sends the tab to `url`; false (and the tab closes) for an address that is not the console's own. */
  go: (url: string) => boolean;
  /** Closes the empty tab: the console had no key for it. */
  close: () => void;
};

type TabWindow = Pick<Window, "opener" | "closed" | "document" | "close">;

/** Opens an empty tab in the press; null when the browser blocks it. */
export function startNewTab(win: Pick<Window, "open" | "location"> = window): NewTab | null {
  let tab: TabWindow | null;
  try {
    tab = win.open("about:blank", "_blank") as TabWindow | null;
  } catch {
    tab = null;
  }
  if (!tab) return null;
  try {
    tab.opener = null;
  } catch {
    // A browser that does not let the console cut it: the tab is not used.
    tab.close();
    return null;
  }
  const close = () => {
    const t = tab;
    tab = null;
    try { t?.close(); } catch { /* the tab is gone */ }
  };
  return {
    go(url) {
      const t = tab;
      const href = ownAddress(url, win.location);
      if (!t || t.closed || href === null) { close(); return false; }
      tab = null;
      try {
        const doc = t.document;
        const a = doc.createElement("a");
        a.href = href;
        a.rel = "noopener noreferrer";
        (doc.body ?? doc.documentElement).appendChild(a);
        a.click();
        return true;
      } catch {
        try { t.close(); } catch { /* the tab is gone */ }
        return false;
      }
    },
    close,
  };
}

/** The words of a tab that the browser blocked. */
export const TAB_BLOCKED = "The browser blocked the new tab. Allow pop-ups for this console, then try again.";
