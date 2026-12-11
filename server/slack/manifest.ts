// server/slack/manifest.ts — the person's own Slack app: the check of its Client ID, its return
// address, and the manifest that Settings › Add-ons › Slack shows to copy. No import: the browser
// uses this file too.
//
// The return address (Slack's rule: "The redirect_uri must use HTTPS", docs.slack.dev
// installing-with-oauth; a PKCE app may return to http://localhost, docs.slack.dev using-pkce):
// - https://<this console's address>/slack/return, and http on localhost or 127.0.0.1 at any port:
//   Slack returns straight to this console.
// - any other http address: Slack does not take it. The return goes to the page of choibot.com,
//   which shows the code to copy (it sends the browser nowhere).

// The Client ID of a Slack app is two runs of digits with a point between them.
export const CLIENT_ID_RE = /^[0-9]{1,20}\.[0-9]{1,20}$/;
export const NOT_CLIENT_ID = "This is not a Client ID. Do not paste the Client Secret.";
export const SLACK_RETURN_PAGE = "https://choibot.com/slack/return";
export const RETURN_PATH = "/slack/return";
export const APP_DESCRIPTION = "Sends your new Slack to-dos to ChoiBot. You confirm each task there.";

export type OwnReturn = { direct: boolean; redirectUri: string };

// The text of the copy step: the page of choibot.com shows Slack's code and the state as one string,
// "<code>~<state>". Neither part holds a "~". The parts are checked
// by the console's server (link.ts); a text with no "~" gives the code alone, with no state.
export const COPY_SEP = "~";
export function splitCopied(text: string): { code: string; state?: string } {
  const t = text.trim();
  const at = t.lastIndexOf(COPY_SEP);
  return at < 0 ? { code: t } : { code: t.slice(0, at), state: t.slice(at + 1) };
}

// `origin`: the address of the console as the browser has it (location.origin). Null when it is
// not an address of a page (another scheme, a path, a user part).
export function ownReturn(origin: string, page: string = SLACK_RETURN_PAGE): OwnReturn | null {
  let u: URL;
  try { u = new URL(origin); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  const direct = u.protocol === "https:" || u.hostname === "localhost" || u.hostname === "127.0.0.1";
  return { direct, redirectUri: direct ? `${u.origin}${RETURN_PATH}` : page };
}

// The manifest for "Create New App › From a manifest" at api.slack.com/apps: user scopes only (no
// bot), PKCE on, no token rotation, one return address.
export function ownManifest(redirectUri: string): string {
  return [
    "display_information:",
    "  name: ChoiBot",
    `  description: ${APP_DESCRIPTION}`,
    "oauth_config:",
    "  redirect_urls:",
    `    - ${redirectUri}`,
    "  scopes:",
    "    user:",
    "      - todos:read",
    "      - todos:write",
    "  pkce_enabled: true",
    "settings:",
    "  org_deploy_enabled: false",
    "  socket_mode_enabled: false",
    "  token_rotation_enabled: false",
    "",
  ].join("\n");
}
