// Finds the places in a source text that cut prose into words with a Latin-only
// class. Support for a build check, not app behaviour: prose-split-registry.test.ts
// runs it over the tree, and nothing in the product may import it.
//
// The scan reads the syntax tree and knows four shapes. A class is Latin-only
// when it holds m and z but not a letter of every sampled script, however it is
// written (a-z, \w, à-ÿ, \x20-\x7E, \p{ASCII}, \p{Script=Latin}), and a class of
// everything else is the same class turned round: [\W_] is [^a-zA-Z0-9], \P{ASCII}
// is [^\x00-\x7F]. A class that cuts out every script's letters, the Latin ones
// too ([\W\p{L}]), leaves no word in any script and is not one of these.
//   split    .split(/[^a-z0-9]+/)
//   spaced   .replace(/[^a-z0-9]+/g, " "), or with "" when the class keeps spaces
//   match    a global regex that is nothing but a word or a run of words:
//            /[a-z]{4,}/g, /\b\w{3,}\b/g, /#\w+/g, /[a-z]+(?:['-][a-z]+)*/g
//   cleaned  .replace(/[^a-z']/g, "") beside a .split at spaces, which empties
//            the words that split had found
// The regex may be written in the call, or held in the same file by a const, an
// object's property or a class's property.
//
// A class is asked about with its literal's own flags. A pattern that cannot be
// asked (the engine refuses the class, or it holds a \p{} or \u{} without the u
// flag that gives it its meaning) is reported as unreadable, by line, and never
// stops the scan of the rest.
//
// It does not see: a regex imported from another file, taken out of an array or
// built with `new RegExp`; a script held in a string; a slug (cut to "-" or
// "_"); a text squashed to its Latin letters with no split beside it; a replace
// whose second argument is a function or a variable; a pattern without the g
// flag (one word, or a .test); a count of letters; a word pattern with other
// literals in it; or a list of English words matched without any class.
import ts from "typescript";

const APOSTROPHES_AND_HYPHENS = /^(?:\\?-|['’])+$/;

/** `flags` are the literal's own, less g and y, which say where a match starts. */
interface CharClass { negated: boolean; body: string; flags: string }

/** A regex literal's pattern and flags. */
interface Pattern { source: string; flags: string }

function patternOf(regex: ts.RegularExpressionLiteral): Pattern {
  const end = regex.text.lastIndexOf("/");
  return { source: regex.text.slice(1, end), flags: regex.text.slice(end + 1) };
}

/** A regex's source with each character class put through `write`. A \W, an
 *  ASCII or a script escape standing outside brackets is a class of that one
 *  member. An escaped bracket opens no class. */
const rewriteClasses = ({ source, flags }: Pattern, write: (c: CharClass) => string): string => {
  const own = flags.replace(/[gy]/g, "");
  return source.replace(
    /(\\W|\\[pP]\{(?:ASCII|(?:Script|sc|Script_Extensions|scx)=\w+)\})|\\.|\[(\^?)((?:\\.|[^\]\\])*)\]/g,
    (whole: string, alone?: string, not?: string, body?: string) => {
      if (alone !== undefined) return write({ negated: false, body: alone, flags: own });
      return body === undefined ? whole : write({ negated: not === "^", body, flags: own });
    });
};

function classesOf(pattern: Pattern): CharClass[] {
  const classes: CharClass[] = [];
  rewriteClasses(pattern, (c) => { classes.push(c); return ""; });
  return classes;
}

/** Whether the characters between a class's brackets include this one, to the
 *  engine and under the literal's own flags. Without the u flag a character above
 *  U+FFFF in a class is two surrogate code units, neither of them a letter: every
 *  sampled character is a single unit, so [^a-z😀] still answers for each of them
 *  as [^a-z] does. Throws when the class cannot be read: the engine refuses it, or
 *  it holds a \p{} or \u{} that means bare letters (p, L) without the u flag. */
function holds({ body, flags }: CharClass, char: string): boolean {
  if (!/[uv]/.test(flags) && /^(?:[^\\]|\\.)*?\\[pPu]\{/.test(body)) throw new Error("\\p{} and \\u{} mean nothing without the u flag");
  return new RegExp(`[${body}]`, flags).test(char);
}

/** A letter each of Cyrillic, Devanagari, Arabic, Chinese, Japanese and Korean. */
const OTHER_SCRIPTS = ["я", "म", "ب", "药", "あ", "한"];

/** The Latin alphabet, by two letters of either case. */
const LATIN_PAIRS = [["m", "z"], ["M", "Z"]];

/** A class whose body holds the Latin alphabet and not every other script. */
const latinOnly = (c: CharClass): boolean =>
  LATIN_PAIRS.some((pair) => pair.every((l) => holds(c, l))) && !OTHER_SCRIPTS.every((l) => holds(c, l));

/** A class whose body holds every other script and not the Latin alphabet: \W_, \P{ASCII}. */
const allButLatin = (c: CharClass): boolean =>
  LATIN_PAIRS.some((pair) => !pair.some((l) => holds(c, l))) && OTHER_SCRIPTS.every((l) => holds(c, l));

/** The class matches Latin letters only, as [a-z] and [^\W_] do. */
const matchesLatinOnly = (c: CharClass): boolean => (c.negated ? allButLatin(c) : latinOnly(c));

/** The class matches everything but Latin letters, as [^a-z] and [\W_] do. */
const leavesLatinOnly = (c: CharClass): boolean => (c.negated ? latinOnly(c) : allButLatin(c));

/** A regex's classes that leave Latin letters only when it cuts out what it matches. */
const latinCuts = (pattern: Pattern): CharClass[] => classesOf(pattern).filter(leavesLatinOnly);

/** A class body of nothing but spaces, digits, or apostrophes and hyphens. */
const isWordJoin = (body: string): boolean => /^(?:\\s|\s|0-9|\\d)+$/.test(body) || APOSTROPHES_AND_HYPHENS.test(body);

/** The pattern is one word or a run of them: Latin letter classes, spaces, a
 *  sentence's full stop and word edges, with at most a # or @ in front, and an
 *  apostrophe or hyphen inside a word (`(?:-[a-z]+)*`). Any other literal (an
 *  underscore, a colon, a dot inside a hostname) makes it a pattern for
 *  something with a syntax of its own. */
function isWordRun(pattern: Pattern): boolean {
  const plain = (c: CharClass) => matchesLatinOnly(c) || (!c.negated && isWordJoin(c.body));
  if (!classesOf(pattern).every(plain)) return false;
  const flat = rewriteClasses(pattern, (c) => (matchesLatinOnly(c) ? "\\w" : APOSTROPHES_AND_HYPHENS.test(c.body) ? "-" : ""))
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

export interface WordSplits {
  /** The regexes that cut text into words by a Latin-only class. */
  cuts: string[];
  /** The regexes that could not be asked, each once, with where and why. */
  unreadable: Array<{ regex: string; line: number; why: string }>;
}

/** What the scan finds in a source file. */
export function wordSplitsIn(file: string, text: string): WordSplits {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // By the name of the const or property that holds them: `CUT`, `WORDS.cut`, `this.cut`.
  const named = new Map<string, ts.RegularExpressionLiteral[]>();
  const cuts: string[] = [];
  const unreadable = new Map<ts.RegularExpressionLiteral, WordSplits["unreadable"][number]>();
  /** What `ask` says of a regex; nothing, and the regex on record, when it throws. */
  const asked = <T>(regex: ts.RegularExpressionLiteral, ask: (pattern: Pattern) => T): T | undefined => {
    try {
      return ask(patternOf(regex));
    } catch (e) {
      const line = source.getLineAndCharacterOfPosition(regex.getStart()).line + 1;
      unreadable.set(regex, { regex: regex.text, line, why: e instanceof Error ? e.message : String(e) });
      return undefined;
    }
  };
  const each = (node: ts.Node, visit: (n: ts.Node) => void): void => {
    visit(node);
    ts.forEachChild(node, (child) => each(child, visit));
  };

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
      if (!rewrites && patternOf(n).flags.includes("g") && asked(n, isWordRun)) cuts.push(n.text);
    }
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const [arg, by] = n.arguments;
    if (!arg) return;
    const method = n.expression.name.text;
    for (const regex of regexesOf(arg)) {
      const cut = asked(regex, (pattern) => {
        const classes = latinCuts(pattern);
        return { latin: classes.length > 0, keepsSpaces: classes.some((c) => holds(c, " ") === c.negated) };
      });
      if (!cut?.latin) continue;
      if (method === "split") cuts.push(regex.text);
      if (!/^replace(?:All)?$/.test(method) || !by || !ts.isStringLiteralLike(by)) continue;
      if (/^\s+$/.test(by.text) || (by.text === "" && (cut.keepsSpaces || besideSplitAtSpaces(n)))) cuts.push(regex.text);
    }
  });
  return { cuts, unreadable: [...unreadable.values()] };
}

/** A file without any of these has no Latin-only class and no \p{} to misread, and
 *  need not be parsed. Any \p{ or \P{ counts: without the u flag it is not the
 *  class it says, and only the parse can tell. */
export const MAY_HOLD_A_LATIN_CLASS = /a-z|A-Z|\\[wWxu]|\\[pP]\{|-~|Latin|Latn|ASCII/;
