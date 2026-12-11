// server/slack/link.ts — "Connect Slack": OAuth v2 with PKCE (S256) and no client secret.
//
// A press (USER only) makes a verifier (32 random bytes) and a state (32 random bytes, with the
// prefix of its return kind, app.ts). Both stay in this process's memory: ONE start at a time, for
// 10 minutes, one use; a new press replaces it. The return (the page /slack/return, or the text that
// the person copies from the page of choibot.com: the code and the state in one string) gives the
// code and the state back; the state must be the same (a constant-time compare), then the code and
// the verifier go to oauth.v2.access. The code is useless without the verifier, which never leaves
// this process. A return with no state or with another state ends nothing: the start stays.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { authorizeUrl, returnTarget, SLACK_USER_SCOPES, type ReturnKind, type ReturnTarget, type SlackConfig } from "./app.js";
import { ownReturn } from "./manifest.js";
import { SlackError, type SlackApi } from "./api.js";
import { LINES, linkErrorLine } from "./lines.js";
import type { SlackStore } from "./store.js";

type Env = Record<string, string | undefined>;
type Pending = { state: string; verifier: string; redirectUri: string; kind: ReturnKind; clientId: string; own: boolean; at: number };

export const START_LIFE_MS = 10 * 60_000;
const CODE_RE = /^[A-Za-z0-9._-]{1,256}$/;
const ERROR_RE = /^[a-z_]{1,64}$/;

const b64url = (b: Buffer): string => b.toString("base64url");

export type FinishInput = { code?: string; state?: string; error?: string };
export type FinishResult = { ok: true; workspace: string } | { ok: false; error: string };
export type StartInput = { host: string | undefined; copy: boolean; origin?: string };
export type StartResult = { ok: true; url: string; kind: ReturnKind } | { ok: false; error: string };

export class SlackLinker {
  private pending: Pending | null = null;
  private readonly now: () => number;

  constructor(private readonly d: { cfg: SlackConfig; env: Env; api: SlackApi; store: SlackStore; now?: () => number; random?: (n: number) => Buffer }) {
    this.now = d.now ?? Date.now;
  }

  private bytes(n: number): Buffer { return (this.d.random ?? randomBytes)(n); }

  // The waiting start, as the Add-on shows it (never the state or the verifier).
  waiting(): { kind: ReturnKind; at: number } | null {
    const p = this.live();
    return p ? { kind: p.kind, at: p.at } : null;
  }

  private live(): Pending | null {
    if (this.pending && this.now() - this.pending.at > START_LIFE_MS) this.pending = null;
    return this.pending;
  }

  // A new start: the address of Slack's page for the browser. With the person's own app (slack.json
  // `app`), its Client ID and its one return address (the browser's origin, manifest.ts); else
  // ChoiBot's app and its return (app.ts returnTarget).
  async start(o: StartInput): Promise<StartResult> {
    const own = (await this.d.store.read()).app?.clientId;
    let t: ReturnTarget;
    let clientId: string;
    if (own) {
      const r = ownReturn(o.origin ?? "", this.d.cfg.returnPage);
      if (!r) return { ok: false, error: LINES.appRefused };
      t = r.direct ? { kind: "own", redirectUri: r.redirectUri, statePrefix: "" } : { kind: "copy", redirectUri: r.redirectUri, statePrefix: "p." };
      clientId = own;
    } else if (this.d.cfg.clientId) {
      t = returnTarget(this.d.cfg, this.d.env, o.host, o.copy);
      clientId = this.d.cfg.clientId;
    } else {
      return { ok: false, error: LINES.noApp };
    }
    const verifier = b64url(this.bytes(32));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const state = `${t.statePrefix}${b64url(this.bytes(32))}`;
    this.pending = { state, verifier, redirectUri: t.redirectUri, kind: t.kind, clientId, own: !!own, at: this.now() };
    return { ok: true, url: authorizeUrl(this.d.cfg, { clientId, redirectUri: t.redirectUri, state, challenge }), kind: t.kind };
  }

  cancel(): void { this.pending = null; }

  // The return: a code (or Slack's error) with the start's state, for each kind (the copy step too).
  // With no state or another state, nothing happens: the start stays for the right return. With
  // the right state, one use: the start is gone after this call, whatever its end.
  async finish(input: FinishInput): Promise<FinishResult> {
    const p = this.live();
    if (!p) return { ok: false, error: LINES.old };
    const state = typeof input.state === "string" ? input.state.trim() : "";
    if (!state) return { ok: false, error: p.kind === "copy" ? LINES.wholeCode : LINES.old };
    if (!sameText(state, p.state)) return { ok: false, error: LINES.old };
    this.pending = null;
    if (typeof input.error === "string" && input.error !== "") return { ok: false, error: linkErrorLine(ERROR_RE.test(input.error) ? input.error : "access_denied", p.own) };
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!CODE_RE.test(code)) return { ok: false, error: LINES.badCode };
    let a;
    try {
      a = await this.d.api.exchange({ clientId: p.clientId, code, verifier: p.verifier, redirectUri: p.redirectUri });
    } catch (e) {
      return { ok: false, error: linkErrorLine(e instanceof SlackError ? e.error : "network", p.own) };
    }
    const scopes = new Set(a.scope.split(",").map((s) => s.trim()));
    if (!SLACK_USER_SCOPES.every((s) => scopes.has(s))) return { ok: false, error: LINES.scope };
    const at = this.now();
    await this.d.store.update((d) => {
      // A new workspace or person: the to-dos of the old link are not this link's.
      if (d.link && (d.link.team.id !== a.team.id || d.link.userId !== a.userId)) { d.todos = []; d.seen = []; }
      d.link = {
        team: a.team, userId: a.userId, access: a.access, linkedAt: at, clientId: p.clientId,
        ...(a.refresh ? { refresh: a.refresh } : {}),
        ...(a.expiresIn ? { expiresAt: at + a.expiresIn * 1000 } : {}),
      };
      d.on = true;
      d.mark = Math.floor(at / 1000);
      d.seen = [];
      delete d.problem;
    }, at);
    return { ok: true, workspace: a.team.name };
  }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
