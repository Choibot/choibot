import { describe, it, expect } from "vitest";
import { consoleVerb, escapeBadChars, hasBadChar, mixedScript, secretWord } from "./partsWords.js";

const cp = (...n: number[]): string => String.fromCodePoint(...n);

describe("consoleVerb", () => {
  it("finds a console verb in its forms, in any case, spacing or joined form", () => {
    const cases: [string, string][] = [
      ["Approve", "approve"],
      ["APPROVE", "approve"],
      ["approve now", "approve"],
      ["Sign in", "sign in"],
      ["sign-in", "sign in"],
      ["sign_in", "sign in"],
      ["SignIn", "sign in"],
      ["signin", "sign in"],
      ["Log  in", "log in"],
      ["Logging in", "log in"],
      ["Logged in", "log in"],
      ["Signing out", "sign out"],
      ["login", "log in"],
      ["Sign out", "sign out"],
      ["signout", "sign out"],
      ["Pinned", "pin"],
      ["paying", "pay"],
      ["paid", "pay"],
      ["Unpin", "unpin"],
      ["Verifies", "verify"],
      ["Merging", "merge"],
      ["Shared", "share"],
      ["Allowed", "allow"],
      ["Accepts", "accept"],
      ["Confirmed", "confirm"],
      ["Granting", "grant"],
      ["Authorize", "authorize"],
      ["Authorised", "authorize"],
    ];
    for (const [label, verb] of cases) expect(consoleVerb(label), label).toBe(verb);
  });
  it("sees through spaced letters, hidden characters, full width and look-alike letters", () => {
    const tricks = [
      "a p p r o v e",
      "a-p-p-r-o-v-e",
      "ap​prove", // a zero-width space
      "ap⁠prove", // a word joiner
      "apㅤprove", // a Hangul filler
      "ａｐｐｒｏｖｅ", // full width
      "рау", // Cyrillic letters that look like "pay"
      "РАУ", // the same in capitals
      "аpprove", // a Cyrillic a
      "αpprove", // a Greek alpha
      "ápprove", // an accent
      "ap⠀prove now", // a blank sign in the word, then another word
      "Merge2",
      "ᴀᴘᴘʀᴏᴠᴇ", // Latin small capitals
      "ɑpprove", // a Latin alpha
      "pın", // a dotless i
      "аӏӏоԝ", // Cyrillic letters that look like "allow"
      "ꜱʜᴀʀᴇ",
      "һоld аnd ѕһаrе",
    ];
    for (const label of tricks) expect(consoleVerb(label), JSON.stringify(label)).not.toBeNull();
  });
  it("a verb in Latin letters with a stroke or a bar is refused", () => {
    const cases: [string, string][] = [
      [`Appr${cp(0xf8)}ve`, "approve"],
      [`A${cp(0x142, 0x142)}ow`, "allow"],
      [`Pai${cp(0x111)}`, "pay"],
      [`S${cp(0x127)}are`, "share"],
      [`Accep${cp(0x167)}`, "accept"],
      [`P${cp(0x268)}n`, "pin"],
      [`Authori${cp(0x1b6)}e`, "authorize"],
    ];
    for (const [label, verb] of cases) expect(consoleVerb(label), label).toBe(verb);
  });
  it("a verb in Latin letters with a hook or of another shape is refused", () => {
    expect(consoleVerb(`Mer${cp(0x260)}e`)).toBe("merge");
    expect(consoleVerb(`${cp(0x282)}hare`)).toBe("share");
    expect(consoleVerb(`Acc${cp(0x25b)}pt`)).toBe("accept");
  });
  it("a verb in Cherokee letters is refused, capitals and small letters", () => {
    expect(consoleVerb(cp(0x13b7, 0x13ac, 0x13a1, 0x13c0, 0x13ac))).toBe("merge");
    expect(consoleVerb(cp(0xab87, 0xab7c, 0xab71, 0xab90, 0xab7c))).toBe("merge");
  });
  it("a verb in Lisu letters is refused", () => {
    expect(consoleVerb(cp(0xa4df, 0xa4f0, 0xa4e3, 0xa4d6, 0xa4f0))).toBe("merge");
  });
  it("a verb in Coptic letters is refused", () => {
    expect(consoleVerb(cp(0x2ca3, 0x2c81, 0x2ca9))).toBe("pay");
  });
  it("a verb in Armenian letters is refused", () => {
    expect(consoleVerb(cp(0x54f, 0x582, 0x581, 0x578, 0x582, 0x578))).toBe("sign in");
  });
  it("a verb in Canadian syllabics is refused", () => {
    expect(consoleVerb(cp(0x15c5, 0x146d, 0x146d, 0x1587, 0x15dd, 0x142f, 0x156e))).toBe("approve");
  });
  it("a verb in more Cyrillic and Greek letters is refused, the lunate sigma too", () => {
    expect(consoleVerb(cp(0x430, 0x441, 0x441, 0x435, 0x440, 0x442))).toBe("accept");
    expect(consoleVerb(cp(0x43c, 0x435, 0x433, 0x50d, 0x435))).toBe("merge");
    expect(consoleVerb(cp(0x3b1, 0x3f2, 0x3f2, 0x3b5, 0x3c1, 0x3c4))).toBe("accept");
    expect(consoleVerb(cp(0x391, 0x3f9, 0x3f9, 0x395, 0x3a1, 0x3a4))).toBe("accept");
  });
  it("a verb in letters of two scripts outside the script groups is refused", () => {
    const label = cp(0xa4df, 0x13ac, 0x13a1, 0x13c0, 0x13ac); // Lisu, then Cherokee
    expect(mixedScript(label)).toBe(false); // both are in the group "other"
    expect(consoleVerb(label)).toBe("merge");
  });
  it("accepts normal words of other languages", () => {
    for (const label of ["Перезапуск", "Обновить", "Принять", "Αποδοχή", "Επανεκκίνηση", "Wyłącz", "Zaloguj się", "Søk", "Đóng", "Բեռնել", "Restart ᏣᎳᎩ", "Skýrslan þín", "Þín skýrsla"]) {
      expect(consoleVerb(label), label).toBeNull();
    }
  });
  it("accepts other words, and verbs only as whole words", () => {
    for (const label of ["Restart", "Deploy", "Spinner", "Sharepoint sync", "Pinboard", "Clear cache", "Run tests", "View logs in Grafana", ""]) {
      expect(consoleVerb(label), label).toBeNull();
    }
  });
  it("sees digits that look like letters (0 o, 1 l or i, 3 e, 4 a, 5 s)", () => {
    const cases: [string, string][] = [
      ["Appr0ve", "approve"],
      ["A11ow", "allow"],
      ["P1n", "pin"],
      ["S1gn 1n", "sign in"],
      ["P4y", "pay"],
      ["C0nf1rm3d", "confirm"],
      ["5hare", "share"],
    ];
    for (const [label, verb] of cases) expect(consoleVerb(label), label).toBe(verb);
  });
  it("the -s form of a pair is not a verb: \"logs in\", \"signs in\", \"signs out\"", () => {
    for (const label of ["View logs in Grafana", "Signs in a row", "Signs out front", "Logs in /var/log"]) {
      expect(consoleVerb(label), label).toBeNull();
    }
  });
  it("a word with digits is checked alone, or as the whole label: it does not join the next words", () => {
    for (const label of ["Fix P1 in prod", "Rerun P2 in staging", "P1 incident"]) {
      expect(consoleVerb(label), label).toBeNull();
    }
    expect(consoleVerb("P 1 n")).toBe("pin"); // the whole label
    expect(consoleVerb("Con firm")).toBe("confirm"); // words with no digits still join
    expect(consoleVerb("Pa id")).toBe("pay");
  });
  it("accepts digits that are numbers", () => {
    for (const label of ["Deploy v2", "Restart 3 pods", "Top 10", "Step 5", "Run 1 of 4", "Port 8080"]) {
      expect(consoleVerb(label), label).toBeNull();
    }
  });
  it("finds the noun forms: approval, payment, confirmation, authorization, authorisation, verification", () => {
    const cases: [string, string][] = [
      ["Approval list", "approve"],
      ["Approvals", "approve"],
      ["Payment", "pay"],
      ["Send payments", "pay"],
      ["Confirmation", "confirm"],
      ["Authorization", "authorize"],
      ["Authorisations", "authorize"],
      ["Verification", "verify"],
      ["payment_status", "pay"],
    ];
    for (const [label, verb] of cases) expect(consoleVerb(label), label).toBe(verb);
    // No other new words.
    for (const label of ["Consent", "Agree", "Sign off"]) expect(consoleVerb(label), label).toBeNull();
  });
  it("\"log in\" counts only at the start of the label or as the whole label", () => {
    for (const label of ["Log in", "Log in now", "Log in to GitHub", "login", "Logged in", "log-in-now"]) {
      expect(consoleVerb(label), label).toBe("log in");
    }
    for (const label of ["Open log in editor", "Tail log in real time", "Save log in file", "open-login-page"]) {
      expect(consoleVerb(label), label).toBeNull();
    }
    // "sign in" still counts anywhere.
    expect(consoleVerb("Then sign in")).toBe("sign in");
  });
  it("checks action names too", () => {
    expect(consoleVerb("approve-pr")).toBe("approve");
    expect(consoleVerb("auto_merge")).toBe("merge");
    expect(consoleVerb("restart")).toBeNull();
  });
  it("stays fast on a long text", () => {
    const long = "word ".repeat(20000);
    const t = Date.now();
    expect(consoleVerb(long)).toBeNull();
    expect(secretWord("1 ".repeat(20000))).toBeNull();
    // Linear work: well under this margin even on a busy machine.
    expect(Date.now() - t).toBeLessThan(5000);
  });
});

describe("mixedScript", () => {
  it("is true for a word with letters of two scripts", () => {
    expect(mixedScript("аpprove")).toBe(true); // Cyrillic a + Latin
    expect(mixedScript("Rеstart")).toBe(true); // Latin + Cyrillic e
    expect(mixedScript("R​еstart")).toBe(true); // a hidden character does not split the word
    expect(mixedScript("Deploy αlpha")).toBe(true); // Greek alpha in a Latin word
    expect(mixedScript("Rеstart再起動")).toBe(true); // CJK does not count, Latin + Cyrillic still does
  });
  it("is false for one script per word", () => {
    expect(mixedScript("Restart")).toBe(false);
    expect(mixedScript("Перезапуск")).toBe(false); // Cyrillic
    expect(mixedScript("再起動 now")).toBe(false); // Han, then Latin in another word
    expect(mixedScript("ポート再起動")).toBe(false); // Katakana + Han
    expect(mixedScript("Dockerを再起動")).toBe(false); // Latin + Hiragana + Han: CJK letters do not count
    expect(mixedScript("서버 Restart")).toBe(false); // Hangul
    expect(mixedScript("v2 deploy")).toBe(false); // digits are not a script
    expect(mixedScript("")).toBe(false);
  });
});

describe("secretWord", () => {
  it("finds a secret word in a field name or label", () => {
    const cases: [string, string][] = [
      ["password", "password"],
      ["Password", "password"],
      ["pass word", "password"],
      ["pass_word", "password"],
      ["apiKey", "api key"],
      ["API_TOKEN", "api token"],
      ["seed phrase", "seed phrase"],
      ["Recovery phrase", "recovery phrase"],
      ["2FA code", "2fa"],
      ["otp", "otp"],
      ["PIN", "pin"],
      ["secrets", "secret"],
      ["Your password", "password"],
      ["verificationCode", "verification code"],
      ["private-keys", "private key"],
      ["Passphrase", "passphrase"],
      ["pwd", "pwd"],
      ["Mnemonic", "mnemonic"],
      ["tokens", "token"],
    ];
    for (const [s, word] of cases) expect(secretWord(s), s).toBe(word);
  });
  it("does not fold digits: a number is not a secret", () => {
    for (const s of ["P1n", "T0ken", "Step 5", "Top 10"]) expect(secretWord(s), s).toBeNull();
  });
  it("a word with digits does not join the next words", () => {
    for (const s of ["P2 in hours", "P1 incidents", "Step 2 in order"]) expect(secretWord(s), s).toBeNull();
    expect(secretWord("pass2word")).toBe("password"); // one word, digits removed
  });
  it("key, token and seed alone are a secret only as the whole name or label", () => {
    for (const [s, word] of [["Key", "key"], ["token", "token"], ["SEED", "seed"], ["Keys", "key"], ["k-e-y", "key"]] as const) {
      expect(secretWord(s), s).toBe(word);
    }
    for (const s of ["Token symbol", "Cache key", "sortKey", "Random seed", "Tokens to mint", "key_name", "Seed count"]) {
      expect(secretWord(s), s).toBeNull();
    }
  });
  it("the secret forms of key, token and seed count anywhere, in any spacing or case", () => {
    const cases: [string, string][] = [
      ["api key", "api key"],
      ["apiKey", "api key"],
      ["Your private key", "private key"],
      ["private_key", "private key"],
      ["secret key", "secret"],
      ["accessToken", "access token"],
      ["Access tokens", "access token"],
      ["auth_token", "auth token"],
      ["New API token", "api token"],
      ["seedPhrase", "seed phrase"],
    ];
    for (const [s, word] of cases) expect(secretWord(s), s).toBe(word);
  });
  it("finds passcode, cvv, card number, auth code, login code, one time code and credential, plurals and joined forms too", () => {
    const cases: [string, string][] = [
      ["Passcode", "passcode"],
      ["CVV", "cvv"],
      ["card number", "card number"],
      ["cardNumber", "card number"],
      ["Card numbers", "card number"],
      ["auth code", "auth code"],
      ["authCode", "auth code"],
      ["login_code", "login code"],
      ["One-time code", "one time code"],
      ["oneTimeCode", "one time code"],
      ["credential", "credential"],
      ["Credentials", "credential"],
    ];
    for (const [s, word] of cases) expect(secretWord(s), s).toBe(word);
  });
  it("accepts other words: whole words only", () => {
    for (const s of ["Port", "Branch", "Message", "Keyboard layout", "Monkey", "env", "Note", "Dry run"]) {
      expect(secretWord(s), s).toBeNull();
    }
  });
});

describe("the bad character class", () => {
  const cp = (n: number): string => String.fromCodePoint(n);
  it("holds control, format, separator and default-ignorable characters", () => {
    // Cc, Cf (bidi, zero width), Zl, Zp, soft hyphen, word joiner, Hangul fillers, variation selectors, a tag character
    for (const n of [0x0, 0x7, 0x9, 0xa, 0x7f, 0x85, 0x202e, 0x200b, 0xfeff, 0x2028, 0x2029, 0xad, 0x2060, 0x115f, 0x3164, 0xffa0, 0xfe0f, 0xe0041, 0xe007f]) {
      expect(hasBadChar(`a${cp(n)}b`), n.toString(16)).toBe(true);
    }
  });
  it("holds each space but the plain one", () => {
    for (const n of [0xa0, 0x1680, 0x2000, 0x2007, 0x200a, 0x202f, 0x205f, 0x3000, 0x2800]) expect(hasBadChar(cp(n)), n.toString(16)).toBe(true);
    expect(hasBadChar("two words")).toBe(false);
  });
  it("holds the look-alikes of the quote mark", () => {
    for (const n of [0x201c, 0x201d, 0x201e, 0x201f, 0x2033, 0x2036, 0x02ba, 0x02dd, 0x02ee, 0x02f6, 0x05f2, 0x05f4, 0x1cd3, 0xff02, 0x3003, 0x275d, 0x275e, 0x301d, 0x301e, 0x301f]) {
      expect(hasBadChar(cp(n)), n.toString(16)).toBe(true);
    }
  });
  it("leaves normal text: letters of any script, digits, punctuation, the quote mark, single quotes and angle quotes", () => {
    for (const s of ['say "hi"', "Don\u2019t", "it's", "\u00abBonjour\u00bb", "caf\u00e9", "\u041f\u0440\u0438\u0432\u0435\u0442", "\u518d\u8d77\u52d5", "a-b_c.d/e", "\u{1F600}"]) {
      expect(hasBadChar(s), s).toBe(false);
    }
  });
  it("escapes each bad character as \\uXXXX, a character above U+FFFF as two escapes", () => {
    expect(escapeBadChars("a\u00a0b")).toBe("a\\u00a0b");
    expect(escapeBadChars(`x${cp(0xe0041)}y`)).toBe("x\\udb40\\udc41y");
    expect(escapeBadChars("plain text")).toBe("plain text");
  });
});
