// server/secrets/rules.test.ts — the rules of a secret's name, value and note.
import { describe, expect, it } from "vitest";
import { AGENT_ENV_ALLOW, NEVER_PASS } from "../../bin/lib/agent-env.mjs";
import { REFUSED_ENV_KEYS, REFUSED_ENV_PREFIXES } from "../svc/rules.mjs";
import { SECRET_ERR, SECRET_LIMITS, SECRET_NAME_RE, nameProblem, noteHasValue, noteProblem, valueProblem } from "./rules.js";

const TEST_NAMES = ["HELIUS_RPC_URL", "COINGECKO_API_KEY", "DUNE_API_KEY", "ALCHEMY_API_KEY"];
const RESERVED = [
  "PATH", "HOME", "USER", "SHELL", "LANG", "TZ", "TERM", "PORT", "IFS", "PS1", "PS2", "PS3", "PS4", "BASH_ENV", "ENV",
  // A program that git, ssh or a shell starts by the name in the variable; the list of the keys of an agent's env.
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "SSH_ASKPASS", "GIT_TEMPLATE_DIR", "GIT_EXTERNAL_DIFF", "GIT_EXEC_PATH",
  "PAGER", "EDITOR", "VISUAL", "PROMPT_COMMAND", "AGENT_ENV_PASS",
];
const PREFIXES = ["LD_", "NODE_", "PYTHON", "LC_", "GIT_CONFIG", "CLAUDE_", "ANTHROPIC_", "CHIEF_", "CHOIBOT_", "CHOIBOT_"];
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("the limits and the texts", () => {
  it("has the numbers and the error texts of the spec", () => {
    expect(SECRET_LIMITS).toEqual({ valueMin: 8, valueMax: 4096, noteMax: 120, max: 100, auditKeep: 5000, useAuditGapMs: 60_000 });
    expect(SECRET_ERR).toEqual({
      nameInUse: "This name is in use.", namePattern: "Use capitals, digits and _.", nameReserved: "This name is reserved.",
      value: "The value must have 8 to 4096 characters and one line.", valueSpace: "The value must not start or end with a space.",
      note: "The note must have at most 120 characters and one line.", noteHasValue: "The note must not contain the value.",
      full: "100 secrets is the limit.", unknown: "No secret with this name.", damaged: "The file of the secrets is damaged.",
    });
    expect(SECRET_NAME_RE.source).toBe("^[A-Z][A-Z0-9_]{1,62}$");
  });
});

describe("nameProblem", () => {
  it.each(TEST_NAMES)("takes %s", (n) => expect(nameProblem(n)).toBeNull());

  it.each(RESERVED)("refuses the name %s", (n) => expect(nameProblem(n)).toBe("nameReserved"));

  it.each(PREFIXES)("refuses a name that starts with %s", (p) => {
    expect(nameProblem(`${p}KEY1`)).toBe("nameReserved");
  });

  it("refuses each name of AGENT_ENV_ALLOW and NEVER_PASS (a name the pattern cannot take is refused by it)", () => {
    let checked = 0;
    for (const entry of [...AGENT_ENV_ALLOW, ...NEVER_PASS]) {
      if (SECRET_NAME_RE.test(entry)) {
        expect(nameProblem(entry), entry).toBe("nameReserved");
        checked++;
      } else {
        expect(nameProblem(entry), entry).toBe("namePattern"); // lower case, such as http_proxy
      }
    }
    expect(checked).toBeGreaterThan(20);
    // The locale keys pass by their own rule (LC_*), and the prefix LC_ refuses each one.
    expect(nameProblem("LC_ALL")).toBe("nameReserved");
    expect(nameProblem("LC_MESSAGES")).toBe("nameReserved");
  });

  it("refuses each name of REFUSED_ENV_KEYS and each prefix of REFUSED_ENV_PREFIXES of the services", () => {
    let checked = 0;
    for (const key of REFUSED_ENV_KEYS) {
      if (SECRET_NAME_RE.test(key)) {
        expect(nameProblem(key), key).toBe("nameReserved");
        checked++;
      } else {
        expect(nameProblem(key), key).toBe("namePattern"); // _JAVA_OPTIONS
      }
    }
    expect(checked).toBeGreaterThan(20);
    for (const prefix of REFUSED_ENV_PREFIXES) expect(nameProblem(`${prefix}KEY1`), prefix).toBe("nameReserved");
  });

  it("refuses the prefix itself when it is a name of the pattern", () => {
    expect(nameProblem("PYTHON")).toBe("nameReserved");
    expect(nameProblem("GIT_CONFIG")).toBe("nameReserved");
    expect(nameProblem("PYTHONPATH")).toBe("nameReserved");
    expect(nameProblem("GIT_CONFIG_GLOBAL")).toBe("nameReserved");
  });

  it("takes a name that only looks like a reserved one", () => {
    for (const n of ["NODE", "LD", "MY_PATH", "PATHFINDER_KEY", "LANG_TEST_KEY", "HOME_RPC_URL", "USERS_API_KEY", "ENVOY_KEY", "TERMS_KEY", "CHIEF", "MY_EDITOR", "PAGER_KEY", "GIT_TOKEN_TEST", "SSH_KEY_TEST"]) {
      expect(nameProblem(n), n).toBeNull();
    }
  });

  it("keeps the borders of the pattern", () => {
    expect(nameProblem("A")).toBe("namePattern"); // 1 character
    expect(nameProblem("AB")).toBeNull(); // 2
    expect(nameProblem("A" + "B".repeat(62))).toBeNull(); // 63
    expect(nameProblem("A" + "B".repeat(63))).toBe("namePattern"); // 64
    expect(nameProblem("1ABC")).toBe("namePattern"); // a digit first
    expect(nameProblem("_ABC")).toBe("namePattern");
    expect(nameProblem("helius_rpc_url")).toBe("namePattern"); // lower case
    expect(nameProblem("Helius_RPC")).toBe("namePattern");
    expect(nameProblem("AB-C")).toBe("namePattern");
    expect(nameProblem("AB C")).toBe("namePattern");
    expect(nameProblem("ABC\n")).toBe("namePattern");
    expect(nameProblem("")).toBe("namePattern");
    for (const v of [undefined, null, 12, {}, ["AB"]]) expect(nameProblem(v)).toBe("namePattern");
  });
});

describe("valueProblem", () => {
  it("keeps the byte borders: 7, 8, 4096 and 4097 bytes", () => {
    expect(valueProblem("fake-01")).toBe("value"); // 7
    expect(valueProblem("fake-012")).toBeNull(); // 8
    expect(valueProblem("fake-" + "x".repeat(4091))).toBeNull(); // 4096
    expect(valueProblem("fake-" + "x".repeat(4092))).toBe("value"); // 4097
  });

  it("counts the bytes of UTF-8, not the characters", () => {
    const low7 = "fake-é"; // 6 characters, 7 bytes
    expect([low7.length, bytes(low7)]).toEqual([6, 7]);
    expect(valueProblem(low7)).toBe("value");
    const low8 = "fake-aé"; // 7 characters, 8 bytes
    expect([low8.length, bytes(low8)]).toEqual([7, 8]);
    expect(valueProblem(low8)).toBeNull();
    const top = "fake-" + "x".repeat(4089) + "é"; // 4095 characters, 4096 bytes
    expect(bytes(top)).toBe(4096);
    expect(valueProblem(top)).toBeNull();
    const over = "fake-" + "x".repeat(4090) + "é"; // 4096 characters, 4097 bytes
    expect([over.length, bytes(over)]).toEqual([4096, 4097]);
    expect(valueProblem(over)).toBe("value");
  });

  it("refuses a line break, a carriage return and a NUL", () => {
    expect(valueProblem("fake-value\n-0001")).toBe("value");
    expect(valueProblem("fake-value-0001\n")).toBe("value");
    expect(valueProblem("fake-value\r-0001")).toBe("value");
    expect(valueProblem("fake-value\0-0001")).toBe("value");
  });

  it("refuses text that is not well formed (a lone surrogate)", () => {
    expect(valueProblem("fake-value-\uD800")).toBe("value");
    expect(valueProblem("\uDC00fake-value")).toBe("value");
    expect(valueProblem("fake-value-😀")).toBeNull(); // a pair is one character
  });

  it("takes regex characters, quotes, a backslash and non-ASCII text", () => {
    expect(valueProblem("fake.*+?^${}()|[]/\\-test")).toBeNull();
    expect(valueProblem(`fake-"quoted"-'test'`)).toBeNull();
    expect(valueProblem("fake-ключ-値-test")).toBeNull();
  });

  it("refuses a value that is not text", () => {
    for (const v of [undefined, null, 12345678, {}, ["fake-value-0001"]]) expect(valueProblem(v)).toBe("value");
  });

  it("refuses white space at an end, and a value of spaces only; takes a space inside", () => {
    for (const v of [" fake-value-0001", "fake-value-0001 ", "\tfake-value-0001", "fake-value-0001\t", "\u00a0fake-value-0001", "fake-value-0001\u3000", " ".repeat(8), " \t ".repeat(4)]) {
      expect(valueProblem(v), JSON.stringify(v)).toBe("valueSpace");
    }
    expect(valueProblem("fake value 0001")).toBeNull();
    expect(valueProblem("Bearer fake-value-0001")).toBeNull();
    // A line break at an end is the one-line rule (the text of that rule says it).
    expect(valueProblem("fake-value-0001\n")).toBe("value");
  });
});

describe("noteHasValue", () => {
  it("is true only for a note that has the whole value in it", () => {
    expect(noteHasValue("the key is fake-value-0001", "fake-value-0001")).toBe(true);
    expect(noteHasValue("fake-value-0001", "fake-value-0001")).toBe(true);
    expect(noteHasValue("the key starts with fake-val", "fake-value-0001")).toBe(false);
    expect(noteHasValue("", "fake-value-0001")).toBe(false);
    expect(noteHasValue("a note", "")).toBe(false);
  });
});

describe("noteProblem", () => {
  it("keeps the borders: empty, 120 and 121 characters", () => {
    expect(noteProblem("")).toBeNull();
    expect(noteProblem("Solana RPC, paid plan")).toBeNull();
    expect(noteProblem("n".repeat(120))).toBeNull();
    expect(noteProblem("n".repeat(121))).toBe("note");
  });

  it("counts characters, not bytes", () => {
    expect(noteProblem("é".repeat(120))).toBeNull();
    expect(noteProblem("\u{1F511}".repeat(120))).toBeNull(); // 120 characters of 2 UTF-16 units each
    expect(noteProblem("\u{1F511}".repeat(121))).toBe("note");
  });

  it("refuses a line break, a carriage return and a NUL", () => {
    for (const n of ["one\ntwo", "one\rtwo", "one\0two"]) expect(noteProblem(n)).toBe("note");
  });

  it("refuses a note that is not text", () => {
    for (const v of [undefined, null, 1, {}]) expect(noteProblem(v)).toBe("note");
  });
});
