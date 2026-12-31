// Every file in the product that cuts text into words with a Latin-only class
// ([a-z0-9], \w, [a-zà-ÿ] and the like), and why. The words of a text are
// splitWords' (text-utils.ts), which reads every script: a Latin class finds no
// word at all in a Russian, Hindi or Chinese message, so everything built on it
// treats all such messages as the same empty one, and in a mixed message it
// reads only the English half. A new file with such a split fails here: take
// the words from splitWords (or a tokenizer built on it), or, when the text is
// not prose, list the file with what the text is.
//
// How a cut is found, and what the scan does not see: prose-split-scan.ts.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAY_HOLD_A_LATIN_CLASS, wordSplitsIn, type WordSplits } from "./prose-split-scan.js";

/** Prose, still cut by a Latin-only class: each is to read every script, most by
 *  taking their words from splitWords. */
const TO_FOLD: Readonly<Record<string, string>> = {
  "src/canonical-loop/middlewares/repeat-output.ts": "to fold: the model's reply, compared with its last ones to catch a loop",
  "src/cognition/correction-learning-detect.ts": "the phrase a user says was wrong, looked for in the agent's message: words in other scripts are taken whole beside this cut; what is left is an accented Latin word, looked for only by its ASCII stretches of three letters or more, so `não` is not looked for at all",
  "src/cognition/inside-references.ts": "to fold: a phrase the user and the agent share, compared with the stored ones",
  "src/cognition/language-mirror.ts": "to fold: the words of the user's messages, counted for their style profile",
  "src/drive-mode/quick-commands.ts": "to fold: a spoken message, pressed as a key when its English words are a command: words in another script are dropped first, so `не надо pause` presses play/pause",
  "src/embedding-providers/local.ts": "to fold: any text the local embedder is given",
  "src/memory/cognitive/compression/text-utils.ts": "to fold: capitalised names in a memory's text",
  "src/memory/conduct-rule-sweep.ts": "a stored rule's text, searched for in the user's past messages: this cut takes the ASCII stretches of four letters or more (`orita` out of `señorita`), beside every word with a letter outside ASCII, whole; what is left unsearched is any word or stretch shorter than four characters outside the syllabic scripts (`não`, `без`). A second cut (runs of a-z, 0-9 and @) is not to fold: it is the check in force before supportedBy read every script, kept on purpose so a rule stored before that change keeps the verdict it had (the owner's decision, 2026-12-26)",
  "src/memory/entity-context.ts": "to fold: the user's message, matched against known entities",
  "src/memory/entity-derive.ts": "to fold: a fact's text, read for the names in it",
  "src/memory/index-search/post-process.ts": "to fold: the capitalised words of a search query",
  "src/memory/same-subject.ts": "to fold: a fact's text, matched against another fact's entities",
  "src/memory/utils.ts": "to fold: the @names in a fact's leading label",
  "src/protocols/learned-review-drafting.ts": "to fold: a search query over pending learned procedures",
  "src/protocols/learned-suggestion.ts": "to fold: the user's message, matched against learned protocols",
  "src/protocols/project-markers.ts": "the user's message, read for the project folders it names: names in every script are looked up; what is left is the ASCII trim tried before them, which finds acme-api in `acme-api에서`",
  "src/protocols/search.ts": "to fold: a protocol's text and the query it is searched with",
  "src/server/voice-spoken-approval.ts": "a spoken answer to an approval, each word looked up in an English list of yes words: what is left is that lookup's a-z split, and it can approve nothing it did not read, because a reply with any other letter or a digit in it is never a yes",
  "src/tool-execution/private-content-gate.ts": "to fold: the user's messages, read for the hosts they name: a host in another script is cut to its ASCII tail, so `münchen.de` names nchen.de (splitWords would cut every host at its dots: the class is what has to widen)",
  "src/tool-execution/question-turn.ts": "to fold: the user's message against English verbs, a sentence's first word looked up in a fixed list: words in another script are dropped first, so in `Почему build упал?` the first word is build and the question reads as an order",
  "src/tools/missing-page-leads.ts": "to fold: a web page's link text, matched against a missing page's address",
  "src/voice/voice-session/endpointing.ts": "to fold: the last word the user has spoken, looked up in a list of English words that go on: other letters are dropped first, so `comme ça` ends in a and is waited on",
};

/** No user or model prose in another language is misread here: what the text is instead. */
const NOT_PROSE: Readonly<Record<string, string>> = {
  "src/auto-build/scenario-scorer/android-driver.ts": "text typed into an emulator's field through adb, which takes printable ASCII only; the judge is told which characters were left out",
  "src/chat-ws/connection-log.ts": "ids, frame types and a drop reason the page reports, made safe for a log line",
  "src/data-lineage/secret-values.ts": "the catalogue's credential names, all ASCII, looked for in a message in any language: a letter outside ASCII ends a word, so `password` is found in `密码password是4821`, where splitWords gives one word",
  "src/media-check/reading.ts": "the notes and frame data of a picture or video, searched for long runs of base64 and of ASCII where a coder puts noise: no words are taken",
  "src/routes/bridges/voice-setup/doctor.ts": "the transcript of the voice check's own fixed English sentence, searched for that sentence's words",
  "src/security/secrets/credential-name-words.ts": "the name of a variable or field, read for words like password",
  "src/security/secrets/entropy-detector.ts": "the parts of a camelCase identifier, told from a random key",
  "src/threat/classification.ts": "bank account numbers (IBAN), which are A-Z and 0-9 in every country",
  "src/tool-execution/carried-private.ts": "the bytes of a file that is no text, read as UTF-16 and searched for writing hidden in it: no words are taken. One pattern of three classes, the alphabets, Chinese with Japanese, and Korean, so every script is found by one of them (restricted-call-gate.test.ts hides six)",
  "src/tools/shared/brand-store.ts": "a font family's name, an identifier and not a sentence; a character outside ASCII is dropped from it",
};

const LISTED = { ...TO_FOLD, ...NOT_PROSE };

/** Patterns the scan cannot read, read by a person instead: "file: /pattern/flags"
 *  and what the pattern does. None today. */
const READ_BY_HAND: Readonly<Record<string, string>> = {};

/** A file's unreadable patterns that no one has read by hand, each as a line to act on. */
const unreadableIn = (file: string, { unreadable }: WordSplits, readByHand = READ_BY_HAND): string[] =>
  unreadable
    .filter(({ regex }) => !(`${file}: ${regex}` in readByHand))
    .map(({ regex, line, why }) => `${file}:${line}: cannot read ${regex} (${why}): list it in READ_BY_HAND with what it does, or teach the scan to read it`);

/** The entries read by hand that the scan no longer needs: the pattern is gone, or readable now. */
const noLongerUnread = (scanned: Map<string, WordSplits>, readByHand = READ_BY_HAND): string[] => {
  const unread = new Set([...scanned].flatMap(([file, { unreadable }]) => unreadable.map(({ regex }) => `${file}: ${regex}`)));
  return Object.keys(readByHand).filter((entry) => !unread.has(entry));
};

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return sources(join(dir, e.name));
    return /(?<!\.test|\.test-helper|\.d)\.(?:ts|tsx|js|mjs)$/.test(e.name) ? [join(dir, e.name).replace(/\\/g, "/")] : [];
  });

const scanTree = (): Map<string, WordSplits> =>
  new Map(["src", "public/js"].flatMap(sources).flatMap((file): Array<[string, WordSplits]> => {
    const text = readFileSync(file, "utf-8");
    if (!MAY_HOLD_A_LATIN_CLASS.test(text)) return [];
    const found = wordSplitsIn(file, text);
    return found.cuts.length + found.unreadable.length > 0 ? [[file, found]] : [];
  }));

/** One-line sources, each with the regexes the scan flagged in it on 2026-12-26,
 *  when it read only negated classes and \W as cuts. Data, not to be regenerated
 *  from a later scan: none of these may stop being flagged. */
const ALWAYS_FLAGGED: ReadonlyArray<[code: string, regexes: string[]]> = [
  [String.raw`t.split(/[^a-z]+/)`, [String.raw`/[^a-z]+/`]],
  [String.raw`t.split(/[^a-z]/)`, [String.raw`/[^a-z]/`]],
  [String.raw`t.split(/[^A-Z]+/)`, [String.raw`/[^A-Z]+/`]],
  [String.raw`t.split(/[^a-z]+/i)`, [String.raw`/[^a-z]+/i`]],
  [String.raw`t.split(/[^A-Za-z]+/)`, [String.raw`/[^A-Za-z]+/`]],
  [String.raw`t.split(/[^a-zA-Z0-9]+/)`, [String.raw`/[^a-zA-Z0-9]+/`]],
  [String.raw`t.split(/[^a-z0-9_]+/)`, [String.raw`/[^a-z0-9_]+/`]],
  [String.raw`t.split(/[^a-z0-9'-]+/)`, [String.raw`/[^a-z0-9'-]+/`]],
  [String.raw`t.split(/[^a-z\-']+/)`, [String.raw`/[^a-z\-']+/`]],
  [String.raw`t.split(/[^a-z\]]+/)`, [String.raw`/[^a-z\]]+/`]],
  [String.raw`t.split(/[^\w]+/)`, [String.raw`/[^\w]+/`]],
  [String.raw`t.split(/[^\w']+/)`, [String.raw`/[^\w']+/`]],
  [String.raw`t.split(/[^\w\s]+/)`, [String.raw`/[^\w\s]+/`]],
  [String.raw`t.split(/[^\w'’-]+/)`, [String.raw`/[^\w'’-]+/`]],
  [String.raw`t.split(/\W+/)`, [String.raw`/\W+/`]],
  [String.raw`t.split(/\W/)`, [String.raw`/\W/`]],
  [String.raw`t.split(/\W+/u)`, [String.raw`/\W+/u`]],
  [String.raw`t.split(/(\W+)/)`, [String.raw`/(\W+)/`]],
  [String.raw`t.split(/\s+|\W+/)`, [String.raw`/\s+|\W+/`]],
  [String.raw`t.split(/[\s,]+|[^a-z]+/)`, [String.raw`/[\s,]+|[^a-z]+/`]],
  [String.raw`t.split(/(?:[^a-z0-9]|\d)+/)`, [String.raw`/(?:[^a-z0-9]|\d)+/`]],
  [String.raw`t.split(/_|\W/)`, [String.raw`/_|\W/`]],
  [String.raw`t.split(/[^a-zà-ÿ]+/)`, [String.raw`/[^a-zà-ÿ]+/`]],
  [String.raw`t.split(/[^a-zÀ-ÖØ-öø-ÿ]+/)`, [String.raw`/[^a-zÀ-ÖØ-öø-ÿ]+/`]],
  [String.raw`t.split(/[^a-z\u00c0-\u024f]+/)`, [String.raw`/[^a-z\u00c0-\u024f]+/`]],
  [String.raw`t.split(/[^a-z\xe0-\xff]+/)`, [String.raw`/[^a-z\xe0-\xff]+/`]],
  [String.raw`t.split(/[^\x20-\x7E]+/)`, [String.raw`/[^\x20-\x7E]+/`]],
  [String.raw`t.split(/[^\x00-\x7f]+/)`, [String.raw`/[^\x00-\x7f]+/`]],
  [String.raw`t.split(/[^ -~]+/)`, [String.raw`/[^ -~]+/`]],
  [String.raw`t.split(/[^!-~]+/)`, [String.raw`/[^!-~]+/`]],
  [String.raw`t.split(/[^\p{Script=Latin}]+/u)`, [String.raw`/[^\p{Script=Latin}]+/u`]],
  [String.raw`t.split(/[^\p{ASCII}]+/u)`, [String.raw`/[^\p{ASCII}]+/u`]],
  [String.raw`t.split(/[^\p{sc=Latn}\p{N}]+/u)`, [String.raw`/[^\p{sc=Latn}\p{N}]+/u`]],
  [String.raw`t.split(/[^\p{Script=Latin}\p{Script=Cyrillic}]+/u)`, [String.raw`/[^\p{Script=Latin}\p{Script=Cyrillic}]+/u`]],
  [String.raw`t.split(/[^\u{61}-\u{7a}]+/u)`, [String.raw`/[^\u{61}-\u{7a}]+/u`]],
  [String.raw`t.split(/[^a-zа-яё]+/)`, [String.raw`/[^a-zа-яё]+/`]],
  [String.raw`t.split(/[^a-z\u4e00-\u9fff]+/)`, [String.raw`/[^a-z\u4e00-\u9fff]+/`]],
  [String.raw`t.split(/[^a-z가-힣]+/)`, [String.raw`/[^a-z가-힣]+/`]],
  [String.raw`t.split(/[^a-z\u0900-\u097f]+/)`, [String.raw`/[^a-z\u0900-\u097f]+/`]],
  [String.raw`t.split(/[^a-z\u0600-\u06ff]+/)`, [String.raw`/[^a-z\u0600-\u06ff]+/`]],
  [String.raw`t.split(/[^a-zぁ-んァ-ン一-龥]+/)`, [String.raw`/[^a-zぁ-んァ-ン一-龥]+/`]],
  [String.raw`t.split(/[^a-z\'😀]+/)`, [String.raw`/[^a-z\'😀]+/`]],
  [String.raw`t.split(/[^a-z\_😀]+/)`, [String.raw`/[^a-z\_😀]+/`]],
  [String.raw`t.split(/[^a-z😀]+/u)`, [String.raw`/[^a-z😀]+/u`]],
  [String.raw`t.split(/[^\p{Script=Latin}]+/)`, [String.raw`/[^\p{Script=Latin}]+/`]],
  [String.raw`t.split(/[^a-z\u{e0}]+/)`, [String.raw`/[^a-z\u{e0}]+/`]],
  [String.raw`const CUT = /[^a-z]+/; t.split(CUT)`, [String.raw`/[^a-z]+/`]],
  [String.raw`const CUT = (/\W+/ as RegExp); t.split(CUT)`, [String.raw`/\W+/`]],
  [String.raw`const RE = { cut: /[^a-z]+/ }; t.split(RE.cut)`, [String.raw`/[^a-z]+/`]],
  [String.raw`const RE = { "cut": /[^a-z]+/ } satisfies object; t.split(RE.cut)`, [String.raw`/[^a-z]+/`]],
  [String.raw`class A { cut = /\W+/; w(t) { return t.split(this.cut); } }`, [String.raw`/\W+/`]],
  [String.raw`class A { #cut = /\W+/; w(t) { return t.split(this.#cut); } }`, [String.raw`/\W+/`]],
  [String.raw`class A { static CUT = /[^\w]+/; w(t) { return t.split(A.CUT); } }`, [String.raw`/[^\w]+/`]],
  [String.raw`t.replace(/[^a-z0-9]+/g, " ")`, [String.raw`/[^a-z0-9]+/g`]],
  [String.raw`t.replace(/[^a-z0-9]/gi, "  ")`, [String.raw`/[^a-z0-9]/gi`]],
  [String.raw`t.replace(/\W+/g, " ")`, [String.raw`/\W+/g`]],
  [String.raw`t.replaceAll(/[^\w]/g, " ")`, [String.raw`/[^\w]/g`]],
  ["t.replace(/[^a-z]+/g, ` `)", [String.raw`/[^a-z]+/g`]],
  [String.raw`t.replace(/[^a-z]+/, "\n")`, [String.raw`/[^a-z]+/`]],
  [String.raw`const JUNK = /[^a-z]+/g; t.replace(JUNK, " ")`, [String.raw`/[^a-z]+/g`]],
  [String.raw`t.replace(/[^\p{Script=Latin}]+/gu, " ")`, [String.raw`/[^\p{Script=Latin}]+/gu`]],
  [String.raw`t.replace(/[^a-z ]/g, "")`, [String.raw`/[^a-z ]/g`]],
  [String.raw`t.replace(/[^\w\s]/g, "")`, [String.raw`/[^\w\s]/g`]],
  [String.raw`t.replace(/[^\w\s-]+/g, "")`, [String.raw`/[^\w\s-]+/g`]],
  [String.raw`t.replace(/[^ -~]/g, "")`, [String.raw`/[^ -~]/g`]],
  [String.raw`t.replace(/[^\x20-\x7E]/g, "")`, [String.raw`/[^\x20-\x7E]/g`]],
  [String.raw`t.replace(/[^\p{ASCII}]/gu, "")`, [String.raw`/[^\p{ASCII}]/gu`]],
  [String.raw`t.split(/\s+/).map((w) => w.replace(/[^a-z]/g, ""))`, [String.raw`/[^a-z]/g`]],
  [String.raw`t.split(" ").map((w) => w.replace(/\W/g, ""))`, [String.raw`/\W/g`]],
  [String.raw`t.split(' ').map((w) => w.replaceAll(/[^\w]/g, ""))`, [String.raw`/[^\w]/g`]],
  [String.raw`const JUNK = /\W+/g; const words = t.split(/\s/).map((w) => w.replace(JUNK, ""))`, [String.raw`/\W+/g`]],
  [String.raw`t.match(/[a-z]+/g)`, [String.raw`/[a-z]+/g`]],
  [String.raw`t.match(/[a-z]{4,}/g)`, [String.raw`/[a-z]{4,}/g`]],
  [String.raw`t.match(/[a-z]*[A-Z]+/g)`, [String.raw`/[a-z]*[A-Z]+/g`]],
  [String.raw`t.match(/\b[a-z0-9]{3,20}\b/gi)`, [String.raw`/\b[a-z0-9]{3,20}\b/gi`]],
  [String.raw`t.matchAll(/[A-Za-z]+/g)`, [String.raw`/[A-Za-z]+/g`]],
  [String.raw`WORD = /[\w]+/g`, [String.raw`/[\w]+/g`]],
  [String.raw`const WORD = /[A-Z][a-z]+/g`, [String.raw`/[A-Z][a-z]+/g`]],
  [String.raw`t.match(/[\w']+/g)`, [String.raw`/[\w']+/g`]],
  [String.raw`t.match(/\w+/g)`, [String.raw`/\w+/g`]],
  [String.raw`t.match(/\b\w{3,}\b/g)`, [String.raw`/\b\w{3,}\b/g`]],
  [String.raw`t.match(/\b\w+\b/g)`, [String.raw`/\b\w+\b/g`]],
  [String.raw`t.match(/#\w+/g)`, [String.raw`/#\w+/g`]],
  [String.raw`t.match(/@[a-z]+/g)`, [String.raw`/@[a-z]+/g`]],
  [String.raw`t.match(/(?:^|\s)@(\w+)/g)`, [String.raw`/(?:^|\s)@(\w+)/g`]],
  [String.raw`t.match(/(?<=\s)\w+/g)`, [String.raw`/(?<=\s)\w+/g`]],
  [String.raw`t.match(/(?<name>[A-Z][a-z]+)/g)`, [String.raw`/(?<name>[A-Z][a-z]+)/g`]],
  [String.raw`t.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g)`, [String.raw`/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g`]],
  [String.raw`t.match(/[a-z]+(?:'[a-z]+)?/g)`, [String.raw`/[a-z]+(?:'[a-z]+)?/g`]],
  [String.raw`t.match(/[a-z]+(?:-[a-z]+)*/g)`, [String.raw`/[a-z]+(?:-[a-z]+)*/g`]],
  [String.raw`t.match(/[a-z]+(?:['’-][a-z]+)*/gi)`, [String.raw`/[a-z]+(?:['’-][a-z]+)*/gi`]],
  [String.raw`t.match(/[a-z]+\.\s[a-z]+/g)`, [String.raw`/[a-z]+\.\s[a-z]+/g`]],
  [String.raw`t.match(/[a-z]+[ ][a-z]+/g)`, [String.raw`/[a-z]+[ ][a-z]+/g`]],
  [String.raw`t.match(/[a-z]+[0-9]*/g)`, [String.raw`/[a-z]+[0-9]*/g`]],
  [String.raw`t.match(/[a-zà-ÿ]+/g)`, [String.raw`/[a-zà-ÿ]+/g`]],
  [String.raw`t.match(/[\p{Script=Latin}]+/gu)`, [String.raw`/[\p{Script=Latin}]+/gu`]],
  [String.raw`t.match(/[\p{ASCII}]+/gu)`, [String.raw`/[\p{ASCII}]+/gu`]],
  [String.raw`t.match(/[\x21-\x7e]+/g)`, [String.raw`/[\x21-\x7e]+/g`]],
  [String.raw`t.match(/[a-zа-я]+/g)`, [String.raw`/[a-zа-я]+/g`]],
  [String.raw`t.match(/[a-z\'😀]+/g)`, [String.raw`/[a-z\'😀]+/g`]],
  [String.raw`t.split(/\W+/).join(" ").match(/[a-z]+/g)`, [String.raw`/\W+/`, String.raw`/[a-z]+/g`]],
];

/** Flagged then and rightly not now: a literal backslash followed by a W, as in a
 *  Windows path, which that scan took for the class \W. It cuts no word. */
const NO_LONGER_FLAGGED = [String.raw`t.split(/\\W/)`];

describe("Latin-only word splits", () => {
  it("are only in the files listed here, and every listed file still has one", () => {
    const scanned = scanTree();
    expect([...scanned].flatMap(([file, splits]) => unreadableIn(file, splits)), "patterns the scan could not read").toEqual([]);
    expect(noLongerUnread(scanned), "read by hand, but gone or readable now: remove its line").toEqual([]);
    const found = new Map([...scanned].filter(([, { cuts }]) => cuts.length > 0));
    const unlisted = [...found].filter(([file]) => !(file in LISTED)).map(([file, { cuts }]) => `${file}: ${cuts.join("  ")}`);
    expect(unlisted, "takes words with a Latin-only class: use splitWords (src/memory/text-utils.ts)").toEqual([]);
    expect(Object.keys(LISTED).filter((file) => !found.has(file)), "listed, but no longer has such a split: remove its line").toEqual([]);
  }, 60_000);

  it.each([
    ["a split", String.raw`t.toLowerCase().split(/[^a-z0-9]+/)`],
    ["a split at \\W", String.raw`t.split(/\W+/)`],
    ["a split by a named regex", String.raw`const CUT = /[^a-z0-9]+/; t.split(CUT)`],
    ["everything else made a space", String.raw`t.replace(/[^a-z0-9]+/g, " ").split(" ")`],
    ["everything but letters and spaces dropped", String.raw`t.replace(/[^\w\s]/g, "")`],
    ["words cut at spaces, then cleaned", String.raw`t.split(/\s+/).map((w) => w.replace(/[^a-z']/g, ""))`],
    ["a match of words", String.raw`t.match(/[a-z]{4,}/g)`],
    ["a match by a named regex", String.raw`const WORD = /\b\w{3,}\b/g; t.match(WORD)`],
    ["a match of capitalised names", String.raw`t.match(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\b/g)`],
    ["a match of hashtags", String.raw`t.match(/#\w+/g)`],
    ["a match of hyphenated words", String.raw`t.match(/[a-z]+(?:-[a-z]+)*/g)`],
    ["a match of words with an apostrophe", String.raw`t.match(/[a-z]+(?:'[a-z]+)?/g)`],
    ["a match of words with either", String.raw`t.match(/\b[a-z]+(?:['’-][a-z]+)*\b/gi)`],
    ["a split widened to Latin-1", String.raw`t.split(/[^a-z0-9à-ÿ]+/)`],
    ["a split widened to Latin-1 by code", String.raw`t.split(/[^a-z0-9\u00e0-\u00ff]+/)`],
    ["a split widened to the Latin script", String.raw`t.split(/[^\p{Script=Latin}0-9]+/u)`],
    ["a split widened to one more script", String.raw`t.split(/[^a-zа-я0-9]+/)`],
    ["everything outside printable ASCII dropped", String.raw`t.replace(/[^\x20-\x7E]/g, "")`],
    ["a split by an object's regex", String.raw`const RE = { cut: /[^a-z0-9]+/ } as const; t.split(RE.cut)`],
    ["a split by a static property", String.raw`class A { static CUT = /[^a-z]+/; words(t) { return t.split(A.CUT); } }`],
    ["a split by a private property", String.raw`class A { #cut = /[^a-z]+/; words(t) { return t.split(this.#cut); } }`],
    ["a replace by an object's regex", String.raw`const RE = { junk: /[^a-z0-9]+/g }; t.replace(RE.junk, " ")`],
    ["a match by an object's regex", String.raw`const RE = { word: /[a-z]+/g }; t.match(RE.word)`],
    ["words cut at a space string, then cleaned", String.raw`t.split(" ").map((w) => w.replace(/[^a-z]/g, ""))`],
    ["a split at \\W held in a class", String.raw`t.split(/[\W_]+/)`],
    ["a class of \\W made a space", String.raw`t.replace(/[\W_]+/g, " ")`],
    ["words cut at spaces, then cleaned by a class of \\W", String.raw`t.split(/\s+/).map((w) => w.replace(/[\W_]/g, ""))`],
    ["a split at \\W beside one more script", String.raw`t.split(/[\Wа-я]+/)`],
    ["a split at \\P{ASCII}", String.raw`t.split(/\P{ASCII}+/u)`],
    ["a split at \\P{ASCII} held in a class", String.raw`t.split(/[\P{ASCII}\s]+/u)`],
    ["a split at all but the Latin script", String.raw`t.split(/\P{Script=Latin}+/u)`],
    ["a split at all but the Latin script, by its short name", String.raw`t.split(/\P{sc=Latn}+/u)`],
    ["everything outside \\p{ASCII} made a space", String.raw`t.replace(/[^\p{ASCII}]/gu, " ")`],
    ["everything outside \\p{ASCII} dropped", String.raw`t.replace(/\P{ASCII}/gu, "")`],
    ["a split at all but ASCII by \\x code", String.raw`t.split(/[^\x00-\x7F]+/)`],
    ["a split at all but ASCII by \\u code", String.raw`t.split(/[^\u0000-\u007f]+/)`],
    ["a split at all but ASCII by \\u{} code", String.raw`t.split(/[^\u{0}-\u{7f}]+/u)`],
    ["a split at every character above ASCII", String.raw`t.split(/[\u0080-\uffff]+/)`],
    ["a match of printable ASCII", String.raw`t.match(/[\x21-\x7e]+/g)`],
    ["a match of printable ASCII, written out", String.raw`t.match(/[!-~]+/g)`],
    ["a match of \\p{ASCII}", String.raw`t.match(/\p{ASCII}+/gu)`],
    ["a match of the Latin script", String.raw`t.match(/\p{Script=Latin}+/gu)`],
    ["a match of all but \\W", String.raw`t.match(/[^\W\d_]+/g)`],
    ["a slug's class used to make spaces", String.raw`slug.replace(/[\W_]+/g, " ")`],
    ["a split keeping an emoji and an escape only a pattern without u may hold", String.raw`t.split(/[^a-z\'😀]+/)`],
    ["the same with another such escape", String.raw`t.split(/[^a-z\_😀]+/)`],
    ["a split keeping an emoji, by the u flag", String.raw`t.split(/[^a-z'😀]+/u)`],
    ["a split keeping an emoji and an underscore, by the u flag", String.raw`t.split(/[^a-z_😀]+/u)`],
    ["a split at \\W or an emoji, without the u flag", String.raw`t.split(/[\W\_😀]+/)`],
    ["a file name's parts", String.raw`fileName.split(/[\W_]+/)`],
  ])("the scan sees %s", (_shape, code) => {
    expect(wordSplitsIn("sample.ts", code)).toEqual({ cuts: [expect.any(String)], unreadable: [] });
    expect(code, "the tree scan skips a file holding only this").toMatch(MAY_HOLD_A_LATIN_CLASS);
  });

  it.each([
    ["a split that reads every script", String.raw`t.split(/[^\p{L}\p{M}\p{N}]+/u)`],
    ["a split at spaces", String.raw`t.split(/\s+/)`],
    ["a slug", String.raw`t.replace(/[^a-z0-9]+/g, "-")`],
    ["a file extension", String.raw`ext.replace(/[^a-z0-9]/gi, "")`],
    ["snake_case names", String.raw`t.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)`],
    ["hostnames", String.raw`t.match(/\b[a-z0-9-]+(?:\.[a-z]{2,})+\b/gi)`],
    ["a letter count", String.raw`t.match(/[A-Z]/g)`],
    ["a hex colour", String.raw`t.match(/#[0-9a-f]{6}/gi)`],
    ["an escaped bracket", String.raw`t.split(/\[|\]/)`],
    ["an object's regex that reads every script", String.raw`const RE = { cut: /[^\p{L}\p{N}]+/u }; t.split(RE.cut)`],
    ["a negated class that keeps \\p{L} beside \\w", String.raw`t.split(/[^\w\p{L}]+/u)`],
    ["\\W beside \\p{L}, which cuts out every script's letters and keeps no word", String.raw`t.split(/[\W\p{L}]+/u)`],
    ["a split at \\P{L}", String.raw`t.split(/\P{L}+/u)`],
    ["a match of \\p{L}", String.raw`t.match(/\p{L}+/gu)`],
    ["a match of capitalised names in every script", String.raw`t.match(/\p{Lu}\p{L}+/gu)`],
    ["a match of all but spaces", String.raw`t.match(/[^\s]+/g)`],
    ["a split at one other script", String.raw`t.split(/[\u4e00-\u9fff]+/)`],
    ["a match of all but one other script", String.raw`t.match(/[^\u4e00-\u9fff]+/g)`],
    ["a split at punctuation", String.raw`t.split(/[\s,.;:!?。、]+/)`],
    ["emoji dropped", String.raw`t.replace(/[\u{1F300}-\u{1FAFF}😀-😎]/gu, "")`],
    ["a split at an emoji and an escape only a pattern without u may hold", String.raw`t.split(/[\'😀]+/)`],
    ["a split at an emoji, by the u flag", String.raw`t.split(/['😀]+/u)`],
    ["an escaped backslash before a p{}, without the u flag", String.raw`t.split(/[\\p{L}]+/)`],
    ["an escaped backslash before a W", String.raw`t.split(/\\W/)`],
    ["a slug by a class of \\W", String.raw`t.replace(/[\W_]+/g, "-")`],
  ])("the scan passes %s", (_shape, code) => {
    expect(wordSplitsIn("sample.ts", code)).toEqual({ cuts: [], unreadable: [] });
  });

  it.each(ALWAYS_FLAGGED)("the scan still flags %s", (code, regexes) => {
    const { cuts, unreadable } = wordSplitsIn("sample.ts", code);
    expect([...cuts, ...unreadable.map(({ regex }) => regex)]).toEqual(regexes);
    expect(code, "the tree scan skips a file holding only this").toMatch(MAY_HOLD_A_LATIN_CLASS);
  });

  it.each(NO_LONGER_FLAGGED)("the scan no longer flags %s", (code) => {
    expect(wordSplitsIn("sample.ts", code)).toEqual({ cuts: [], unreadable: [] });
  });

  it.each([
    ["an emoji range without the u flag", String.raw`/[^a-z😀-😎]+/`],
    ["an escape the u flag refuses, beside an emoji", String.raw`/[^a-z\'😀]+/u`],
    ["another such escape", String.raw`/[^a-z\_😀]+/u`],
    ["the same escape in a class that keeps no letter", String.raw`/[\'😀]+/u`],
    ["a \\p{} without the u flag, which is the letter p", String.raw`/[^\p{L}]+/`],
  ])("reports %s by file and line, and scans on", (_shape, regex) => {
    const found = wordSplitsIn("sample.ts", `const a = 1;\nt.split(${regex});\nt.split(/[^a-z]+/);`);
    expect(found).toEqual({ cuts: ["/[^a-z]+/"], unreadable: [{ regex, line: 2, why: expect.any(String) }] });
    const [message, ...more] = unreadableIn("src/sample.ts", found);
    expect(more).toEqual([]);
    expect(message).toContain(`src/sample.ts:2: cannot read ${regex} (`);
    expect(message).toContain("list it in READ_BY_HAND with what it does, or teach the scan to read it");
  });

  it.each([
    ["a \\p{} class without the u flag", String.raw`t.split(/[^\p{L}]+/)`, 1],
    ["a \\P{} class without the u flag", String.raw`t.split(/[\P{L}]+/)`, 1],
    ["a \\p{} class with the u flag", String.raw`t.split(/[^\p{L}]+/u)`, 0],
  ])("the tree scan parses a file whose only regex is %s", (_shape, code, unreadable) => {
    expect(code, "the tree scan skips a file holding only this").toMatch(MAY_HOLD_A_LATIN_CLASS);
    const found = wordSplitsIn("sample.ts", code);
    expect(found.cuts).toEqual([]);
    expect(found.unreadable).toHaveLength(unreadable);
  });

  it("reports an unreadable word match and an unreadable named regex once each", () => {
    const code = String.raw`t.match(/[a-z😀-😎]+/g);
const CUT = /[^a-z😀-😎]+/;
t.split(CUT); u.split(CUT);`;
    expect(wordSplitsIn("sample.ts", code)).toMatchObject({ cuts: [], unreadable: [{ line: 1 }, { line: 2 }] });
  });

  it("skips a file with no regex and no class spelled in it, and finds nothing in one it parses", () => {
    const code = `export const greeting = "hello there";\nexport const words = (t) => splitWords(t);`;
    expect(code).not.toMatch(MAY_HOLD_A_LATIN_CLASS);
    expect(wordSplitsIn("sample.ts", code)).toEqual({ cuts: [], unreadable: [] });
  });

  it("does not take a cut written in a comment or a string for one in the code", () => {
    const code = String.raw`// t.split(/[^a-z]+/)
const example = "t.split(/[^a-z]+/)";`;
    expect(code, "the file is parsed, so the parse has to tell").toMatch(MAY_HOLD_A_LATIN_CLASS);
    expect(wordSplitsIn("sample.ts", code)).toEqual({ cuts: [], unreadable: [] });
  });

  it("lists a file's cuts in the order they are made, each as it is written", () => {
    const code = String.raw`a.split(/\W+/u); b.split(/\s+/); c.replace(/[^a-z]+/gi, " "); d.match(/[a-z]{3,}/g);`;
    expect(wordSplitsIn("sample.ts", code).cuts).toEqual([String.raw`/\W+/u`, "/[^a-z]+/gi", "/[a-z]{3,}/g"]);
  });

  it("flags a held regex where it cuts text, not where it is only held or asked", () => {
    const held = "const CUT = /[^a-z]+/;";
    expect(wordSplitsIn("sample.ts", `${held} CUT.exec(t);`).cuts).toEqual([]);
    expect(wordSplitsIn("sample.ts", `${held} t.split(CUT);`).cuts).toEqual(["/[^a-z]+/"]);
  });

  it("flags a word match only with the g flag, without which it takes one word", () => {
    expect(wordSplitsIn("sample.ts", "t.match(/[a-z]+/)").cuts).toEqual([]);
    expect(wordSplitsIn("sample.ts", "t.match(/[a-z]+/g)").cuts).toEqual(["/[a-z]+/g"]);
  });

  it("flags a clean-up to Latin letters beside a split at spaces, not one in another function", () => {
    const split = `const parts = t.split(" ");`;
    const clean = `const id = name.replace(/[^a-z]/g, "");`;
    expect(wordSplitsIn("sample.ts", `function a(t, name) { ${split} ${clean} }`).cuts).toEqual(["/[^a-z]/g"]);
    expect(wordSplitsIn("sample.ts", `function a(t) { ${split} } function b(name) { ${clean} }`).cuts).toEqual([]);
  });

  it("asks every regex a name holds in the file, so a harmless one does not hide a cut", () => {
    const code = String.raw`function a(t) { const CUT = /[^a-z]+/; return t.split(CUT); }
function b(t) { const CUT = /\s+/; return t; }`;
    expect(wordSplitsIn("sample.ts", code).cuts).toEqual(["/[^a-z]+/"]);
  });

  it("reports the same unreadable pattern at each line it is written on", () => {
    const code = String.raw`t.split(/[^\p{L}]+/);
u.split(/[^\p{L}]+/);`;
    expect(wordSplitsIn("sample.ts", code).unreadable.map(({ line }) => line)).toEqual([1, 2]);
  });

  it("lets a pattern read by hand pass in the file it is listed for, and in no other", () => {
    const found = wordSplitsIn("src/a.ts", String.raw`t.split(/[^\p{L}]+/)`);
    const table = { [String.raw`src/a.ts: /[^\p{L}]+/`]: "a sample" };
    expect(unreadableIn("src/a.ts", found, table)).toEqual([]);
    expect(unreadableIn("src/b.ts", found, table)).toHaveLength(1);
  });

  it("names a read-by-hand entry whose pattern is gone or can be read now", () => {
    const scanned = new Map([
      ["src/a.ts", wordSplitsIn("src/a.ts", String.raw`t.split(/[^\p{L}]+/)`)],
      ["src/b.ts", wordSplitsIn("src/b.ts", String.raw`t.split(/[^\p{L}]+/u)`)],
    ]);
    const needed = String.raw`src/a.ts: /[^\p{L}]+/`;
    const readable = String.raw`src/b.ts: /[^\p{L}]+/u`;
    const gone = "src/c.ts: /[^a-z😀-😎]+/";
    expect(noLongerUnread(scanned, { [needed]: "", [readable]: "", [gone]: "" })).toEqual([readable, gone]);
  });

  it("has no file listed both as prose and as not prose", () => {
    expect(Object.keys(TO_FOLD).filter((file) => file in NOT_PROSE)).toEqual([]);
  });
});
