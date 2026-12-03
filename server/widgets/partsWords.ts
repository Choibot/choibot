// server/widgets/partsWords.ts — the word rules for the labels and names of widget parts (spec: widget
// parts §4). A part label must not use a word of the console's own controls (approve, merge, pay, ...)
// and must not mix scripts in one word; a form must not ask for a secret.
// The server and the Next client both import this file: no runtime import at all.

// Characters that draw nothing: format characters (zero-width, bidi) and the other default-ignorable ones.
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

// The bad characters of a text that the console shows in quotes (an arg value, a choice option, the agent
// name in a confirm): characters that draw nothing or draw like something else. One class for the server
// and the client:
// - control (Cc), format (Cf), line and paragraph separators (Zl, Zp), default-ignorable code points
//   (soft hyphen, word joiner, Hangul fillers, variation selectors, tag characters);
// - each space but U+0020: the Zs spaces and the braille blank U+2800;
// - the look-alikes of the quote mark " (UTS #39 confusables of U+0022, and the other double quotes).
// Not in the class: the single quotes and the angle quotes (U+2018, U+2019, U+00AB, U+00BB, ...). They do
// not look like ", and normal text has them ("Don’t").
const BAD_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u02BA\u02DD\u02EE\u02F6\u05F2\u05F4\u1CD3\u201C-\u201F\u2033\u2036\u275D-\u2760\u2E42\u3003\u301D-\u301F\uFF02\u{1F676}-\u{1F678}]|[^\P{Zs} ]/gu;
const BAD_CHAR_RE = new RegExp(BAD_CHARS_RE.source, "u");
export const hasBadChar = (s: string): boolean => BAD_CHAR_RE.test(s);
// A text with each bad character as \uXXXX escapes: one escape per UTF-16 unit, so a character above
// U+FFFF (a tag character) gives two escapes and no raw character stays.
export const escapeBadChars = (s: string): string =>
  s.replace(BAD_CHARS_RE, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));

// Letters that look like a plain Latin letter, as that letter: letters of other scripts, and Latin
// letters of other shapes (small capitals, the dotless i, letters with a stroke or a bar that NFD does not
// split). Capitals too: the fold comes before lower case, and a capital that looks like a Latin capital
// folds to that capital. A letter of a script with no small letters folds to the Latin letter it looks
// like, capital or small.
// The rows after the first five come from the Unicode look-alike data (UTS #39, confusables.txt 18.0.0):
// each letter that the data gives as a look-alike of a Latin letter (marks removed), or of a letter that
// is already in this table. Not in the table: the scripts of the CJK family (Han, Hangul, Bopomofo, kana:
// R4, see mixedScript) and the math letters (NFKC makes them Latin). A few rows are by look, where the
// data gives a letter of the same script. A letter in the shape of a capital I folds to I.
const LOOK_ALIKE: Record<string, string> = {};
for (const [from, to] of [
  // Cyrillic
  ["аеорсухіјѕԁѵӏһԝԛ", "aeopcyxijsdvlhwq"],
  ["АВЕКМНОРСТХУІЈЅӀҺԜԚ", "ABEKMHOPCTXYIJSlHWQ"],
  // Greek
  ["αεορτκιυχν", "aeoptkiuxv"],
  ["ΑΒΕΖΗΙΚΜΝΟΡΤΥΧ", "ABEZHIKMNOPTYX"],
  // Latin: alpha, dotless i, script g, and the small capitals outside U+1D00-U+1D22
  ["ɑıɡʟʀɢɪɴʏʙʜꜰꜱ", "aiglrginybhfs"],
  // ---- from the Unicode look-alike data ----
  // Latin
  ["ꭤꞴƀƂƃƄɓȼÐĐƉđƋƌɖɗƐɆꜪɇɛꬲƑꞘƒʄᵮẝꞙꬵǤƍǥɠᶃĦⱧħɦƖ", "aBbbbbbcDDDdddddEEEeeeFFffffffGggggHHhhI"],
  ["ƗꞮɨɩᵻᵼɈꞲȷɉɟⱩꝀĸƙŁłƚǀɫɭꞁꟾƝŋƞɲɳᵰØƟꝊøɵꝋꬽꬾƥƿ", "IIiiiiJJjjjKKkkLllllllINnnnnnOOOooooopp"],
  ["ᵽʠꞯƦɌɍɼɽᵲꭇꭈꟅƽʂᵴŦƮȾŧƫƭᵵɄʋᵾꞟꭎꭒɯꝡꞷꟺꞳꭓꭕɎƴɏɣᶌ", "pqqRRrrrrrrSsssTTTttttUuuuuuwwwwXxxYyyyy"],
  ["ỿꭚƵȤⱫƶȥʐᵶⱬ", "yyZZZzzzzz"],
  // Cyrillic
  ["БЬвѢѣҌҍҪҫᲃԐҽҿԌԍҢӇӉнћңӈӊꚕꙇҚҞкқҟӍмиҋѲӨѳөᲂг", "bbbbbbbCccEeeGgHHHhhhhhhiKKkkkMmnnOOooor"],
  ["яғҬꚌтҭꚍџѴшѡѽꙍҲҮҰүұ", "rrTTtttuVwwwwXYYyy"],
  // Greek
  ["ϹϲϜͿϳϺͷηΘθσϸᴩᴦωγ", "CcFJjMnnOOopprwy"],
  // Armenian
  ["քցհւյԼղոռՕօգզՏՍսա", "fghijLnnnOoqqSUuw"],
  // Cherokee
  ["ᎪꭺᏴᏏᏼꮟᏟꮯᎠᏧꭰꮷᎬᏋꭼꮛᏀᏳᏻꮐᎻᏂᏲᏺꮋꮒᎥꭵᎫꭻᏦꮶᏞꮮᎷꮇᎤᎾᏫꭴ", "AaBbbbCcDdddEEeeGGggHhhhhhiiJjKkLlMmOOOo"],
  ["ꮎꮻᏢꮲᎡᏒꭱꮁꮢᏕᏚꮥꮪᎢᎿꭲꮏᏌꮜᏙꮩᎳᏔꮃꮤᎩᎽꭹꮍᏃꮓ", "ooPpRRrrrSSssTtttUuVvWWwwYYyyZz"],
  // Coptic
  ["ⲀⲁⲂⲃⲤⲥⲎⲏⲒⲓⲔⲕⳐⳑⲘⲙⲚⲛⲐⲞϭⲑⲟⲢⳎⲣⳏⲅⲦⲧⲱⲽⲬⲭⲨⲩⲌⲍ", "AaBbCcHhIiKkLlMmNnOOoooPPpprTtwwXxYyZz"],
  // Lisu
  ["ꓮꓐꓚꓓꓒꓰꓝꓖꓧꓲꓙꓗꓡꓟꓠꓳꓑꓣꓢꓔꓴꓦꓪꓫꓬꓜ", "ABCDdEFGHIJKLMNOPRSTUVWXYZ"],
  // Canadian syllabics
  ["ᗅᗩᗷᑲᑳᖯᑕᗞᗪᑯᕮᗴᖴᘜᕼᒍᒪᗰᑎ𑪾ᗝᑭᑫᖇᔕᑌᐯᗯᕁᕽᘔ𑪼", "AABbbbCDDdEEFGHJLMNNOPQRSUVWxxZZ"],
  // Other scripts
  ["𑜆𑜊𑜎𑜏", "vwww"], // Ahom
  ["اٳةهھہۃەۿ", "llooooooo"], // Arabic
  ["𖦛ꚢ𖨙ꛟꚲꛉ", "OorVYZ"], // Bamum
  ["𖫤𖫩𖫖", "IOS"], // Bassa Vah
  ["𐊠𐊡𐊢𐊥𐋏𐊰𐊫𐊱𐊴𐊲", "ABCFHMOTXY"], // Carian
  ["𑄖𑄤", "oo"], // Chakma
  ["𐐕𐐽𐐁𐐛𐑃𐑍𐐄𐐬𐐠𐑈", "CcELlnOoSs"], // Deseret
  ["𐔛𐔥𐔎𐔘𐔦𐔓𐔖𐔞𐔝𐔧𐔇", "CFIKLNOOVXZ"], // Elbasan
  ["ዐፀሀ", "OOU"], // Ethiopic
  ["ႹᲿთჿႽჽᲽყჍⴭ", "hOooSSSyZz"], // Georgian
  ["𐴇", "o"], // Hanifi Rohingya
  ["וןסט", "llov"], // Hebrew
  ["𐊂𐊆𐊇𐊊𐊒𐊕𐊖𐊗𐊐", "BEFIOPSTX"], // Lycian
  ["𐤦𐤬", "Io"], // Lydian
  ["ഠട", "os"], // Malayalam
  ["ࡀ", "o"], // Mandaic
  ["𖽀𖼭𖼨𖼖𖼵𖼺𖼊𖽂𖼈𖽃", "AEILRSTUVY"], // Miao
  ["ငၚတဝ", "ccoo"], // Myanmar
  ["ߕߓߊߋߠߌ", "bFIoTY"], // N'Ko
  ["𐲥𐲂𐳂", "IXx"], // Old Hungarian
  ["𐌁𐌜𐌂𐌉𐌑𐌏𐌕𐌗", "BbCIMOTX"], // Old Italic
  ["𐰾𐰡𐰗𐰟𐰓𐰠", "IMOVXY"], // Old Turkic
  ["ଠ", "O"], // Oriya
  ["𐓂𐓪𐒴𐓎𐓶", "OoRUu"], // Osage
  ["ᛁᛅᛐᛕᛖᚷ", "IIIKMX"], // Runic
  ["ᝣ", "x"], // Tagbanwa
  ["ᨲᩅ", "oo"], // Tai Tham
  ["ⴹⵊⵏⴱⵁⵔⵕⴸⵝ", "EIIOOOQVX"], // Tifinagh
  ["𑓅", "w"], // Tirhuta
  ["ꕗꗋꘓꕯꕶꔋ", "BEEIST"], // Vai
  ["ᳵ", "X"], // Vedic
  ["𑢦𑢮𑢢𑣂𑣃𑢣𑢲𑢵𑣈𑣗𑣁𑢼𑢸𑣘𑢠𑣀𑢤𑣄𑣜𑢩", "EEFFiLLOoosTUuVvYyyZ"], // Warang Citi
]) {
  const letters = [...from];
  if (letters.length !== to.length) throw new Error(`partsWords: a look-alike row has ${letters.length} letters and ${to.length} folds`);
  letters.forEach((c, i) => {
    if (c in LOOK_ALIKE) throw new Error(`partsWords: U+${c.codePointAt(0)?.toString(16)} is in two look-alike rows`);
    LOOK_ALIKE[c] = to[i];
  });
}
// U+1D00-U+1D22: the Latin small capitals and the turned and sideways letters of that block, in order.
"a ae ae b c d d e e i j k l m n o o o o o oe ou o o p r r t u u u m v w z".split(" ").forEach((to, i) => {
  LOOK_ALIKE[String.fromCodePoint(0x1d00 + i)] = to;
});
const LOOK_ALIKE_RE = new RegExp(`[${Object.keys(LOOK_ALIKE).join("")}]`, "gu");
const foldLookAlikes = (s: string): string => s.replace(LOOK_ALIKE_RE, (c) => LOOK_ALIKE[c]);

// Digits that look like letters, as those letters ("Appr0ve", "P1n"). Only the verb rule uses them, in
// two folds, as 1 looks like l and like i.
type DigitFold = Record<string, string>;
const DIGIT_FOLDS: DigitFold[] = [
  { "0": "o", "1": "l", "3": "e", "4": "a", "5": "s" },
  { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s" },
];

// The words of a text, made plain for the word rules: nothing invisible, NFKC (full width becomes ASCII),
// no accents, look-alike letters as Latin, camelCase split, lower case, and anything that is not a letter
// or a digit made a space. The look-alike fold comes before NFKC too: NFKC turns a few look-alike letters
// (the lunate sigmas) into letters that look like no Latin letter.
function plainWords(s: string): string[] {
  return foldLookAlikes(s.replace(INVISIBLE_RE, ""))
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(LOOK_ALIKE_RE, (c) => LOOK_ALIKE[c])
    .replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ")
    .replace(/(\p{Lu})(?=\p{Lu}\p{Ll})/gu, "$1 ")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== "");
}

// A map from each form, written as one word, to the word it is a form of.
function formsOf(table: Record<string, string[]>): Map<string, string> {
  const forms = new Map<string, string>();
  for (const [word, list] of Object.entries(table)) {
    for (const form of list) {
      const joined = form.replace(/ /g, "");
      if (!forms.has(joined)) forms.set(joined, word);
    }
  }
  return forms;
}

const DIGIT_RE = /\p{N}/gu;

// A text with its digits removed, and with each fold applied before the rest are removed.
function digitFree(w: string, folds: DigitFold[]): string[] {
  return [w, ...folds.map((f) => w.replace(/[0-9]/g, (d) => f[d] ?? d))].map((v) => v.replace(DIGIT_RE, ""));
}

// Where a form counts: anywhere in the text (the default), only at the start of the text ("start"), or
// only as the whole text ("whole").
type Place = "start" | "whole";
type Places = Map<string, Place>;
const placesOf = (forms: string[], place: Place): Places => new Map(forms.map((f) => [f.replace(/ /g, ""), place]));
// A hit on the words first..last of count words, at its place.
function atPlace(place: Place | undefined, first: number, last: number, count: number): boolean {
  if (place === undefined) return true;
  if (first !== 0) return false;
  return place === "start" || last === count - 1;
}

// The first word of the table found in the text, at its place:
// 1. a word, or a run of words next to each other joined into one, as written ("sign in", "a p p r o v e",
//    "ap prove");
// 2. one word with its digits removed or folded ("Merge2", "Appr0ve"): such a word does not join the next
//    words, so "P1 in prod" is not "pin";
// 3. the whole text with all that is not a letter removed, digits removed or folded ("S1gn 1n").
function findForm(s: string, forms: Map<string, string>, longest: number, folds: DigitFold[], places: Places): string | null {
  const words = plainWords(s);
  const n = words.length;
  const found = (form: string, first: number, last: number): string | null => {
    const hit = forms.get(form);
    return hit !== undefined && atPlace(places.get(form), first, last, n) ? hit : null;
  };
  for (let i = 0; i < n; i++) {
    let joined = "";
    for (let j = i; j < n; j++) {
      joined += words[j];
      if (joined.length > longest) break;
      const hit = found(joined, i, j);
      if (hit !== null) return hit;
    }
  }
  const withDigits = words.flatMap((w, k) => (/\p{N}/u.test(w) ? [{ w, k }] : []));
  if (withDigits.length === 0) return null;
  for (const { w, k } of [...withDigits, { w: words.join(""), k: -1 }]) {
    for (const v of digitFree(w, folds)) {
      // k -1: the whole text.
      const hit = k === -1 ? found(v, 0, n - 1) : found(v, k, k);
      if (hit !== null) return hit;
    }
  }
  return null;
}

const longestOf = (forms: Map<string, string>): number => Math.max(...[...forms.keys()].map((f) => f.length));

// ---- console verbs ----

const firstWordForms = (forms: string[], second: string): string[] => forms.map((f) => `${f} ${second}`);
// The -s form of a pair is not refused: "View logs in Grafana" is a normal label.
const SIGN = ["sign", "signed", "signing"];

// "log in" counts only at the start of a text: "Log in to GitHub" is refused, "Open log in editor" is not.
const LOG_IN = firstWordForms(["log", "logged", "logging"], "in");

const VERBS = formsOf({
  approve: ["approve", "approves", "approved", "approving", "approval", "approvals"],
  allow: ["allow", "allows", "allowed", "allowing"],
  accept: ["accept", "accepts", "accepted", "accepting"],
  confirm: ["confirm", "confirms", "confirmed", "confirming", "confirmation", "confirmations"],
  grant: ["grant", "grants", "granted", "granting"],
  authorize: [
    "authorize", "authorizes", "authorized", "authorizing", "authorise", "authorises", "authorised", "authorising",
    "authorization", "authorizations", "authorisation", "authorisations",
  ],
  verify: ["verify", "verifies", "verified", "verifying", "verification", "verifications"],
  merge: ["merge", "merges", "merged", "merging"],
  pay: ["pay", "pays", "paid", "payed", "paying", "payment", "payments"],
  pin: ["pin", "pins", "pinned", "pinning"],
  unpin: ["unpin", "unpins", "unpinned", "unpinning"],
  share: ["share", "shares", "shared", "sharing"],
  "sign in": firstWordForms(SIGN, "in"),
  "log in": LOG_IN,
  "sign out": firstWordForms(SIGN, "out"),
});
const VERB_LONGEST = longestOf(VERBS);
const VERB_PLACES = placesOf(LOG_IN, "start");

// The console verb found in a label or an action name ("sign in" for "Signed-in", "pin" for "P1n"), or null.
export function consoleVerb(s: string): string | null {
  return findForm(s, VERBS, VERB_LONGEST, DIGIT_FOLDS, VERB_PLACES);
}

// ---- secret words ----

const SECRET_WORDS = [
  "password", "pass word", "passphrase", "passcode", "pwd", "pin", "otp", "2fa", "verification code", "auth code",
  "login code", "one time code", "cvv", "card number", "credential", "mnemonic", "recovery phrase", "seed phrase",
  "private key", "secret key", "api key", "access token", "auth token", "api token", "secret",
];
// Words that are a secret only as the whole name or label: "Key" and "token" are, "Cache key" and
// "Token symbol" are not.
const WHOLE_ONLY = ["key", "token", "seed"];
const withPlural = (w: string): string[] => [w, `${w}s`];
const SECRETS = formsOf(Object.fromEntries([...SECRET_WORDS, ...WHOLE_ONLY].map((w) => [w, withPlural(w)])));
const SECRET_LONGEST = longestOf(SECRETS);
const SECRET_PLACES = placesOf(WHOLE_ONLY.flatMap(withPlural), "whole");

// The secret word found in a form field name or label ("api key" for "apiKey"), or null.
export function secretWord(s: string): string | null {
  return findForm(s, SECRETS, SECRET_LONGEST, [], SECRET_PLACES);
}

// ---- mixed scripts ----

// The script groups; a letter of none of them is in the group "other". Letters that are not counted:
// Han, Hiragana, Katakana and Hangul (no Latin look-alikes, and "Dockerを再起動" is a normal label), and
// letters of no script (Common, Inherited), such as the long vowel mark "ー".
const SCRIPT_GROUPS: RegExp[] = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
  /\p{Script=Arabic}/u,
  /\p{Script=Hebrew}/u,
];
const NOT_COUNTED_RE = /[\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

// True when the counted letters of one word come from more than one script group (a Cyrillic "а" in a
// Latin word). Words are split at anything that is not a letter, a mark or a digit; invisible characters
// do not split.
export function mixedScript(s: string): boolean {
  for (const word of s.replace(INVISIBLE_RE, "").normalize("NFKC").split(/[^\p{L}\p{M}\p{N}]+/u)) {
    const groups = new Set<number>();
    for (const c of word) {
      if (!/\p{L}/u.test(c) || NOT_COUNTED_RE.test(c)) continue;
      const g = SCRIPT_GROUPS.findIndex((re) => re.test(c));
      groups.add(g);
      if (groups.size > 1) return true;
    }
  }
  return false;
}
