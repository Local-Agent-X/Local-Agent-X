// Whatever acts on a secret asks evidence.ts what the finding's evidence allows.
// Before it did, each reader had a rule of its own over the match's type, its
// `clean` flag or its pattern's name, and no two agreed. This scan reads every
// source file that can get hold of a finding and fails when it
//   - decides by what the finding is called: its type, its pattern's name, its
//     marker flag, a scan's `clean` summary, or a dotenv secret's `remember`;
//   - summarises a text (detectSecretsInOutput) for no effect in particular;
//   - or acts on the raw findings and never asks the table.
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CREDENTIAL_PATTERNS } from "./credential-patterns.js";

/** What hands out findings, or the shapes they are found by, unjudged. */
const FINDERS = new Set(["scanForSecrets", "scanKnownSecretValues", "scanHeldValues", "unvouchedSecretMatches", "CREDENTIAL_PATTERNS", "CREDENTIAL_KEY_PATTERNS", "envCredentials", "knownKeyFormatSpans"]);
/** What a file may be handed them by without calling a finder itself. */
const CARRIERS = new Set([...FINDERS, "detectSecretsInOutput", "secretsWithEffect", "SecretMatch", "CredentialPattern", "EnvCredential", "EnvSecret"]);
const ASKS = new Set(["hasSecretEffect", "sendVerdict", "secretsWithEffect", "matchTier"]);
const SUMMARIES = new Set(["clean", "marker", "remember"]);
const LABELS = new Set(["type", "pattern", "name"]);
const TYPES = ["known-secret-value", "uninspected-encoded", "obfuscated", "high-entropy-token"];
const CALLED = new Set([...TYPES, ...CREDENTIAL_PATTERNS.flatMap((p) => [p.type, p.name]), "High-Entropy Token", "Known Secret Value"]);

/** The finders: they say what a finding is called and what it rests on. */
const OWNERS = new Set([
  "src/security/secrets/credential-patterns.ts",
  "src/security/secrets/known-key-formats.ts",
  "src/security/secrets/secret-decode-engine.ts",
  "src/security/secrets/secret-normalize.ts",
  "src/security/secrets/secret-scanner.ts",
  "src/security/secrets/index.ts",
]);

/** Takes raw findings and does nothing with one that the table would decide. */
const NO_EFFECT: Record<string, string> = {
  "src/ari-kernel/benchmarks.ts": "measures the scanner itself: whether it found anything is the result reported",
  "src/routes/security.ts": "returns the scan of a text the owner typed to the owner",
  "src/security/secrets/env-credentials.ts": "finds a dotenv file's credentials, and says what each rests on (envSecretEvidence)",
  "src/browser/site-provenance.ts": "drops the findings the site or the user clears (canClearSecret); the caller asks for the effect",
  "src/security/secrets/credentials.ts": "re-exports the shapes; masks for display, where whatever is found is masked (evidence.ts says why it does not ask)",
};

/** Reads `clean` only where the table says everything found has the effect. */
const CLEAN_IS_THE_ANSWER = new Set(["src/net/egress-user-channel.ts"]);

/** Reads a catalog category to put a match under one label or another, never to
 *  decide an effect: `file` and the categories it may name. */
const CATEGORIES: Record<string, readonly string[]> = {
  "src/threat/classification.ts": ["crypto"], // scored under its own patterns, so not twice
};

function identifiers(source: ts.SourceFile): Set<string> {
  const found = new Set<string>();
  const visit = (node: ts.Node): void => { if (ts.isIdentifier(node)) found.add(node.text); ts.forEachChild(node, visit); };
  visit(source);
  return found;
}

const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const MEMBERSHIP = new Set(["has", "includes", "test", "startsWith", "endsWith", "match", "indexOf"]);

/** Is this expression what a comparison, a membership test or a switch looks at? */
function decidesOn(node: ts.Expression): boolean {
  const parent = node.parent;
  if (ts.isBinaryExpression(parent)) return EQUALITY.has(parent.operatorToken.kind);
  if (ts.isSwitchStatement(parent)) return parent.expression === node;
  if (ts.isCallExpression(parent)) return parent.arguments.includes(node) && ts.isPropertyAccessExpression(parent.expression) && MEMBERSHIP.has(parent.expression.name.text);
  return ts.isPropertyAccessExpression(parent) && MEMBERSHIP.has(parent.name.text);
}

function problemsIn(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names = identifiers(source);
  if (OWNERS.has(file) || ![...names].some((n) => CARRIERS.has(n))) return [];
  const problems: string[] = [];
  const at = (node: ts.Node, what: string) => problems.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${what}`);
  const allowed = CATEGORIES[file] ?? [];
  // What a comparison names, when it names it: `.type` of an event is no match's.
  const comparedTo = (node: ts.Expression): string | undefined => {
    if (ts.isSwitchStatement(node.parent)) {
      const cases = node.parent.caseBlock.clauses.flatMap((c) => (ts.isCaseClause(c) && ts.isStringLiteralLike(c.expression) ? [c.expression.text] : []));
      return cases.find((c) => CALLED.has(c)) ?? cases[0];
    }
    if (!ts.isBinaryExpression(node.parent)) return undefined;
    const other = node.parent.left === node ? node.parent.right : node.parent.left;
    return ts.isStringLiteralLike(other) ? other.text : undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (SUMMARIES.has(name) && !(file in NO_EFFECT) && !(name === "clean" && CLEAN_IS_THE_ANSWER.has(file) && names.has("hasEffectWhateverFound"))) at(node, `reads .${name}`);
      // `.type` of anything else is fine: what it is compared with says which this is.
      const other = decidesOn(node) ? comparedTo(node) : undefined;
      if (LABELS.has(name) && decidesOn(node) && (other === undefined ? name !== "name" : CALLED.has(other)) && !allowed.includes(other ?? "")) at(node, `decides by .${name}`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "detectSecretsInOutput" && node.arguments.length < 2) at(node, "summarises findings and names no effect");
    if (ts.isStringLiteralLike(node) && TYPES.includes(node.text)) at(node, `names the match type "${node.text}"`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if ([...names].some((n) => FINDERS.has(n)) && ![...names].some((n) => ASKS.has(n)) && !(file in NO_EFFECT)) problems.push(`${file} takes raw findings and never asks evidence.ts`);
  return problems;
}

describe("every reader of a finding asks the table", () => {
  const files = fg.sync("src/**/*.ts", { ignore: ["**/*.test.ts", "**/*.test-helper.ts"] });

  it("in every source file", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.flatMap((file) => problemsIn(file, readFileSync(file, "utf-8")))).toEqual([]);
  });

  it("the registered exceptions still take raw findings", () => {
    const stale = Object.keys(NO_EFFECT).filter((file) => ![...identifiers(ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.Latest, true))].some((n) => FINDERS.has(n)));
    expect(stale).toEqual([]);
  });

  const reader = (body: string) => problemsIn("src/new-reader.ts", `import { scanForSecrets, hasSecretEffect } from "./security/secrets/index.js";\n${body}`);
  it.each([
    ["its type", `export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.type !== "high-entropy-token");`],
    ["a set of types", `const G = new Set(["generic"]); export const f = (t: string) => scanForSecrets(t).matches.filter((m) => G.has(m.type));`],
    ["its pattern's name", `export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.pattern === "JWT");`],
    ["its pattern's name, by a prefix", `export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.pattern.startsWith("Git"));`],
    ["its type, in a switch", `export const f = (t: string) => { for (const m of scanForSecrets(t).matches) switch (m.type) { case "a": break; case "generic": return true; } return false; };`],
    ["its marker", `export const f = (t: string) => scanForSecrets(t).matches.some((m) => !m.marker);`],
    ["a summary for no effect", `export const f = (t: string) => detectSecretsInOutput(t).structured;`],
    ["the clean flag", `export const f = (t: string) => !scanForSecrets(t).clean;`],
  ])("catches a new reader that decides by %s", (_what, body) => {
    expect(reader(body)).not.toEqual([]);
  });

  it("catches a new reader that never asks, and passes one that does", () => {
    expect(problemsIn("src/new-reader.ts", `import { scanForSecrets } from "./x.js"; export const f = (t: string) => scanForSecrets(t).matches.length > 0;`)).toHaveLength(1);
    expect(reader(`export const f = (t: string) => scanForSecrets(t).matches.some((m) => hasSecretEffect(m.evidence, "hide:output"));`)).toEqual([]);
  });
});
