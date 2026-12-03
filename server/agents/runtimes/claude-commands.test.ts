import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildClaudeArgs } from "./claude.js";
import {
  CLAUDE_CNTRL_LINE, CLAUDE_CNTRL_TEXT, CLAUDE_COMMAND_PROMPT, CLAUDE_COMMANDS, CLAUDE_DASH_LINE, CLAUDE_DASH_PROMPT, CLAUDE_LONG_LINE,
  CLAUDE_LONG_TEXT, CLAUDE_TEXT_MAX, CLAUDE_URL_LINE, CLAUDE_URL_PROMPT, CLAUDE_URL_RE, CLAUDE_WORD_LINE, CLAUDE_WORD_PROMPT,
  CLAUDE_WORD_RE, claudePromptProblem, claudeSafeText, claudeStartProblem, claudeTextOk, claudeTextProblem, isClaudeCommand,
} from "./claude-commands.js";

const HELPER = join(import.meta.dirname, "..", "..", "..", "deploy", "choibot-agent-exec");
const helperText = (): string => readFileSync(HELPER, "utf8");

// The words of `readonly CLAUDE_COMMANDS=( … )` in the helper.
function helperCommands(): string[] {
  const m = /^readonly CLAUDE_COMMANDS=\(\n([\s\S]*?)\n\)$/m.exec(helperText());
  if (!m) throw new Error("no CLAUDE_COMMANDS array in the helper");
  return m[1].split(/\s+/).filter(Boolean);
}

// The value of `readonly <name>='<regex>'` in the helper.
function helperRe(name: string): string {
  const m = new RegExp(`^readonly ${name}='([^'\\n]+)'$`, "m").exec(helperText());
  if (!m) throw new Error(`no ${name} in the helper`);
  return m[1];
}

// Words that claude 2.1.332 dispatches as a command and that are not in CLAUDE_COMMANDS (the
// review found them): the form rule refuses each.
const NOT_IN_LIST = ["attach", "logs", "stop", "respawn", "rm", "daemon", "remote", "sync", "bridge", "self-hosted-runner", "self-hosted-agent-proxy"];

describe("the Claude command names: one list for the console and the helper (for the message only)", () => {
  it("is sorted, each name once, each a plain command word, and cannot be changed", () => {
    expect(CLAUDE_COMMANDS.length).toBeGreaterThan(50);
    expect([...CLAUDE_COMMANDS]).toEqual([...new Set(CLAUDE_COMMANDS)].sort());
    for (const c of CLAUDE_COMMANDS) expect(c).toMatch(CLAUDE_WORD_RE);
    for (const c of ["doctor", "install", "update", "upgrade", "mcp", "plugin", "setup-token", "migrate-installer"]) expect(CLAUDE_COMMANDS).toContain(c);
    expect(() => { (CLAUDE_COMMANDS as string[]).push("x"); }).toThrow(TypeError);
  });

  it("the helper's CLAUDE_COMMANDS array holds the same names, in the same order", () => {
    expect(helperCommands()).toEqual([...CLAUDE_COMMANDS]);
  });

  it("isClaudeCommand: the trimmed text equals a name, case as given", () => {
    for (const c of CLAUDE_COMMANDS) {
      for (const p of [c, ` ${c}`, `${c} `, `\t${c}\n`, `\n\n${c}\t \n`]) expect(isClaudeCommand(p), JSON.stringify(p)).toBe(true);
    }
    for (const p of ["doctor please", "Doctor", "DOCTOR", "doctors", "do ctor", "--doctor", "", " ", "mcp add", "run the doctor"]) {
      expect(isClaudeCommand(p), JSON.stringify(p)).toBe(false);
    }
  });
});

describe("the prompt forms: one rule set for the console and the helper", () => {
  it("the helper holds the same two rules (PROMPT_WORD_RE, PROMPT_URL_RE) and the same messages", () => {
    expect(new RegExp(helperRe("PROMPT_WORD_RE")).source).toBe(CLAUDE_WORD_RE.source);
    expect(new RegExp(helperRe("PROMPT_URL_RE")).source).toBe(CLAUDE_URL_RE.source);
    expect(CLAUDE_WORD_RE.source).toBe("^[a-z][a-z0-9-]*$");
    expect(CLAUDE_URL_RE.source).toBe("^[A-Za-z][A-Za-z0-9+.-]*:\\/\\/");
    for (const m of [CLAUDE_COMMAND_PROMPT, CLAUDE_WORD_PROMPT, CLAUDE_URL_PROMPT, CLAUDE_DASH_PROMPT]) expect(helperText()).toContain(`die "$verb: ${m}"`);
  });

  it("none of the 11 dispatch words that the list does not hold is in it (the rule must refuse them)", () => {
    expect(NOT_IN_LIST).toHaveLength(11);
    for (const w of NOT_IN_LIST) expect(CLAUDE_COMMANDS).not.toContain(w);
  });

  it("one plain word: refused, with the name message for a listed name and the form message for any other (also a later command)", () => {
    for (const c of CLAUDE_COMMANDS) {
      for (const p of [c, ` ${c} `, `\t${c}\n`]) expect(claudePromptProblem(p), JSON.stringify(p)).toEqual({ reason: CLAUDE_COMMAND_PROMPT, line: CLAUDE_WORD_LINE });
    }
    for (const p of [...NOT_IN_LIST, "doctors", "hi", "a", "x-1", " fix-it\n"]) {
      expect(claudePromptProblem(p), JSON.stringify(p)).toEqual({ reason: CLAUDE_WORD_PROMPT, line: CLAUDE_WORD_LINE });
    }
    expect(CLAUDE_WORD_LINE).toBe("Write more than one word. One small word can start a Claude command.");
  });

  it("an address of the form scheme:// at the start (after white space): refused", () => {
    for (const p of ["cc://h", " cc://h more words", "cc+unix:///run/x.sock", "\ncc+unix://x", "CC://h", "http://x", "a://", "ssh+git.x-y://h z"]) {
      expect(claudePromptProblem(p), JSON.stringify(p)).toEqual({ reason: CLAUDE_URL_PROMPT, line: CLAUDE_URL_LINE });
    }
  });

  it("a leading hyphen (after white space): refused", () => {
    for (const p of ["-", "--handle-uri", " --ignore-persisted-trust", "-p hi there", "\t--cloud"]) {
      expect(claudePromptProblem(p), JSON.stringify(p)).toEqual({ reason: CLAUDE_DASH_PROMPT, line: CLAUDE_DASH_LINE });
    }
  });

  it("keeps a prompt with more words, a capital letter, an address later in the text, or a hyphen later in the text", () => {
    for (const p of ["doctor please", "Doctor", "Hi", "update the readme", "open cc://h", "1://x", "cc:/h", "fix --handle-uri", "a - b", "hi.", "über", "", "  "]) {
      expect(claudePromptProblem(p), JSON.stringify(p)).toBeNull();
    }
  });
});

// The helper's own text_ok on each text (the helper without its last line, `main "$@"`, sourced in
// one bash; a refusal exits its subshell): 1 = taken, 0 = refused. A text of more than 131071 bytes
// cannot be an argument of exec, so `@long` builds one of 131072 bytes in the shell.
function helperTextOk(texts: string[]): number[] {
  const script = 'source <(sed "\\$d" "$1"); shift; for t in "$@"; do [[ $t == @long ]] && t=$(head -c 131072 /dev/zero | tr "\\0" a); '
    + '(text_ok v w "$t") 2>/dev/null && echo 1 || echo 0; done';
  const out = execFileSync("bash", ["-p", "-c", script, "_", HELPER, ...texts], { env: { PATH: "/usr/bin:/bin" } as Record<string, string> as NodeJS.ProcessEnv, encoding: "utf8" });
  return out.trim().split("\n").map(Number);
}

describe("the text rule: one rule for the console and the helper's text_ok", () => {
  const TEXTS = [
    "plain", "line one\nline two", "a\ttab", "über", "two\u0085words", "a\u009fb", "\u00a0", "😀", "\n\t",
    "a\u0001b", "a\u0007b", "a\bb", "a\u000bb", "a\fb", "a\rb", "crlf\r\n", "\u001b[31mred", "a\u001fb", "a\u007fb",
    "a".repeat(131071), `${"é".repeat(65535)}a`,
  ];

  it("TEXT_MAX is the helper's, and the helper runs under LC_ALL=C", () => {
    expect(CLAUDE_TEXT_MAX).toBe(Number(/^readonly TEXT_MAX=(\d+)$/m.exec(helperText())?.[1]));
    expect(helperText()).toMatch(/^export LC_ALL=C$/m);
  });

  it("claudeTextOk takes the texts that the helper's text_ok takes, and refuses the others", () => {
    const want = [...TEXTS.map((t) => claudeTextOk(t) ? 1 : 0), 0];
    expect(helperTextOk([...TEXTS, "@long"])).toEqual(want);
    // The rule itself: LF, TAB and a C1 character (U+0085: no byte below 0x80) pass; each other C0
    // control character and DEL fail; at most 131071 bytes in UTF-8 ("é" is 2 bytes).
    expect(want).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 0]);
    expect(claudeTextOk("a".repeat(131072))).toBe(false);
    expect(claudeTextOk("é".repeat(65536))).toBe(false);
    expect(claudeTextOk("a\u0000b")).toBe(false);
  });

  it("claudeTextProblem: the reason and the user's line; null for a text of white space only", () => {
    for (const p of ["", "  ", "\n\t "]) expect(claudeTextProblem(p)).toBeNull();
    for (const p of ["fix \u001b[31mthe bug", "two\rwords", "a\u0007 b"]) expect(claudeTextProblem(p), JSON.stringify(p)).toEqual({ reason: CLAUDE_CNTRL_TEXT, line: CLAUDE_CNTRL_LINE });
    expect(claudeTextProblem("é".repeat(65536))).toEqual({ reason: CLAUDE_LONG_TEXT, line: CLAUDE_LONG_LINE });
    expect(claudeTextProblem("fix the bug\n\tnow \u0085")).toBeNull();
    // The reasons are the helper's words (its die lines name the text "prompt" or the option).
    expect(helperText()).toContain('die "$verb: $what holds a control character other than LF and TAB"');
    expect(helperText()).toContain('die "$verb: $what is longer than $TEXT_MAX bytes"');
    expect(CLAUDE_CNTRL_LINE).toBe("Remove the control characters (such as colour codes) from the text. A Claude start cannot take them.");
    expect(CLAUDE_LONG_LINE).toBe("Make the text shorter. A Claude start takes at most 128 KB of text.");
  });

  it("claudeStartProblem: the text rule first, then the forms (the helper's order: text_ok, then not_command)", () => {
    // VT (U+000B) is white space for trim: "doctor\v" is a command name, but its VT fails first.
    expect(claudeStartProblem("doctor\u000b")).toEqual({ reason: CLAUDE_CNTRL_TEXT, line: CLAUDE_CNTRL_LINE });
    expect(claudeStartProblem("-x \u001b")).toEqual({ reason: CLAUDE_CNTRL_TEXT, line: CLAUDE_CNTRL_LINE });
    expect(claudeStartProblem(`-${"a".repeat(131071)}`)).toEqual({ reason: CLAUDE_LONG_TEXT, line: CLAUDE_LONG_LINE });
    expect(claudeStartProblem("doctor")).toEqual({ reason: CLAUDE_COMMAND_PROMPT, line: CLAUDE_WORD_LINE });
    expect(claudeStartProblem("fix the bug")).toBeNull();
    expect(claudeStartProblem("  ")).toBeNull();
  });

  it("claudeSafeText: each refused control character becomes a space; LF, TAB and other text stay", () => {
    expect(claudeSafeText("a\u001b[31mb\u0007c\u007f\r\nd\te\u0085f\u0000g")).toBe("a [31mb c  \nd\te\u0085f g");
    const t = "Rule one\n\tRule two";
    expect(claudeSafeText(t)).toBe(t);
    for (const p of TEXTS.slice(0, 19)) expect(claudeTextOk(claudeSafeText(p)), JSON.stringify(p)).toBe(true);
  });
});

describe("buildClaudeArgs: the prompt, the system prompt and the resume id", () => {
  it("throws the helper's reason for each refused form", () => {
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "doctor" })).toThrow(new Error(CLAUDE_COMMAND_PROMPT));
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "attach" })).toThrow(new Error(CLAUDE_WORD_PROMPT));
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: " cc://h x" })).toThrow(new Error(CLAUDE_URL_PROMPT));
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "--handle-uri" })).toThrow(new Error(CLAUDE_DASH_PROMPT));
  });

  it("throws the text rule's reason for a prompt with a control character or of more than 131071 bytes", () => {
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "fix \u001b[31mthe bug" })).toThrow(new Error(CLAUDE_CNTRL_TEXT));
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "doctor\u000b" })).toThrow(new Error(CLAUDE_CNTRL_TEXT));
    expect(() => buildClaudeArgs({ model: "m" }, { prompt: "é".repeat(65536) })).toThrow(new Error(CLAUDE_LONG_TEXT));
    expect(buildClaudeArgs({}, { prompt: "two\u0085words" }).slice(-2)).toEqual(["--", "two\u0085words"]);
  });

  it("the system prompt (a console-made text) has each refused control character as a space, so a start never fails on it", () => {
    const a = buildClaudeArgs({ systemPrompt: "Rule \u001b[1mone\r\n\tRule\u0007two\u007f" }, { prompt: "go on now" });
    expect(a).toContain("--append-system-prompt=Rule  [1mone \n\tRule two ");
    const word = a.find((w) => w.startsWith("--append-system-prompt="));
    expect(claudeTextOk(word!.slice("--append-system-prompt=".length))).toBe(true);
  });

  it("puts \"--\" just before the prompt, as the last two words", () => {
    const a = buildClaudeArgs({ model: "m", systemPrompt: "s" }, { prompt: "doctor please", resume: "0b5f3c2e-1a2b-4c3d-8e9f-001122334455", settingsPath: "/x/s.json" });
    expect(a.slice(-2)).toEqual(["--", "doctor please"]);
    expect(a.filter((w) => w === "--")).toHaveLength(1);
    expect(buildClaudeArgs({}, { prompt: "Doctor" }).slice(-2)).toEqual(["--", "Doctor"]);
  });

  it("no prompt (empty or white space only): no \"--\" and no prompt word", () => {
    expect(buildClaudeArgs({}, { prompt: "  " })).toEqual(["--dangerously-skip-permissions"]);
    expect(buildClaudeArgs({}, {})).toEqual(["--dangerously-skip-permissions"]);
  });

  it("the system prompt goes in the word of its option, also a text that is a Claude flag name", () => {
    const a = buildClaudeArgs({ systemPrompt: "--handle-uri" }, { prompt: "go on now" });
    expect(a).toContain("--append-system-prompt=--handle-uri");
    expect(a).not.toContain("--handle-uri");
    expect(a).not.toContain("--append-system-prompt");
  });

  it("the resume id goes in the word of its option", () => {
    const a = buildClaudeArgs({}, { resume: "0b5f3c2e-1a2b-4c3d-8e9f-001122334455" });
    expect(a).toContain("--resume=0b5f3c2e-1a2b-4c3d-8e9f-001122334455");
    expect(a).not.toContain("--resume");
  });
});
