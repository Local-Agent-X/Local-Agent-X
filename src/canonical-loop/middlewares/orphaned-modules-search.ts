/**
 * The search behind the orphaned-modules gate: which of a set of modules does
 * nothing in the repository use any more?
 *
 * Two kinds of evidence, used in one direction only:
 *  - an import the compiler resolves to the module (language-intel's import
 *    resolver: the project's own tsconfig, `paths` aliases, `./x.js` naming
 *    x.ts, `./search/index.js`, folder imports). This is the proof of use;
 *    there is no text matching of imports here to get wrong.
 *  - any other place that could load the module: a string anywhere in the
 *    repository's text files that names it (a config entry, package.json, an
 *    HTML script tag, an alias the compiler cannot resolve, a `new URL()`), or
 *    a glob or template that could match its path (`src/cli/*.ts`,
 *    `./plugins/${name}.js`). These are not proofs of use, and need not be:
 *    each one only keeps a module off the list.
 *
 * So a module is reported only when the compiler finds no import of it AND no
 * text in the repository could name it. A loader this file has never heard of
 * can make it miss a dead module; for it to report a live one, the module must
 * be loaded by something that names neither its path nor a pattern for it.
 * That is the line the gate stands on: a false "not done" costs the agent a
 * correct answer, a missed one costs a dead file.
 *
 * Not read: markdown and plain-text docs (a doc naming a file does not keep it
 * alive) and tsconfig files (they say what compiles, never what loads; the
 * compiler already applied their aliases). Accepted misses: a stale comment or
 * a bare string that names the module, and a module whose only importer is its
 * own test.
 */
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, join, posix, relative, resolve, sep } from "node:path";
import type { ImportResolver } from "../../language-intel/index.js";

const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
/** Every text file whose strings can name a module. */
const TEXT_EXTS = new Set([
  ...SOURCE_EXTS, ".vue", ".svelte", ".astro",
  ".json", ".jsonc", ".json5", ".yaml", ".yml", ".toml", ".html", ".htm", ".xml",
  ".ini", ".cfg", ".conf", ".sh", ".ps1", ".bat", ".cmd", ".css", ".scss", ".less",
]);
const TEXT_NAMES = new Set(["Dockerfile", "Makefile", "Procfile", "Justfile"]);
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage"]);
/** Text files searched per root at most; past that the caller stays silent. */
export const MAX_SCAN_FILES = 50_000;
const MAX_FILE_BYTES = 1_000_000;
const READ_CONCURRENCY = 32;
/** Every single-line string literal: '...', "..." or `...`. */
const STRING_RE = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\\n]|\\.)*)`/g;
const WILDCARD_RE = /[*?]|\$\{/;

const win = process.platform === "win32";
const fold = (s: string): string => (win ? s.toLowerCase() : s);
const keyOf = (p: string): string => fold(resolve(p));
const toPosix = (p: string): string => p.split(sep).join("/");
const stemOf = (segment: string): string => (segment.includes(".") ? segment.slice(0, segment.indexOf(".")) : segment);

export function isSourceModule(path: string): boolean {
  return SOURCE_EXTS.includes(extname(path).toLowerCase()) && !/\.d\.[mc]?ts$/i.test(path);
}

function isTextFile(name: string): boolean {
  return TEXT_EXTS.has(extname(name).toLowerCase()) || TEXT_NAMES.has(name) || /^\.[\w.-]*rc$/.test(name);
}

const isTsconfig = (file: string): boolean => /^[jt]sconfig[\w.-]*\.json$/i.test(basename(file));

export interface SearchTarget {
  abs: string;
  /** The project folder it belongs to; a pattern may be written from there. */
  projectRoot: string;
}

interface Target extends SearchTarget {
  key: string;
  stem: string;
  folder: string;
  /** Files with something that uses it or could name it. */
  users: Set<string>;
  /** Its path forms from the project and the scan root, the bases every file shares. */
  forms: string[];
  /** Those forms in one string. A path written from any folder is "../" steps
   *  and then the end of one of them, so a pattern whose cores are not all in
   *  here matches none of its forms (patternCovers is skipped). */
  corpus: string;
}

/**
 * Does `literal`, found in `file`, name `t` or a pattern that could match it?
 * Errs toward yes: a yes only keeps a module off the list.
 */
export function mayName(literal: string, file: string, scanRoot: string, t: SearchTarget): boolean {
  const path = literal.replace(/[?#].*$/, "").replace(/\\/g, "/");
  if (WILDCARD_RE.test(path)) return patternCovers(compilePattern(path), pathForms(t, [dirname(file), t.projectRoot, scanRoot]));
  const segments = path.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.length === 0) return false;
  // Names compare up to their first dot on both sides: "./foo.config.js" names
  // foo.config.ts. A wider match only keeps more modules off the list.
  const stem = fold(stemOf(basename(t.abs)));
  const last = fold(stemOf(segments[segments.length - 1]));
  if (stem !== "index") return last === stem;
  // An index module is named by its folder: "./search", "@/search", "search/index.js".
  const folder = fold(stemOf(basename(dirname(t.abs))));
  return last === folder || (last === "index" && segments.length > 1 && fold(segments[segments.length - 2]) === folder);
}

interface Pattern {
  glob: string;
  /** The fixed text between its wildcards: a glob matches only text holding all of it. */
  pieces: string[];
  /** The pieces without leading "./", "../" or "/": what of them a path written
   *  from any folder must share with the module's path from the repo root. */
  cores: string[];
  /** It has fixed text naming a folder or a file, not just an extension:
   *  `src/cli/*.ts`, `./plugins/${n}.js`. One that does not (`${dir}/${name}`,
   *  `${x}.ts`) is a computed path, which says no more about which module it
   *  loads than `import(variable)` does, and like it counts as no evidence:
   *  otherwise any such template would keep every module beside it. */
  namesAPlace: boolean;
}

function compilePattern(path: string): Pattern {
  const glob = fold(path.replace(/\$\{[^}]*\}/g, "*").replace(/^\.\//, ""));
  const pieces = glob.split(/\{[^}]*\}|\[[^\]]*\]|[*?]+/).filter(Boolean);
  const cores = pieces.map((p) => p.replace(/^[./]+/, "")).filter(Boolean);
  return { glob, pieces, cores, namesAPlace: pieces.some((p) => /\w/.test(p) && !/^\.\w+$/.test(p)) };
}

/** Every way a pattern could spell the module's path, from each base it could be read from. */
function pathForms(t: SearchTarget, bases: string[]): string[] {
  const ext = extname(t.abs);
  return bases.flatMap((base) => {
    const rel = toPosix(relative(base, t.abs));
    const stem = rel.slice(0, rel.length - ext.length);
    return [rel, stem, ...SOURCE_EXTS.map((e) => stem + e)].map(fold);
  });
}

/** A glob or template literal that could match one of the module's path forms. */
function patternCovers(p: Pattern, forms: string[]): boolean {
  for (const form of forms) {
    // Skips the matcher for nearly every template string in a codebase
    // (`op=${id}`) without changing any answer.
    if (!p.pieces.every((piece) => form.includes(piece))) continue;
    try {
      if (posix.matchesGlob(form, p.glob)) return true;
    } catch {
      return true; // a pattern the matcher cannot read could be anything
    }
  }
  return false;
}

async function readText(file: string): Promise<string | null> {
  try {
    if ((await stat(file)).size > MAX_FILE_BYTES) return null;
    return await readFile(file, "utf-8");
  } catch {
    return null;
  }
}

/** The text files under `root`, or null when there are more than MAX_SCAN_FILES. */
export async function textFiles(root: string): Promise<string[] | null> {
  const out: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const batch = queue.splice(0, READ_CONCURRENCY);
    const listed = await Promise.all(batch.map((d) => readdir(d, { withFileTypes: true }).then((e) => ({ d, e }), () => ({ d, e: [] }))));
    for (const { d, e: entries } of listed) {
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) queue.push(join(d, e.name));
        } else if (e.isFile() && isTextFile(e.name)) {
          out.push(join(d, e.name));
          if (out.length > MAX_SCAN_FILES) return null;
        }
      }
    }
  }
  return out;
}

/** Record every target `file` uses (by a resolved import) or could name. */
async function scanFile(file: string, scanRoot: string, targets: Target[], resolver: ImportResolver, names: RegExp): Promise<void> {
  const text = await readText(file);
  if (text === null) return;
  const fileKey = keyOf(file);
  const byKey = new Map(targets.map((t) => [t.key, t]));
  const settled = new Set<string>();
  if (resolver.supports(file) && !/\.d\.[mc]?ts$/i.test(file)) {
    for (const imp of resolver.importsOf(file, text)) {
      if (imp.resolved === null) continue;
      settled.add(imp.specifier);
      const t = byKey.get(keyOf(imp.resolved));
      if (t && t.key !== fileKey) t.users.add(fileKey);
    }
  }
  if (isTsconfig(file)) return;
  // One pass over the text for every module's name (names: nameOf each target).
  const seen = new Set([...text.matchAll(names)].map((m) => fold(m[0])));
  const named = targets.filter((t) => t.key !== fileKey && seen.has(nameOf(t)));
  const others = targets.filter((t) => t.key !== fileKey);
  if (named.length === 0 && !WILDCARD_RE.test(text)) return;
  const patterns = new Map<string, Pattern>();
  for (const m of text.matchAll(STRING_RE)) {
    const literal = m[1] ?? m[2] ?? m[3] ?? "";
    // An import the compiler resolved is already counted, to the file it loads.
    if (!literal || literal.length > 400 || settled.has(literal)) continue;
    const path = literal.replace(/[?#].*$/, "").replace(/\\/g, "/");
    if (WILDCARD_RE.test(path)) {
      const p = patterns.get(path) ?? compilePattern(path);
      if (p.namesAPlace) patterns.set(path, p);
      continue;
    }
    for (const t of named) if (!t.users.has(fileKey) && mayName(literal, file, scanRoot, t)) t.users.add(fileKey);
  }
  if (patterns.size === 0) return;
  for (const t of others) {
    if (t.users.has(fileKey)) continue;
    let forms: string[] | null = null;
    for (const p of patterns.values()) {
      if (!p.cores.every((c) => t.corpus.includes(c))) continue;
      forms ??= [...t.forms, ...pathForms(t, [dirname(file)])];
      if (patternCovers(p, forms)) {
        t.users.add(fileKey);
        break;
      }
    }
  }
}

/** The name a mention of the module must contain: an index module is named by its folder ("./search"). */
const nameOf = (t: Target): string => fold(stemOf(t.stem === "index" ? t.folder : t.stem));

/**
 * The targets that nothing under `scanRoot` uses or names, counting a use by
 * another target that is itself unused as no use (a chain a removal left
 * behind is reported whole). Null when the tree is too big to search.
 */
export async function unusedModules(targets: SearchTarget[], scanRoot: string, resolver: ImportResolver): Promise<string[] | null> {
  const files = await textFiles(scanRoot);
  if (files === null) return null;
  const ts: Target[] = targets.map((t) => ({
    ...t, key: keyOf(t.abs), stem: basename(t.abs, extname(t.abs)), folder: basename(dirname(t.abs)), users: new Set(),
    forms: pathForms(t, [t.projectRoot, scanRoot]),
    corpus: "",
  }));
  for (const t of ts) t.corpus = t.forms.join("\n");
  // Longest first: at each place in the text the first name that matches is
  // taken, and a name is cut at its first dot, so a longer name that matches
  // there is the one a mention needs (see mayName).
  const escaped = [...new Set(ts.map(nameOf))].sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const names = new RegExp(escaped.join("|"), win ? "gi" : "g");
  for (let i = 0; i < files.length; i += READ_CONCURRENCY) {
    await Promise.all(files.slice(i, i + READ_CONCURRENCY).map((f) => scanFile(f, scanRoot, ts, resolver, names)));
  }
  const unused = new Set(ts.map((t) => t.key));
  for (let changed = true; changed;) {
    changed = false;
    for (const t of ts) {
      if (unused.has(t.key) && [...t.users].some((u) => !unused.has(u))) {
        unused.delete(t.key);
        changed = true;
      }
    }
  }
  return ts.filter((t) => unused.has(t.key)).map((t) => t.abs);
}
