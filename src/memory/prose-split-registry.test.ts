// Every file in the product that cuts text into words with a Latin-only class
// ([a-z0-9], \w, [a-zà-ÿ] and the like), and why. The words of a text are
// splitWords' (text-utils.ts), which reads every script: a Latin class finds no
// word at all in a Russian, Hindi or Chinese message, so everything built on it
// treats all such messages as the same empty one, and in a mixed message it
// reads only the English half. A new file with such a split fails here: take
// the words from splitWords (or a tokenizer built on it), or, when the text is
// not prose, list the file with what the text is.
//
// The scan reads the syntax tree and knows four shapes. A class is Latin-only
// when it holds m and z but not a letter of every sampled script, however it is
// written (a-z, \w, à-ÿ, \x20-\x7E).
//   split    .split(/[^a-z0-9]+/)
//   spaced   .replace(/[^a-z0-9]+/g, " "), or with "" when the class keeps spaces
//   match    a global regex that is nothing but a word or a run of words:
//            /[a-z]{4,}/g, /\b\w{3,}\b/g, /#\w+/g, /[a-z]+(?:['-][a-z]+)*/g
//   cleaned  .replace(/[^a-z']/g, "") beside a .split at spaces, which empties
//            the words that split had found
// The regex may be written in the call, or held in the same file by a const, an
// object's property or a class's property.
//
// It does not see: a regex imported from another file, taken out of an array or
// built with `new RegExp`; a script held in a string; a slug (cut to "-" or
// "_"); a text squashed to its Latin letters with no split beside it; a replace
// whose second argument is a function or a variable; a pattern without the g
// flag (one word, or a .test); a count of letters; a word pattern with other
// literals in it; or a list of English words matched without any class.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/** Prose, still cut by a Latin-only class: each is to read every script, most by
 *  taking their words from splitWords. */
const TO_FOLD: Readonly<Record<string, string>> = {
  "src/auto-build/chunk-review/gates.ts": "to fold: the words of a removed spec line, looked for in the line that replaced it",
  "src/calendar/plans.ts": "to fold: event titles, compared to tell whether two events are the same plan",
  "src/canonical-loop/middlewares/repeat-output.ts": "to fold: the model's reply, compared with its last ones to catch a loop",
  "src/cognition/correction-learning-detect.ts": "to fold: the words of a user's correction, looked for in what the agent said",
  "src/cognition/inside-references.ts": "to fold: a phrase the user and the agent share, compared with the stored ones",
  "src/cognition/language-mirror.ts": "to fold: the words of the user's messages, counted for their style profile",
  "src/drive-mode/quick-commands.ts": "to fold: a spoken message, pressed as a key when its English words are a command: words in another script are dropped first, so `не надо pause` presses play/pause",
  "src/embedding-providers/local.ts": "to fold: any text the local embedder is given",
  "src/memory/cognitive/compression/text-utils.ts": "to fold: capitalised names in a memory's text",
  "src/memory/conduct-rule-sweep.ts": "to fold: a rule's words, searched for in the user's past messages",
  "src/memory/entity-context.ts": "to fold: the user's message, matched against known entities",
  "src/memory/entity-derive.ts": "to fold: a fact's text, read for the names in it",
  "src/memory/index-facts-invalidate.ts": "to fold: a fact's numbers and negations",
  "src/memory/index-search/post-process.ts": "to fold: the capitalised words of a search query",
  "src/memory/promotion-gate.ts": "to fold: a proposed memory and the user's words behind it",
  "src/memory/same-subject.ts": "to fold: a fact's text, matched against another fact's entities",
  "src/memory/utils.ts": "to fold: the @names in a fact's leading label",
  "src/protocols/index.ts": "to fold: the hashtags of a caption, counted against the limit",
  "src/protocols/learned-review-drafting.ts": "to fold: a search query over pending learned procedures",
  "src/protocols/learned-suggestion.ts": "to fold: the user's message, matched against learned protocols",
  "src/protocols/packs/composer-text.ts": "to fold: the hashtags of a post, counted",
  "src/protocols/project-markers.ts": "to fold: the user's message, read for the project folders it names",
  "src/protocols/search.ts": "to fold: a protocol's text and the query it is searched with",
  "src/server/voice-spoken-approval.ts": "to fold: a spoken answer to an approval: words in another script are dropped before every word is checked to be a yes, so `Yes, 不要删除` approves",
  "src/tool-execution/private-content-gate.ts": "to fold: the user's messages, read for the hosts they name: a host in another script is cut to its ASCII tail, so `münchen.de` names nchen.de (splitWords would cut every host at its dots: the class is what has to widen)",
  "src/tool-execution/question-turn.ts": "to fold: the user's message against English verbs, a sentence's first word looked up in a fixed list: words in another script are dropped first, so in `Почему build упал?` the first word is build and the question reads as an order",
  "src/tools/missing-page-leads.ts": "to fold: a web page's link text, matched against a missing page's address",
  "src/voice/text-cleaning.ts": "to fold: the text a local voice is to speak: every letter outside ASCII is deleted, so `señor` is spoken as seor and no Russian word is spoken",
  "src/voice/voice-session/endpointing.ts": "to fold: the last word the user has spoken, looked up in a list of English words that go on: other letters are dropped first, so `comme ça` ends in a and is waited on",
};

/** No user or model prose in another language is misread here: what the text is instead. */
const NOT_PROSE: Readonly<Record<string, string>> = {
  "src/auto-build/scenario-scorer/android-driver.ts": "text typed into an emulator's field through adb, which takes printable ASCII only; the judge is told which characters were left out",
  "src/chat-ws/connection-log.ts": "ids, frame types and a drop reason the page reports, made safe for a log line",
  "src/routes/bridges/voice-setup/doctor.ts": "the transcript of the voice check's own fixed English sentence, searched for that sentence's words",
  "src/security/secrets/credential-name-words.ts": "the name of a variable or field, read for words like password",
  "src/security/secrets/entropy-detector.ts": "the parts of a camelCase identifier, told from a random key",
  "src/tools/shared/brand-store.ts": "a font family's name, an identifier and not a sentence; a character outside ASCII is dropped from it",
};

const LISTED = { ...TO_FOLD, ...NOT_PROSE };

const APOSTROPHES_AND_HYPHENS = /^(?:\\?-|['’])+$/;

interface CharClass { negated: boolean; body: string }

/** A regex's source with each character class put through `write`. An escaped
 *  bracket opens no class. */
const rewriteClasses = (source: string, write: (c: CharClass) => string): string =>
  source.replace(/\\.|\[(\^?)((?:\\.|[^\]\\])*)\]/g, (whole: string, not?: string, body?: string) =>
    body === undefined ? whole : write({ negated: not === "^", body }));

function classesOf(source: string): CharClass[] {
  const classes: CharClass[] = [];
  rewriteClasses(source, (c) => { classes.push(c); return ""; });
  return classes;
}

/** Whether a class with this body holds a character. */
const holds = (body: string, char: string): boolean =>
  new RegExp(`[${body}]`, /\\[pPu]\{/.test(body) ? "u" : "").test(char);

/** A letter each of Cyrillic, Devanagari, Arabic, Chinese, Japanese and Korean. */
const OTHER_SCRIPTS = ["я", "म", "ب", "药", "あ", "한"];

/** A class body that holds the Latin alphabet and not every other script. */
const latinOnly = (body: string): boolean =>
  ["mz", "MZ"].some((pair) => [...pair].every((c) => holds(body, c))) && !OTHER_SCRIPTS.every((c) => holds(body, c));

/** The bodies of a regex's negated Latin-only classes: what is left of a text
 *  when the regex cuts out the rest. \W is [^\w]. */
function keptByNegation(source: string): string[] {
  const bodies = classesOf(source).filter((c) => c.negated && latinOnly(c.body)).map((c) => c.body);
  if (/\\W/.test(rewriteClasses(source, () => ""))) bodies.push("\\w");
  return bodies;
}

/** The pattern is one word or a run of them: Latin letter classes, spaces, a
 *  sentence's full stop and word edges, with at most a # or @ in front, and an
 *  apostrophe or hyphen inside a word (`(?:-[a-z]+)*`). Any other literal (an
 *  underscore, a colon, a dot inside a hostname) makes it a pattern for
 *  something with a syntax of its own. */
function isWordRun(source: string): boolean {
  const plain = ({ negated, body }: CharClass) =>
    !negated && (latinOnly(body) || /^(?:\\s|\s|0-9|\\d)+$/.test(body) || APOSTROPHES_AND_HYPHENS.test(body));
  if (!classesOf(source).every(plain)) return false;
  const flat = rewriteClasses(source, ({ body }) => (latinOnly(body) ? "\\w" : APOSTROPHES_AND_HYPHENS.test(body) ? "-" : ""))
    .replace(/\(\?<\w+>/g, "(")
    .replace(/\\\.\\s/g, "")
    .replace(/['’]/g, "")
    .replace(/(\((?:\?:)?)\\?-\??(?=\\w)/g, "$1");
  if (!/\\w(?:[+*]|\{\d)/.test(flat)) return false;
  const literals = flat
    .replace(/\\[wbBsd]/g, "")
    .replace(/\{\d+(?:,\d*)?\}/g, "")
    .replace(/\(\?(?:[:=!]|<[=!])/g, "")
    .replace(/[()|^$?*+\s]/g, "");
  return /^[#@]?$/.test(literals);
}

/** The top-level statement or class member a node is in splits text at spaces. */
function besideSplitAtSpaces(node: ts.Node): boolean {
  let owner = node;
  while (owner.parent && !ts.isSourceFile(owner.parent) && !ts.isClassLike(owner.parent)) owner = owner.parent;
  return /\.split\((?:\/\\s|(["']) \1)/.test(owner.getText());
}

/** The expression under any parentheses, `as` and `satisfies`. */
function bare(node: ts.Expression): ts.Expression {
  let inner = node;
  while (ts.isParenthesizedExpression(inner) || ts.isAsExpression(inner) || ts.isSatisfiesExpression(inner)) inner = inner.expression;
  return inner;
}

/** The regexes in a source file that cut text into words by a Latin-only class. */
function latinWordSplits(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // By the name of the const or property that holds them: `CUT`, `WORDS.cut`, `this.cut`.
  const named = new Map<string, ts.RegularExpressionLiteral[]>();
  const found: string[] = [];
  const each = (node: ts.Node, visit: (n: ts.Node) => void): void => {
    visit(node);
    ts.forEachChild(node, (child) => each(child, visit));
  };
  const body = (regex: ts.RegularExpressionLiteral) => regex.text.slice(1, regex.text.lastIndexOf("/"));

  each(source, (n) => {
    if (!(ts.isVariableDeclaration(n) || ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) || !n.initializer) return;
    const held = bare(n.initializer);
    if (!ts.isRegularExpressionLiteral(held)) return;
    if (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name) || ts.isStringLiteral(n.name)) {
      named.set(n.name.text, [...(named.get(n.name.text) ?? []), held]);
    }
  });
  const regexesOf = (arg: ts.Expression): ts.RegularExpressionLiteral[] => {
    const inner = bare(arg);
    if (ts.isRegularExpressionLiteral(inner)) return [inner];
    const name = ts.isIdentifier(inner) ? inner.text : ts.isPropertyAccessExpression(inner) ? inner.name.text : "";
    return named.get(name) ?? [];
  };
  each(source, (n) => {
    if (ts.isRegularExpressionLiteral(n)) {
      const call = n.parent;
      const rewrites = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && /^(?:split|replace|replaceAll)$/.test(call.expression.name.text);
      const global = n.text.slice(n.text.lastIndexOf("/")).includes("g");
      if (!rewrites && global && isWordRun(body(n))) found.push(n.text);
    }
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const [arg, by] = n.arguments;
    if (!arg) return;
    const method = n.expression.name.text;
    for (const regex of regexesOf(arg)) {
      const kept = keptByNegation(body(regex));
      if (kept.length === 0) continue;
      if (method === "split") found.push(regex.text);
      if (!/^replace(?:All)?$/.test(method) || !by || !ts.isStringLiteralLike(by)) continue;
      const keepsSpaces = kept.some((k) => holds(k, " "));
      if (/^\s+$/.test(by.text) || (by.text === "" && (keepsSpaces || besideSplitAtSpaces(n)))) found.push(regex.text);
    }
  });
  return found;
}

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return sources(join(dir, e.name));
    return /(?<!\.test|\.test-helper|\.d)\.(?:ts|tsx|js|mjs)$/.test(e.name) ? [join(dir, e.name).replace(/\\/g, "/")] : [];
  });

const splitters = (): Map<string, string[]> =>
  new Map(["src", "public/js"].flatMap(sources).flatMap((file): Array<[string, string[]]> => {
    const text = readFileSync(file, "utf-8");
    if (!/a-z|A-Z|\\[wWxu]| -~|Latin/.test(text)) return [];
    const found = latinWordSplits(file, text);
    return found.length > 0 ? [[file, found]] : [];
  }));

describe("Latin-only word splits", () => {
  it("are only in the files listed here, and every listed file still has one", () => {
    const found = splitters();
    const unlisted = [...found].filter(([file]) => !(file in LISTED)).map(([file, regexes]) => `${file}: ${regexes.join("  ")}`);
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
  ])("the scan sees %s", (_shape, code) => {
    expect(latinWordSplits("sample.ts", code)).toHaveLength(1);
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
  ])("the scan passes %s", (_shape, code) => {
    expect(latinWordSplits("sample.ts", code)).toEqual([]);
  });
});
