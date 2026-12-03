import { describe, expect, it } from "vitest";
import { NEW_NAMES, OLD_NAMES } from "../names.mjs";
import {
  ABOUT_MAX_BYTES, cgroupFor, checkArgv, checkMemory, checkName, checkSettings, cleanText, MAX_ARG_BYTES, MAX_ARGS, MAX_SETTING_BYTES, MAX_SETTINGS,
  MEMORY_DEFAULT_MB, MEMORY_MIN_MB, parseRunFile, progFile, REFUSED_ENV_KEYS, REFUSED_ENV_PREFIXES, RESERVED_NAMES, RUN_FILE_MAX_BYTES, runFile, sliceChain,
  SVC_RUN_VERSION,
} from "./rules.mjs";

const oneLine = (e: string | null): void => {
  expect(e).toEqual(expect.any(String));
  expect(e).not.toMatch(/[\r\n]/);
};

describe("checkName (R3)", () => {
  it("takes a good name", () => {
    for (const n of ["ab", "price-bot", "a1", "x2-y3", "a".repeat(31)]) expect(checkName(n), n).toBeNull();
  });

  it("refuses each bad name with one line that does not repeat it", () => {
    const bad = ["A", "a", "price_bot", "a/b", "..x", "a%b", "x\n", "a".repeat(32), "", "1ab", "-ab", "Price-bot", "a b", "a.b", "ab\n", "a\u202eb"];
    for (const n of bad) {
      const e = checkName(n);
      oneLine(e);
      if (n.length > 1) expect(e, JSON.stringify(n)).not.toContain(n);
    }
  });

  it("refuses a value that is not a string", () => {
    for (const v of [undefined, null, 12, ["ab"]]) oneLine(checkName(v as unknown as string));
  });

  it("refuses each reserved name", () => {
    expect([...RESERVED_NAMES]).toEqual(["console", "choibot", "choibot", "cron", "services", "agent", "agents"]);
    for (const n of RESERVED_NAMES) {
      const e = checkName(n);
      oneLine(e);
      expect(e).toMatch(/reserved/);
      expect(e, n).not.toContain(n);
    }
    expect(new Set(RESERVED_NAMES.map(checkName)).size).toBe(1);
  });
});

describe("checkSettings (R4)", () => {
  it("the refused keys and prefixes are the lists of the plan", () => {
    expect([...REFUSED_ENV_KEYS]).toEqual([
      "PATH", "HOME", "LANG", "TZ", "SERVICE_NAME", "SERVICE_DATA", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "IFS",
      "CDPATH", "GLOBIGNORE", "PS4", "GCONV_PATH", "LOCPATH", "NLSPATH", "CLASSPATH", "JAVA_TOOL_OPTIONS",
      "_JAVA_OPTIONS", "GEM_HOME", "GEM_PATH", "LUA_PATH", "LUA_CPATH",
      "JDK_JAVA_OPTIONS", "OPENSSL_CONF", "DOTNET_STARTUP_HOOKS", "PHPRC", "PHP_INI_SCAN_DIR", "GIT_SSH_COMMAND", "GIT_EXEC_PATH",
      "LESSOPEN", "LESSCLOSE",
    ]);
    expect([...REFUSED_ENV_PREFIXES]).toEqual(["LD_", "DYLD_", "PYTHON", "NODE_", "NPM_CONFIG_", "PERL", "RUBY", "MALLOC_", "GLIBC_", "LC_", "GIT_CONFIG"]);
  });

  it("takes good settings", () => {
    expect(checkSettings({})).toBeNull();
    expect(checkSettings({ FOO: "1", API_URL: "https://example.com/x?a=b", EMPTY: "", A: "x".repeat(1024) })).toBeNull();
    expect(checkSettings({ ["K" + "X".repeat(63)]: "v" })).toBeNull();
    expect(checkSettings(Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`K${i}`, "v"])))).toBeNull();
  });

  it("refuses each refused key", () => {
    for (const k of REFUSED_ENV_KEYS) oneLine(checkSettings({ [k]: "x" }));
  });

  it("refuses each refused prefix, alone and with more letters", () => {
    for (const p of REFUSED_ENV_PREFIXES) {
      oneLine(checkSettings({ [`${p}X`]: "x" }));
      oneLine(checkSettings({ OK: "1", [p]: "x" }));
    }
    for (const k of ["LD_PRELOAD", "PYTHONPATH", "NODE_OPTIONS", "LC_ALL", "PERL5LIB", "RUBYOPT", "DYLD_INSERT_LIBRARIES",
      "JDK_JAVA_OPTIONS", "OPENSSL_CONF", "DOTNET_STARTUP_HOOKS", "PHPRC", "PHP_INI_SCAN_DIR", "GIT_SSH_COMMAND", "GIT_EXEC_PATH",
      "LESSOPEN", "LESSCLOSE", "GIT_CONFIG", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]) {
      oneLine(checkSettings({ [k]: "x" }));
    }
    expect(checkSettings({ GIT_AUTHOR_NAME: "x", GITHUB_TOKEN_NAME: "x", OPENSSL: "x", LESS: "x" })).toBeNull();
  });

  it("refuses a key of the wrong shape, without repeating it", () => {
    for (const k of ["foo", "1A", "A-B", "A B", "K" + "X".repeat(64), "", "A\n", "Ä"]) {
      const e = checkSettings({ [k]: "v" });
      oneLine(e);
      if (k.length > 1) expect(e).not.toContain(k);
    }
  });

  it("refuses more than 32 keys", () => {
    oneLine(checkSettings(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`K${i}`, "v"]))));
  });

  it("refuses a value over 1024 bytes, a control byte or a hidden character", () => {
    oneLine(checkSettings({ A: "x".repeat(1025) }));
    oneLine(checkSettings({ A: "é".repeat(513) }));
    for (const v of ["a\nb", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b", "a\u001b[31mb", "a\u202eb", "a\u200bb", "a\ufeffb",
      "a" + String.fromCodePoint(0x2028) + "b", "a" + String.fromCodePoint(0xad) + "b", "a" + String.fromCodePoint(0xe0041) + "b"]) {
      oneLine(checkSettings({ A: v }));
    }
  });

  it("refuses a value that is not a string, and a list or null in place of the settings", () => {
    oneLine(checkSettings({ A: 1 as unknown as string }));
    oneLine(checkSettings(null as unknown as Record<string, string>));
    oneLine(checkSettings(["A=1"] as unknown as Record<string, string>));
  });
});

describe("the limits of a start", () => {
  it("are the plan's numbers, and the largest service.run is under the helper's read limit", () => {
    expect([MAX_SETTINGS, MAX_SETTING_BYTES, MAX_ARGS, MAX_ARG_BYTES, RUN_FILE_MAX_BYTES, ABOUT_MAX_BYTES]).toEqual([32, 1024, 64, 4096, 1048576, 300]);
    const settings = Object.fromEntries(Array.from({ length: MAX_SETTINGS }, (_, i) => [`K${String(i).padStart(2, "0")}${"A".repeat(61)}`, "v".repeat(MAX_SETTING_BYTES)]));
    const argv = Array.from({ length: MAX_ARGS }, () => "a".repeat(MAX_ARG_BYTES));
    expect(checkSettings(settings)).toBeNull();
    const size = runFile({ argv, settings }).length;
    expect(size).toBeGreaterThan(MAX_ARGS * MAX_ARG_BYTES);
    expect(size).toBeLessThanOrEqual(RUN_FILE_MAX_BYTES);
  });
});

describe("checkArgv (R2)", () => {
  const copy = "/srv/choibot/services/price-bot/files";
  const files: ReadonlySet<string> = new Set(["bot.py", "bin/run", "data.csv", "conf/a.json"]);

  it("takes a bare program, a file of the copy and paths inside the copy", () => {
    expect(checkArgv(["python3", "bot.py"], copy, files)).toBeNull();
    expect(checkArgv(["./bin/run", "--port", "8080"], copy, files)).toBeNull();
    expect(checkArgv(["bin/run"], copy, files)).toBeNull();
    expect(checkArgv(["python3", `${copy}/data.csv`], copy, files)).toBeNull();
    expect(checkArgv(["python3", `${copy}/conf/a.json`, copy], copy, files)).toBeNull();
    expect(checkArgv(["node", "--config=conf/a.json", "relative/x"], `${copy}/`, files)).toBeNull();
    expect(checkArgv(["g++", "x"], copy, files)).toBeNull();
    expect(checkArgv(["x-y", "-x"], copy, files)).toBeNull();
    expect(checkArgv(["a".repeat(64)], copy, files)).toBeNull();
    expect(checkArgv(Array.from({ length: 64 }, () => "a"), copy, files)).toBeNull();
    expect(checkArgv(["python3", "x".repeat(4096)], copy, files)).toBeNull();
  });

  it("refuses an absolute path outside the copy", () => {
    for (const a of ["/etc/x", "/", `${copy}x/y`, `${copy}/../x`, `${copy}/./data.csv`, `${copy}/a//b`, `${copy}/data/`, "/srv/choibot/services/price-bot"]) {
      oneLine(checkArgv(["python3", a], copy, files));
    }
  });

  it("refuses an absolute path outside the copy as the value after the first =", () => {
    const why = "argument 2: an absolute path outside the program's folder";
    for (const a of ["--config=/abs/outside", "--config=/", "-o=/etc/x", "=/etc/x", `--config=${copy}x/y`, `--config=${copy}/a//b`, `--config=${copy}/data/`]) {
      expect(checkArgv(["python3", "bot.py", a], copy, files), a).toBe(why);
    }
    expect(checkArgv(["python3", "bot.py", "/etc/x"], copy, files)).toBe(why);
    // An absolute path with a ".." part: the whole argument first (both rules), then the value.
    expect(checkArgv(["python3", "bot.py", `${copy}/../x`], copy, files)).toBe(why);
    expect(checkArgv(["python3", "bot.py", `--config=${copy}/../x`], copy, files)).toBe('argument 2: a path with a ".." part');
  });

  it("refuses an argument, or the value after its first =, that has a .. path part", () => {
    const why = 'argument 1: a path with a ".." part';
    for (const a of ["../x", "a/../../x", "--config=../x", "-o=a/../../x", "..", "a/..", "x=..", "../../../../home/agent/x.py", "--a=b/../c", "a/b=c/../d", "../a=b"]) {
      expect(checkArgv(["python3", a], copy, files), a).toBe(why);
    }
    expect(checkArgv(["python3", "bot.py", "ok", "--x=../y"], copy, files)).toBe('argument 3: a path with a ".." part');
  });

  it("takes an argument with .. that is not a whole path part, and a value inside the copy", () => {
    for (const a of ["--config=files-relative.toml", "--level=..ok", "..x", "x..", "a/..b/c", "a..b", "...", ".../x", "--range=1..5", "--x=a/..b", "-", "=", "a=", "--", "./x", "--config=./conf/a.json",
      `--config=${copy}/conf/a.json`, `--dir=${copy}`, "a=b=c"]) {
      expect(checkArgv(["python3", a], copy, files), a).toBeNull();
    }
  });

  it("refuses a program that is not a bare name or a file of the copy", () => {
    for (const p of ["/usr/bin/python3", `${copy}/bot.py`, "./missing.py", "bin/../bot.py", "../bot.py", "bin//run", "././bot.py", ".", "..",
      "a b", "a".repeat(65), "py\u202e3", "", "conf/", "./conf", "-x", "--help", "-"]) {
      oneLine(checkArgv([p], copy, files));
    }
    // A name with no "/" is looked up on the agents' PATH, even when the copy holds a file of that name.
    expect(checkArgv(["bot.py"], copy, files)).toBeNull();
  });

  it("refuses the wrong count, a long argument, a control byte or a hidden character, without repeating it", () => {
    oneLine(checkArgv([], copy, files));
    oneLine(checkArgv(Array.from({ length: 65 }, () => "a"), copy, files));
    oneLine(checkArgv(["python3", "x".repeat(4097)], copy, files));
    oneLine(checkArgv(["python3", "é".repeat(2049)], copy, files));
    for (const a of ["a\nb", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b", "a\u001b[2Jb", "a\u202eb", "a\u2066b",
      "a" + String.fromCodePoint(0x2028) + "b", "a" + String.fromCodePoint(0xad) + "b", "a" + String.fromCodePoint(0xe0041) + "b"]) {
      const e = checkArgv(["python3", a], copy, files);
      oneLine(e);
      expect(e).not.toContain(a);
    }
    // Each space character but the plain one; a plain space and a letter with a mark are fine.
    const spaces = [0xa0, 0x1680, ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), 0x202f, 0x205f, 0x3000];
    for (const c of spaces) {
      const a = `a${String.fromCodePoint(c)}b`;
      const e = checkArgv(["python3", a], copy, files);
      oneLine(e);
      expect(e, c.toString(16)).toBe("argument 1: holds a space character that is not the plain space");
    }
    for (const a of ["a b", " ", "a  b", "é", "à la carte", "\u2010", "\u3001"]) expect(checkArgv(["python3", a], copy, files), a).toBeNull();
    oneLine(checkArgv(["python3", 3 as unknown as string], copy, files));
    oneLine(checkArgv("python3 bot.py" as unknown as string[], copy, files));
  });

  it("throws on a copy folder that is not a plain absolute path (a console error, not an agent's)", () => {
    for (const c of ["relative/files", "/", "", "/srv/../x", "/srv//x"]) expect(() => checkArgv(["python3"], c, files), c).toThrow();
  });
});

describe("progFile", () => {
  it("gives the file of the copy that argv[0] names, or null for a bare name", () => {
    expect(progFile("python3")).toBeNull();
    expect(progFile("./run.sh")).toBe("run.sh");
    expect(progFile("bin/run")).toBe("bin/run");
    expect(progFile("./bin/run")).toBe("bin/run");
  });
});

describe("checkMemory", () => {
  it("takes a whole number of MB from 32 to the slice", () => {
    expect(MEMORY_MIN_MB).toBe(32);
    expect(MEMORY_DEFAULT_MB).toBe(256);
    for (const mb of [32, 256, 512]) expect(checkMemory(mb, 512), String(mb)).toBeNull();
  });

  it("refuses the rest with one line", () => {
    for (const mb of [31, 513, 256.5, Number.NaN, Infinity, -1, 0]) oneLine(checkMemory(mb, 512));
    oneLine(checkMemory("256" as unknown as number, 512));
  });
});

describe("cleanText (R13)", () => {
  it("strips the sequences of a terminal and hidden characters", () => {
    expect(cleanText("a\x1b[31mb\u202e\u200bc\x85")).toBe("abc");
  });

  it("strips CSI sequences, C0, DEL and C1; a tab becomes a space", () => {
    expect(cleanText("\x1b[1;31mred\x1b[0m \x1b[?25lx\x1b[2K")).toBe("red x");
    expect(cleanText("a\tb")).toBe("a b");
    let c0 = "";
    for (let i = 0; i < 0x20; i++) if (i !== 9) c0 += String.fromCharCode(i);
    let c1 = "";
    for (let i = 0x80; i < 0xa0; i++) c1 += String.fromCharCode(i);
    expect(cleanText(`a${c0}b\x7fc${c1}d`)).toBe("abcd");
    expect(cleanText("a\x1b]8;;https://example.com\x07b")).toBe("a]8;;https://example.comb");
  });

  it("strips each listed direction and zero-width character", () => {
    const listed = [0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff];
    for (const cp of listed) expect(cleanText(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe("ab");
  });

  it("strips U+2028, U+2029 and every format character (Cf)", () => {
    const more = [0x2028, 0x2029, 0x00ad, 0x0600, 0x180e, 0x2061, 0x2062, 0x2063, 0x2064, 0x206a, 0x206b, 0x206c, 0x206d, 0x206e, 0x206f,
      0xfff9, 0xfffa, 0xfffb, 0xe0001, 0xe0020, 0xe0041, 0xe007f];
    for (const cp of more) expect(cleanText(`a${String.fromCodePoint(cp)}b`), cp.toString(16)).toBe("ab");
    expect(cleanText(`x${String.fromCodePoint(0xe0067, 0xe0062, 0xe007f)}y`)).toBe("xy");
  });

  it("keeps plain text of any script, a link and markdown as they are", () => {
    for (const s of ["Grüße 价格 👍 مرحبا", "[x](https://example.com) **b** <b>", "a  b", `ok ${String.fromCodePoint(0x2764, 0xfe0f)}`]) expect(cleanText(s)).toBe(s);
  });
});

describe("cgroupFor", () => {
  it("is the cgroup of the unit in the console's user manager", () => {
    expect(cgroupFor(1001, "price-bot", NEW_NAMES)).toBe(
      "/user.slice/user-1001.slice/user@1001.service/choibot.slice/choibot-services.slice/choibot-svc-price-bot.service",
    );
    expect(cgroupFor(1001, "price-bot", OLD_NAMES)).toBe(
      "/user.slice/user-1001.slice/user@1001.service/choibot.slice/choibot-services.slice/choibot-svc-price-bot.service",
    );
  });

  it("sliceChain: systemd puts a slice with a dash in its name inside the slice of each shorter prefix", () => {
    expect(sliceChain("choibot-services.slice")).toEqual(["choibot.slice", "choibot-services.slice"]);
    expect(sliceChain("choibot-services.slice")).toEqual(["choibot.slice", "choibot-services.slice"]);
    expect(sliceChain("a-b-c.slice")).toEqual(["a.slice", "a-b.slice", "a-b-c.slice"]);
    expect(sliceChain("solo.slice")).toEqual(["solo.slice"]);
    for (const bad of ["choibot-services", "-a.slice", "a-.slice", "a--b.slice", "a/b.slice", ".slice", "A.slice"]) {
      expect(() => sliceChain(bad), bad).toThrow();
    }
  });

  it("throws on a bad name or uid", () => {
    expect(() => cgroupFor(1001, "a/b", NEW_NAMES)).toThrow();
    for (const uid of [-1, 1.5, Number.NaN]) expect(() => cgroupFor(uid, "price-bot", NEW_NAMES)).toThrow();
  });
});

describe("runFile: service.run", () => {
  const fields = (b: Buffer): string[] => {
    const s = b.toString("utf8");
    expect(s.endsWith("\0")).toBe(true);
    return s.slice(0, -1).split("\0");
  };

  it("holds the version, argc, argv, the count of settings and K=V, each field ended by NUL", () => {
    expect(SVC_RUN_VERSION).toBe(1);
    const b = runFile({ argv: ["python3", "bot.py", "--port", "8080"], settings: { FOO: "1", BAR: "x=y" } });
    expect(b).toBeInstanceOf(Buffer);
    expect(b.toString("utf8")).toBe("1\u00004\u0000python3\u0000bot.py\u0000--port\u00008080\u00002\u0000BAR=x=y\u0000FOO=1\u0000");
    expect(fields(runFile({ argv: ["node"], settings: {} }))).toEqual(["1", "1", "node", "0"]);
    expect(fields(runFile({ argv: ["python3", "", "Grüße"], settings: { E: "" } }))).toEqual(["1", "3", "python3", "", "Grüße", "1", "E="]);
  });

  it("throws on what the rules refuse", () => {
    expect(() => runFile({ argv: [], settings: {} })).toThrow();
    expect(() => runFile({ argv: ["a\u0000b"], settings: {} })).toThrow();
    expect(() => runFile({ argv: ["python3"], settings: { LD_PRELOAD: "x" } })).toThrow();
    expect(() => runFile({ argv: ["python3"], settings: { A: "a\u0000b" } })).toThrow();
  });
});

describe("parseRunFile: what svc-run takes from service.run", () => {
  const file = (...fields: string[]): Buffer => Buffer.from(fields.map((f) => `${f}\0`).join(""), "utf8");
  // A refusal: one short line, with none of the values of the file.
  const refuses = (b: Uint8Array, why: RegExp, label = ""): void => {
    let line = "";
    try {
      parseRunFile(b);
    } catch (e) {
      line = (e as Error).message;
    }
    expect(line, label).toMatch(why);
    expect(line, label).toMatch(/^service\.run: [^\r\n]{1,160}$/);
    expect(line, label).not.toContain("price-value");
  };
  const FORM = /not in the known form/;

  it("gives back what runFile wrote", () => {
    const recs = [
      { argv: ["python3", "bot.py", "--port", "8080"], settings: { BAR: "x=y", FOO: "1" } },
      { argv: ["node"], settings: {} },
      { argv: ["python3", "", "Grüße 价格", "a=b"], settings: { E: "", URL: "https://example.com/x?a=b" } },
      {
        argv: Array.from({ length: MAX_ARGS }, (_, i) => `a${i}`),
        settings: Object.fromEntries(Array.from({ length: MAX_SETTINGS }, (_, i) => [`K${String(i).padStart(2, "0")}`, "v"])),
      },
    ];
    for (const r of recs) expect(parseRunFile(runFile(r))).toEqual(r);
  });

  it("refuses a file over the limit, and takes the largest one that runFile writes", () => {
    const big = {
      argv: Array.from({ length: MAX_ARGS }, () => "a".repeat(MAX_ARG_BYTES)),
      settings: Object.fromEntries(Array.from({ length: MAX_SETTINGS }, (_, i) => [`K${String(i).padStart(2, "0")}`, "v".repeat(MAX_SETTING_BYTES)])),
    };
    expect(parseRunFile(runFile(big))).toEqual(big);
    refuses(Buffer.alloc(RUN_FILE_MAX_BYTES + 1, "1\0"), /larger than/);
  });

  it("refuses another version with its own line", () => {
    for (const v of ["2", "0", "01", "1 ", "", "\ufeff1", "price-value"]) refuses(file(v, "1", "node", "0"), /version/, JSON.stringify(v));
    refuses(Buffer.alloc(0), /version/);
  });

  it("refuses a file that is cut, and one that goes on after the last field", () => {
    const whole = runFile({ argv: ["python3", "price-value"], settings: { FOO: "price-value" } });
    for (let n = 2; n < whole.length; n++) refuses(whole.subarray(0, n), FORM, `the first ${n} bytes`);
    for (const more of ["x", "\0", "x\0"]) refuses(Buffer.concat([whole, Buffer.from(more)]), FORM, JSON.stringify(more));
  });

  it("refuses a count that is not a plain number in its limits", () => {
    for (const n of ["0", "", "01", "+1", " 1", "1 ", "1\n", "1.0", "1e0", "0x1", "-1", "price-value"]) refuses(file("1", n, "node", "0"), FORM, JSON.stringify(n));
    for (const n of ["", "00", "01", "+1", " 1", "1\n", "1.0", "0x1", "-1", "price-value"]) refuses(file("1", "1", "node", n, "A=1"), FORM, JSON.stringify(n));
    refuses(file("1", String(MAX_ARGS + 1), ...Array.from({ length: MAX_ARGS + 1 }, () => "a"), "0"), FORM);
    refuses(file("1", "1", "node", String(MAX_SETTINGS + 1), ...Array.from({ length: MAX_SETTINGS + 1 }, (_, i) => `K${i}=v`)), FORM);
  });

  it("refuses a setting with no =, the same key twice, and each setting that checkSettings refuses", () => {
    refuses(file("1", "1", "node", "1", "price-value"), FORM);
    refuses(file("1", "1", "node", "2", "FOO=1", "FOO=price-value"), /two times/);
    for (const kv of ["PATH=price-value", "HOME=price-value", "NODE_OPTIONS=price-value", "foo=price-value", "=price-value", "__proto__=price-value", "A=price-value\u202e"]) {
      refuses(file("1", "1", "node", "1", kv), /setting/, JSON.stringify(kv));
    }
    refuses(file("1", "1", "node", "1", `A=${"v".repeat(MAX_SETTING_BYTES + 1)}`), /setting/);
  });

  it("refuses each argument that argvShape refuses, and text that is not valid UTF-8", () => {
    for (const a of ["price-value\n", "price-value\u200b", "\ufeffprice-value"]) refuses(file("1", "2", "node", a, "0"), /argument 1/, JSON.stringify(a));
    refuses(file("1", "2", "node", "a".repeat(MAX_ARG_BYTES + 1), "0"), /argument 1/);
    for (const b of [[0xff], [0xc0, 0x80], [0xc3], [0xed, 0xa0, 0x80]]) {
      refuses(Buffer.concat([Buffer.from("1\x002\0node\0"), Buffer.from(b), Buffer.from("\x000\0")]), /UTF-8/, b.join(" "));
    }
  });
});
