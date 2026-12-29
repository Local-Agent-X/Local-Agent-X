/**
 * Comments that tell a check to look away (`eslint-disable`, `@ts-ignore`,
 * `# noqa`), counted over a whole change: added less removed, per kind, so a
 * line that only moved is not reported. Only a net increase is.
 *
 * A comment counts where that language's check would read it: after the
 * language's comment opener, in a file of that language, and not inside a
 * quoted string on its line. What cannot be told apart is left out.
 */
import { isProjectsOwn } from "./check-config-paths.js";

/** The lines a change added to and took out of one file. */
export interface LineChange { added: readonly string[]; removed: readonly string[] }

type Kind = readonly [name: string, pattern: RegExp];

const after = (opener: string, directive: string): RegExp => new RegExp(`${opener}\\s*${directive}`);
const SLASH = "(?://+|/\\*+|<!--)";
const HASH = "#+";

const SCRIPT: Kind[] = [
  ["eslint-disable-line", after(SLASH, "eslint-disable(?:-next)?-line\\b")],
  ["eslint-disable", after(SLASH, "eslint-disable(?![\\w-])")],
  ["@ts-ignore", after(SLASH, "@ts-ignore\\b")],
  ["@ts-expect-error", after(SLASH, "@ts-expect-error\\b")],
  ["@ts-nocheck", after(SLASH, "@ts-nocheck\\b")],
  ["biome-ignore", after(SLASH, "biome-ignore\\b")],
  ["oxlint-disable", after(SLASH, "oxlint-disable\\b")],
  ["tslint:disable", after(SLASH, "tslint:disable\\b")],
  ["deno-lint-ignore", after(SLASH, "deno-lint-ignore\\b")],
  ["prettier-ignore", after(SLASH, "prettier-ignore\\b")],
  ["coverage ignore", after(SLASH, "(?:istanbul|c8|v8|node:coverage)\\s+(?:ignore|disable)\\b")],
];
const STYLE: Kind[] = [["stylelint-disable", after(SLASH, "stylelint-disable\\b")], ["prettier-ignore", after(SLASH, "prettier-ignore\\b")]];
const PYTHON: Kind[] = [
  ["# noqa", after(HASH, "(?:(?:ruff|flake8):\\s*)?noqa\\b")],
  ["# type: ignore", after(HASH, "type:\\s*ignore\\b")],
  ["# pyright: ignore", after(HASH, "pyright:\\s*ignore\\b")],
  ["# mypy: ignore-errors", after(HASH, "mypy:\\s*ignore-errors\\b")],
  ["# pylint: disable", after(HASH, "pylint:\\s*(?:disable|skip-file)\\b")],
  ["# fmt: off", after(HASH, "fmt:\\s*(?:off|skip)\\b")],
  ["# pragma: no cover", after(HASH, "pragma:\\s*no\\s*cover\\b")],
];

const BY_LANGUAGE: ReadonlyArray<readonly [extensions: readonly string[], kinds: readonly Kind[]]> = [
  [["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "svelte", "astro"], SCRIPT],
  [["css", "scss", "less"], STYLE],
  [["py", "pyi"], PYTHON],
  [["sh", "bash"], [["shellcheck disable", after(HASH, "shellcheck\\s+disable=")]]],
  [["md", "mdx"], [["markdownlint-disable", after("<!--", "markdownlint-disable\\b")]]],
  [["go"], [["nolint", /\/\/\s*nolint\b/]]],
  [["rs"], [["#[allow]", /^\s*#!?\[allow\(/]]],
  [["java", "kt"], [["@SuppressWarnings", /^\s*@Suppress(?:Warnings)?\(/]]],
  [["rb"], [["rubocop:disable", after(HASH, "rubocop:disable\\b")]]],
  [["c", "cc", "cpp", "h", "hpp"], [["NOLINT", after("//+", "NOLINT(?:NEXTLINE|BEGIN)?\\b")]]],
  [["cs"], [["#pragma warning disable", /^\s*#pragma\s+warning\s+disable\b/]]],
];
const KINDS_BY_EXTENSION = new Map(BY_LANGUAGE.flatMap(([extensions, kinds]) => extensions.map((e) => [e, kinds] as const)));

/** The extensions of the files a suppression can be read in, to keep a diff to them. */
export const SUPPRESSION_EXTENSIONS: readonly string[] = [...KINDS_BY_EXTENSION.keys()];

function kindsFor(path: string): readonly Kind[] {
  return isProjectsOwn(path) ? KINDS_BY_EXTENSION.get(/\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "") ?? [] : [];
}

/** Whether a string opened before `at` on this line is still open there. */
function insideQuotes(line: string, at: number): boolean {
  const lead = line.slice(0, at).replace(/\\./g, "");
  return ['"', "'", "`"].some((q) => (lead.split(q).length - 1) % 2 === 1);
}

function countOf(lines: readonly string[], pattern: RegExp): number {
  return lines.filter((line) => { const at = line.search(pattern); return at >= 0 && !insideQuotes(line, at); }).length;
}

/** The files named beside a count; the rest are counted. */
const FILES_NAMED = 3;

/** One fact per kind the change has more of than before: how many lines, and where. */
export function suppressionFacts(changes: ReadonlyMap<string, LineChange>): string[] {
  const net = new Map<string, { total: number; grew: string[] }>();
  for (const [file, { added, removed }] of changes) {
    for (const [name, pattern] of kindsFor(file)) {
      const more = countOf(added, pattern) - countOf(removed, pattern);
      if (more === 0) continue;
      const kind = net.get(name) ?? { total: 0, grew: [] };
      net.set(name, { total: kind.total + more, grew: more > 0 ? [...kind.grew, file] : kind.grew });
    }
  }
  return [...net].filter(([, { total }]) => total > 0).map(([name, { total, grew }]) => {
    const rest = grew.length - FILES_NAMED;
    return `${total} more line${total === 1 ? "" : "s"} with \`${name}\` (${grew.slice(0, FILES_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""})`;
  });
}
