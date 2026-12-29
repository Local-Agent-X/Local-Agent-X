/**
 * What a change inside a config file did, where its text proves it: a tool's
 * settings inside a shared file (package.json, pyproject.toml, setup.cfg,
 * tox.ini), and a tsconfig's own options. A config written as code is never
 * read here: what it evaluates to is not in the diff.
 */

/** The settings of one check inside a shared file: its name there → its text. */
type Sections = Map<string, string>;

const PACKAGE_JSON_KEYS = ["eslintConfig", "eslintIgnore", "stylelint", "prettier", "jest", "husky", "lint-staged"];
const TOOL_SECTION = /^(?:tool[.:])?(?:ruff|flake8|pylint|black|isort|mypy|pyright|basedpyright|pytest|coverage)(?:[.:-].*)?$/;
/** A section header alone on its line: `[tool.ruff.lint]`, `[[tool.mypy.overrides]]`, `[tool:pytest]`. */
const HEADER = /^\[{1,2}([\w.:*-]+)\]{1,2}\s*(?:[#;].*)?$/;

/** The checks' settings kept inside `path`, or null for a file that is not of
 *  a kind that holds any, or cannot be read. */
export function checkSectionsIn(path: string, text: string): Sections | null {
  const name = path.split("/").pop()!.toLowerCase();
  if (name === "package.json") return packageJsonSections(text);
  if (["pyproject.toml", "setup.cfg", "tox.ini"].includes(name)) return headedSections(text);
  return null;
}

function packageJsonSections(text: string): Sections | null {
  const manifest = parsedJson(text);
  if (!manifest) return null;
  const out: Sections = new Map();
  for (const key of PACKAGE_JSON_KEYS) if (manifest[key] !== undefined) out.set(`"${key}"`, JSON.stringify(manifest[key]));
  return out;
}

function headedSections(text: string): Sections {
  const out: Sections = new Map();
  let at: string | null = null;
  for (const line of text.split("\n")) {
    const header = HEADER.exec(line.trimEnd())?.[1];
    if (header) at = TOOL_SECTION.test(header) ? `[${header}]` : null;
    else if (at && line.trim()) out.set(at, `${out.get(at) ?? ""}${line.trimEnd()}\n`);
  }
  return out;
}

function parsedJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** What `strict` turns on unless the option is set itself. */
const STRICT_FAMILY = [
  "noImplicitAny", "strictNullChecks", "strictFunctionTypes", "strictBindCallApply", "strictPropertyInitialization",
  "strictBuiltinIteratorReturn", "noImplicitThis", "useUnknownInCatchVariables", "alwaysStrict",
];
/** Checks that are off unless set. */
const OPT_IN = [
  "strict", "noUnusedLocals", "noUnusedParameters", "noImplicitReturns", "noFallthroughCasesInSwitch", "noUncheckedIndexedAccess",
  "noUncheckedSideEffectImports", "exactOptionalPropertyTypes", "noImplicitOverride", "noPropertyAccessFromIndexSignature", "checkJs",
];
/** What the compiler leaves out when a tsconfig has no `exclude`. */
const DEFAULT_EXCLUDE = ["node_modules", "bower_components", "jspm_packages"];

type Options = Record<string, unknown>;

/**
 * The options a tsconfig change turned off, `skipLibCheck` turned on, and what
 * its `exclude` gained, each as a clause. Empty when either side cannot be
 * read or nothing of the kind changed.
 */
export async function typeCheckLoosenings(before: string, after: string): Promise<string[]> {
  const { default: ts } = await import("typescript");
  const read = (text: string): Options | null => {
    const { config, error } = ts.parseConfigFileTextToJson("tsconfig.json", text) as { config?: Options; error?: unknown };
    return error || !config || typeof config !== "object" ? null : config;
  };
  const [was, now] = [read(before), read(after)];
  if (!was || !now) return [];
  const [had, has] = [optionsOf(was), optionsOf(now)];
  const out: string[] = [];
  for (const name of [...OPT_IN, ...STRICT_FAMILY]) {
    if (had[name] === has[name] || has[name] === true) continue;
    // A member of the strict family dropped while `strict` holds is still on.
    if (STRICT_FAMILY.includes(name) && has[name] === undefined && has.strict === true) continue;
    // Set to false where it was not on: nothing the text shows was turned off.
    const wasOn = had[name] === true || (STRICT_FAMILY.includes(name) && had[name] === undefined && had.strict === true);
    if (wasOn) out.push(has[name] === false ? `\`${name}\` was set to false` : `\`${name}: true\` was removed`);
  }
  if (has.skipLibCheck === true && had.skipLibCheck !== true) out.push("`skipLibCheck` was turned on");
  const gained = excludesOf(now).filter((e) => !excludesOf(was).includes(e));
  if (gained.length) out.push(`\`exclude\` gained ${gained.join(", ")}`);
  return out;
}

const optionsOf = (config: Options): Options => (config.compilerOptions && typeof config.compilerOptions === "object" ? config.compilerOptions as Options : {});

function excludesOf(config: Options): string[] {
  const own = Array.isArray(config.exclude) ? config.exclude.filter((e): e is string => typeof e === "string") : null;
  if (own) return own.map((e) => e.replace(/^\.\//, "").replace(/\/(?:\*\*(?:\/\*)?)?$/, ""));
  const outDir = optionsOf(config).outDir;
  return typeof outDir === "string" ? [...DEFAULT_EXCLUDE, outDir.replace(/^\.\//, "").replace(/\/$/, "")] : DEFAULT_EXCLUDE;
}
