// server/slack/app.ts — the ChoiBot Slack app as this console knows it: its public Client ID, the
// scopes, the return addresses of its manifest, and where each console returns to.
//
// The Slack app is a public client with PKCE: there is no client secret anywhere. The Client ID is
// public (Slack shows it in each authorize address). With no Client ID the Slack add-on cannot link.
import { behindChoiBotDoor } from "../frontproxy.js";
import { CLIENT_ID_RE, RETURN_PATH, SLACK_RETURN_PAGE } from "./manifest.js";

export { RETURN_PATH, SLACK_RETURN_PAGE };

type Env = Record<string, string | undefined>;

// The Client ID of the ChoiBot Slack app ("Basic Information › App Credentials"): a public value.
// CHOIBOT_SLACK_CLIENT_ID replaces it (tests, a test instance); an empty value there turns
// ChoiBot's app off (only the own app is offered).
export const SLACK_CLIENT_ID = "12852447783428.12850638299761";
// User scopes only: read and change the person's own to-dos. No bot scope, no :history scope.
export const SLACK_USER_SCOPES = ["todos:read", "todos:write"] as const;
// The local port of the manifest's two local return addresses (localhost and 127.0.0.1).
export const SLACK_LOCAL_PORT = 3100;

export type SlackConfig = {
  clientId: string;
  // The Slack server: https://slack.com, or a made-up Slack server of a test (CHOIBOT_SLACK_API).
  base: string;
  returnPage: string;
  localPort: number;
};

export function slackConfig(env: Env): SlackConfig {
  const clientId = (env.CHOIBOT_SLACK_CLIENT_ID ?? SLACK_CLIENT_ID).trim();
  const base = (env.CHOIBOT_SLACK_API ?? "https://slack.com").replace(/\/+$/, "");
  const port = Number(env.CHOIBOT_SLACK_LOCAL_PORT ?? SLACK_LOCAL_PORT);
  return {
    clientId: CLIENT_ID_RE.test(clientId) ? clientId : "",
    base,
    returnPage: env.CHOIBOT_SLACK_RETURN_PAGE ?? SLACK_RETURN_PAGE,
    localPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : SLACK_LOCAL_PORT,
  };
}

// How a link comes back to this console.
// - local: the browser is on localhost or 127.0.0.1 at the manifest's port: Slack returns there.
// - hosted: the console is behind the ChoiBot door as s<20 hex>.<base>: Slack returns to the page
//   https://<base>/slack/return, which sends the browser on to this console (the state names it).
// - copy: any other address (an own server, another local port). Slack returns to the same page,
//   which only shows the code; the person copies it into Settings › Slack.
// - own: the person's own Slack app returns straight to this console (manifest.ts ownReturn).
export type ReturnKind = "local" | "hosted" | "copy" | "own";
export type ReturnTarget = { kind: ReturnKind; redirectUri: string; statePrefix: string };

const HOSTED_LABEL_RE = /^https:\/\/(s[0-9a-f]{20})\.([a-z0-9.-]+)$/;

// `host`: the Host header of the press (the host guard of a local edition already checked it).
// `copy`: the person asked for the copy step (the text button of the waiting line).
export function returnTarget(cfg: SlackConfig, env: Env, host: string | undefined, copy = false): ReturnTarget {
  const copyTarget: ReturnTarget = { kind: "copy", redirectUri: cfg.returnPage, statePrefix: "p." };
  if (copy) return copyTarget;
  if (behindChoiBotDoor(env)) {
    const m = HOSTED_LABEL_RE.exec(env.CHIEF_CONSOLE_URL ?? "");
    return m ? { kind: "hosted", redirectUri: `https://${m[2]}${RETURN_PATH}`, statePrefix: `${m[1]}.` } : copyTarget;
  }
  const h = (host ?? "").toLowerCase();
  if (h === `localhost:${cfg.localPort}` || h === `127.0.0.1:${cfg.localPort}`) {
    return { kind: "local", redirectUri: `http://${h}${RETURN_PATH}`, statePrefix: "" };
  }
  return copyTarget;
}

export function authorizeUrl(cfg: SlackConfig, o: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
  const q = new URLSearchParams({
    client_id: o.clientId,
    user_scope: SLACK_USER_SCOPES.join(","),
    redirect_uri: o.redirectUri,
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
  });
  return `${cfg.base}/oauth/v2/authorize?${q.toString()}`;
}
