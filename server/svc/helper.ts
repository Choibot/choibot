// server/svc/helper.ts — the console's calls of the helper for the services, with strong
// protection: the version of the helper's svc-run verb, and the stream of a folder that the
// helper reads as the agents' account (svc-pack). The unit of a service runs the helper by
// itself (units.ts); nothing here starts a program.
import { spawn, type ChildProcessByStdio } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { firstLine } from "./control.js";
import { SVC_RUN_VERSION } from "./rules.mjs";
import type { StrongRun } from "./units.js";

export type SvcHelper = {
  /** The version of the helper's svc-run verb; null: the helper is older than the services, or it gave no plain answer. */
  version(): Promise<number | null>;
  /** The "svcpack 1" stream of a folder of the agents. It ends only after the helper ended well. */
  pack(dir: string): Readable;
};

export type SvcHelperVerb = "svc-run" | "svc-pack" | "svc-stop";

const PACK_MS = 120_000;
const VERSION_MS = 10_000;
const STDERR_MAX = 4096;
const PACK_FAILED = "copy: the folder could not be read";
const PACK_SLOW = "copy: reading the folder took too long";

/** The call of a helper verb as the agents' account. */
export function svcHelperArgv(x: StrongRun, verb: SvcHelperVerb, rest: string[] = []): string[] {
  return [x.sudo, "-n", "-u", `#${x.uid}`, x.helper, verb, ...rest];
}

/**
 * `env` is the env of the calls (the caller gives the keys that sudo keeps; the helper sets the
 * PATH and the HOME of the agents' account itself). The two times are for tests.
 */
export function makeSvcHelper(x: StrongRun, o: { env?: Record<string, string>; packMs?: number; versionMs?: number } = {}): SvcHelper {
  const env = { ...(o.env ?? {}) };
  const packMs = o.packMs ?? PACK_MS;
  const versionMs = o.versionMs ?? VERSION_MS;
  const start = (verb: SvcHelperVerb, rest: string[]): ChildProcessByStdio<null, Readable, Readable> => {
    const argv = svcHelperArgv(x, verb, rest);
    return spawn(argv[0], argv.slice(1), { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
  };

  return {
    // 1 only for exit 0 with exactly "svc-run 1". An unknown verb (an old helper), any other
    // text, another exit code, a failed call and a call that takes too long are all "no version".
    version: () => new Promise((resolve) => {
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = start("svc-run", ["--version"]);
      } catch {
        resolve(null);
        return;
      }
      let out = "";
      let done = false;
      const finish = (v: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(null);
      }, versionMs);
      child.stdout.on("data", (b: Buffer) => { if (out.length < 256) out += b.toString("utf8"); });
      child.stderr.resume();
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code === 0 && out.trim() === `svc-run ${SVC_RUN_VERSION}` ? SVC_RUN_VERSION : null));
    }),

    pack: (dir) => {
      const out = new PassThrough();
      // The error of this stream is for its reader. With no reader yet (the helper can fail before
      // one listens) it must not end the console: a later reader still gets it.
      out.on("error", () => {});
      let child: ChildProcessByStdio<null, Readable, Readable>;
      try {
        child = start("svc-pack", [dir]);
      } catch {
        out.destroy(new Error(PACK_FAILED));
        return out;
      }
      let err = "";
      let done = false;
      const stop = (): void => {
        child.stdout.unpipe(out);
        child.stdout.resume();
        child.kill("SIGKILL");
      };
      // The one end of the stream: a clean end only for exit 0, so a reader never takes a part of
      // a folder for the whole of it.
      const finish = (e: Error | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (e) out.destroy(e);
        else out.end();
      };
      const timer = setTimeout(() => {
        stop();
        finish(new Error(PACK_SLOW));
      }, packMs);
      child.stderr.on("data", (b: Buffer) => { if (err.length < STDERR_MAX) err += b.toString("utf8"); });
      child.stdout.pipe(out, { end: false });
      child.on("error", () => finish(new Error(PACK_FAILED)));
      child.on("close", (code) => finish(code === 0 ? null : new Error(firstLine(err) || PACK_FAILED)));
      // The reader went away before the end: the helper stops.
      out.on("close", () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stop();
      });
      return out;
    },
  };
}
