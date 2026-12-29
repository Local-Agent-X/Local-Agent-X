/**
 * Which files of a project configure one of its checks, told by their names:
 * lint, formatter, type-check, test-runner and coverage configs, their ignore
 * files, CI workflows and git hooks.
 *
 * A name says only that the file is such a config. What a change to it did is
 * loosened-checks.ts's to say, and only where the diff proves it. A tool's
 * settings kept inside a shared file (package.json, pyproject.toml) are
 * check-config-contents.ts's. Not the pre-publish review's list of risky paths
 * (canonical-loop/publish-review-brief.ts): that one orders what a reviewer
 * reads first, and holds migrations, auth and deploy files.
 */

/** Folders whose files are not the project's own code or settings: a config in
 *  one configures nothing here, and a comment in one silences nothing here. */
const NOT_THE_PROJECTS_OWN = /(^|\/)(node_modules|vendor|third_party|fixtures?|__fixtures__|test-fixtures|testdata|dist|\.venv|venv)\//i;

export function isProjectsOwn(path: string): boolean {
  return !NOT_THE_PROJECTS_OWN.test(path);
}

const LINT = "a lint config";
const FORMAT = "a formatter config";
const TYPES = "a type-check config";
const TESTS = "a test-runner config";
const COVERAGE = "a coverage config";
const CI = "a CI workflow";
const HOOKS = "a git hook or its config";
const CODE = "(?:[cm]?[jt]s)";
const DATA = "(?:json|jsonc|json5|ya?ml|toml)";

/** Matched on the whole path, forward slashes, in any case. */
const KINDS: ReadonlyArray<readonly [pattern: RegExp, what: string]> = ([
  [`eslint\\.config\\.${CODE}|\\.eslintrc(?:\\.(?:${CODE}|${DATA}))?`, LINT],
  [`biome\\.jsonc?|\\.?oxlintrc\\.json|tslint\\.json|deno\\.lint\\.json`, LINT],
  [`\\.?ruff\\.toml|\\.flake8|\\.?pylintrc(?:\\.toml)?`, LINT],
  [`stylelint\\.config\\.${CODE}|\\.stylelintrc(?:\\.(?:${CODE}|${DATA}))?`, LINT],
  [`\\.?shellcheckrc|\\.markdownlint(?:-cli2)?(?:\\.(?:${CODE}|${DATA}))?|\\.golangci\\.${DATA}|\\.?clippy\\.toml|\\.rubocop\\.yml`, LINT],
  [`\\.(?:eslint|stylelint|markdownlint)ignore`, "a lint ignore file"],
  [`prettier\\.config\\.${CODE}|\\.prettierrc(?:\\.(?:${CODE}|${DATA}))?|\\.?dprint\\.jsonc?|\\.?rustfmt\\.toml|\\.clang-format`, FORMAT],
  [`\\.prettierignore`, "a formatter ignore file"],
  [`[jt]sconfig(?:[.-][\\w.-]+)?\\.json|\\.?mypy\\.ini|pyrightconfig\\.json`, TYPES],
  [`(?:vitest|jest|playwright|cypress|karma|ava|wdio)(?:\\.[\\w-]+)*\\.(?:config|conf|workspace)\\.(?:${CODE}|json)|vitest\\.workspace\\.${CODE}|\\.mocharc(?:\\.(?:${CODE}|${DATA}))?|pytest\\.ini`, TESTS],
  [`\\.nycrc(?:\\.${DATA})?|\\.c8rc(?:\\.json)?|\\.coveragerc`, COVERAGE],
  [`\\.gitlab-ci\\.yml|\\.travis\\.yml|azure-pipelines\\.yml|bitbucket-pipelines\\.yml|jenkinsfile`, CI],
  [`\\.pre-commit-config\\.ya?ml|\\.?lefthook(?:-local)?\\.${DATA}|\\.lintstagedrc(?:\\.(?:${CODE}|${DATA}))?|lint-staged\\.config\\.${CODE}|\\.?commitlint(?:rc|\\.config)(?:\\.(?:${CODE}|${DATA}))?`, HOOKS],
] as const).map(([names, what]) => [new RegExp(`(?:^|/)(?:${names})$`, "i"), what] as const);

const IN_FOLDER: typeof KINDS = [
  [/(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i, CI],
  [/(?:^|\/)\.circleci\/.+\.ya?ml$/i, CI],
  [/(?:^|\/)\.(?:husky|githooks)\/(?!_\/).+$/i, HOOKS],
];

/** What check `path` configures, as a phrase ("a lint config"), or null. */
export function checkConfigKind(path: string): string | null {
  if (!isProjectsOwn(path)) return null;
  return [...KINDS, ...IN_FOLDER].find(([pattern]) => pattern.test(path))?.[1] ?? null;
}
