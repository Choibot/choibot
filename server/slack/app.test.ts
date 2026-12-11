// server/slack/app.test.ts — ChoiBot's Slack app as the console knows it: the config, where a link
// returns to, and the authorize address (PKCE, user scopes, no client secret).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authorizeUrl, returnTarget, SLACK_CLIENT_ID, SLACK_LOCAL_PORT, SLACK_USER_SCOPES, slackConfig } from "./app.js";
import { SLACK_RETURN_PAGE } from "./manifest.js";

// Valid settings of the ChoiBot door (frontproxy.ts readProxySettings).
const DOOR = {
  CONSOLE_PROXY_FROM: "10.0.0.2", CONSOLE_PROXY_NETWORK: "10.0.0.0/16", CONSOLE_PROXY_PORT: "3443",
  CONSOLE_PROXY_TOKEN_SHA256: createHash("sha256").update("t".repeat(43), "utf8").digest("hex"), CONSOLE_PROXY_TLS_DIR: "/srv/x/proxy-tls",
};
const LABEL = "s0123456789abcdef0123";

describe("slackConfig", () => {
  it("has the built-in Client ID, slack.com and the page of choibot.com by default", () => {
    expect(slackConfig({})).toEqual({ clientId: SLACK_CLIENT_ID, base: "https://slack.com", returnPage: SLACK_RETURN_PAGE, localPort: SLACK_LOCAL_PORT });
    expect(SLACK_CLIENT_ID).toMatch(/^\d+\.\d+$/);
    expect(SLACK_LOCAL_PORT).toBe(3100);
  });
  it("takes the Client ID of the env in place of the built-in one", () => {
    expect(slackConfig({ CHOIBOT_SLACK_CLIENT_ID: "1111.2222" }).clientId).toBe("1111.2222");
    expect(slackConfig({ CHOIBOT_SLACK_CLIENT_ID: "  1111.2222\n" }).clientId).toBe("1111.2222");
  });
  it("an empty env value turns ChoiBot's app off", () => {
    expect(slackConfig({ CHOIBOT_SLACK_CLIENT_ID: "" }).clientId).toBe("");
    expect(slackConfig({ CHOIBOT_SLACK_CLIENT_ID: "   " }).clientId).toBe("");
  });
  it("a value that is not a Client ID gives no Client ID (never the built-in one)", () => {
    for (const v of ["0123456789abcdef0123456789abcdef", "abc", "1.2.3", "xoxp-test-1"]) {
      expect(slackConfig({ CHOIBOT_SLACK_CLIENT_ID: v }).clientId, v).toBe("");
    }
  });
  it("takes the Slack server, the return page and the local port of the env", () => {
    const c = slackConfig({ CHOIBOT_SLACK_API: "http://127.0.0.1:4555//", CHOIBOT_SLACK_RETURN_PAGE: "https://test.example.com/slack/return", CHOIBOT_SLACK_LOCAL_PORT: "4000" });
    expect(c).toMatchObject({ base: "http://127.0.0.1:4555", returnPage: "https://test.example.com/slack/return", localPort: 4000 });
    for (const p of ["0", "abc", "70000", "3.5", "-1"]) expect(slackConfig({ CHOIBOT_SLACK_LOCAL_PORT: p }).localPort, p).toBe(3100);
  });
});

describe("returnTarget", () => {
  const cfg = slackConfig({});
  it("local: the browser is on localhost or 127.0.0.1 at the manifest's port", () => {
    expect(returnTarget(cfg, {}, "localhost:3100")).toEqual({ kind: "local", redirectUri: "http://localhost:3100/slack/return", statePrefix: "" });
    expect(returnTarget(cfg, {}, "127.0.0.1:3100")).toEqual({ kind: "local", redirectUri: "http://127.0.0.1:3100/slack/return", statePrefix: "" });
    expect(returnTarget(cfg, {}, "LocalHost:3100")).toEqual({ kind: "local", redirectUri: "http://localhost:3100/slack/return", statePrefix: "" });
  });
  it("copy: another port, another host, no host, or the copy step", () => {
    const copy = { kind: "copy", redirectUri: SLACK_RETURN_PAGE, statePrefix: "p." };
    for (const h of ["localhost:3000", "127.0.0.1:80", "box.example.com", "box.example.com:3100", "10.0.0.5:3100", undefined]) {
      expect(returnTarget(cfg, {}, h), String(h)).toEqual(copy);
    }
    expect(returnTarget(cfg, {}, "localhost:3100", true)).toEqual(copy);
    expect(returnTarget({ ...cfg, returnPage: "https://test.example.com/r" }, {}, undefined)).toEqual({ ...copy, redirectUri: "https://test.example.com/r" });
  });
  it("hosted: behind the ChoiBot door, the page of the base sends the browser on (the state names the console)", () => {
    const env = { ...DOOR, CHIEF_CONSOLE_URL: `https://${LABEL}.choibot.com` };
    const hosted = { kind: "hosted", redirectUri: "https://choibot.com/slack/return", statePrefix: `${LABEL}.` };
    expect(returnTarget(cfg, env, `${LABEL}.choibot.com`)).toEqual(hosted);
    // The Host header does not change it.
    expect(returnTarget(cfg, env, "localhost:3100")).toEqual(hosted);
    // The copy step still is the copy step.
    expect(returnTarget(cfg, env, undefined, true)).toMatchObject({ kind: "copy", statePrefix: "p." });
  });
  it("behind the door with a label that is not s<20 hex: the copy step", () => {
    expect(returnTarget(cfg, { ...DOOR, CHIEF_CONSOLE_URL: "https://box.choibot.com" }, "localhost:3100")).toMatchObject({ kind: "copy", statePrefix: "p." });
  });
  it("a console address with no door settings is not hosted", () => {
    expect(returnTarget(cfg, { CHIEF_CONSOLE_URL: `https://${LABEL}.choibot.com` }, "localhost:3100")).toMatchObject({ kind: "local" });
  });
});

describe("authorizeUrl", () => {
  const cfg = slackConfig({ CHOIBOT_SLACK_API: "http://127.0.0.1:4555" });
  const url = new URL(authorizeUrl(cfg, { clientId: "1111.2222", redirectUri: "http://localhost:3100/slack/return", state: "st-1", challenge: "ch-1" }));

  it("goes to the authorize page of the Slack server", () => {
    expect(`${url.origin}${url.pathname}`).toBe("http://127.0.0.1:4555/oauth/v2/authorize");
  });
  it("holds the Client ID, the user scopes, the PKCE challenge (S256), the state and the return address", () => {
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "1111.2222", user_scope: "todos:read,todos:write", redirect_uri: "http://localhost:3100/slack/return",
      state: "st-1", code_challenge: "ch-1", code_challenge_method: "S256",
    });
    expect(SLACK_USER_SCOPES).toEqual(["todos:read", "todos:write"]);
  });
  it("holds no client secret and no bot scope", () => {
    expect(url.searchParams.has("client_secret")).toBe(false);
    expect(url.searchParams.has("scope")).toBe(false);
    expect(url.search).not.toMatch(/[?&]scope=/);
    expect(url.search).not.toContain("secret");
  });
});
