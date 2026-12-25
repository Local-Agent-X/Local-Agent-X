// Who gets hold of a secret finding, answered by the compiler: a renamed
// import, a barrel's re-export, a dynamic import, a destructured property and
// `match["type"]` are all the declaration they name.
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const HERE = "src/security/secrets/";
export const isOwner = (file: string): boolean => file.startsWith(HERE);
const isTest = (file: string): boolean => /\.test(?:-helper)?\.ts$/.test(file);

/** What a finding, or what it is made from, may not be judged by. */
const MEMBERS: Record<string, readonly string[]> = {
  SecretMatch: ["type", "pattern", "marker", "evidence", "also", "masked", "value"],
  SecretFinding: ["evidence", "also"],
  ScanResult: ["clean", "scannedLength"],
  CredentialPattern: ["type", "name", "marker"],
  EnvSecret: ["remember"],
  DetectedSecrets: ["matched"],
};
const MEMBER_NAMES = new Set(Object.values(MEMBERS).flat());
const ASKS = new Set(["hasSecretEffect", "secretsWithEffect", "canClearSecret", "detectSecretsInOutput", "hasEffectWhateverFound"]);

export interface FileUse {
  /** The finders it names, by the name they are declared under. */
  finders: Set<string>;
  /** The rows of evidence.ts it asks for, and `send` for sendVerdict or matchTier. */
  asks: Set<string>;
  /** `SecretMatch.type` and the like: what of a finding it reads for itself. */
  reads: Set<string>;
  /** A pattern of its own that knows a credential, by line. */
  ownPatterns: Set<string>;
}

export interface Program { program: ts.Program; root: string }

/** The app's source with `extra` files (path → text) beside it. */
export function programOf(extra: Readonly<Record<string, string>> = {}): Program {
  const root = process.cwd();
  const at = (file: string) => resolve(root, file).replaceAll("\\", "/");
  const config = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile).config, ts.sys, root);
  const added = new Map(Object.entries(extra).map(([file, text]) => [at(file), text]));
  const options = { ...config.options, noEmit: true, incremental: false, composite: false, tsBuildInfoFile: undefined };
  const host = ts.createCompilerHost(options, true);
  const { getSourceFile, fileExists, readFile } = host;
  const textOf = (file: string) => added.get(file.replaceAll("\\", "/"));
  host.fileExists = (file) => textOf(file) !== undefined || fileExists(file);
  host.readFile = (file) => textOf(file) ?? readFile(file);
  host.getSourceFile = (file, version, ...rest) => {
    const text = textOf(file);
    return text === undefined ? getSourceFile(file, version, ...rest) : ts.createSourceFile(file, text, version, true);
  };
  const roots = config.fileNames.filter((f) => !isTest(f.replaceAll("\\", "/")));
  return { program: ts.createProgram([...roots, ...added.keys()], options, host), root };
}

const relOf = ({ root }: Program, file: string) => relative(root, file).replaceAll("\\", "/");

/** Every value the modules of this folder export: name → declaring file. */
export function exportsOfOwners(p: Program): Map<string, string> {
  const checker = p.program.getTypeChecker();
  const found = new Map<string, string>();
  for (const source of p.program.getSourceFiles()) {
    const file = relOf(p, source.fileName);
    if (!isOwner(file) || dirname(file) + "/" !== HERE) continue;
    const module = checker.getSymbolAtLocation(source);
    for (const symbol of module ? checker.getExportsOfModule(module) : []) {
      const real = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      const from = real.declarations?.[0]?.getSourceFile().fileName;
      if (real.flags & ts.SymbolFlags.Value && from) found.set(real.name, relOf(p, from));
    }
  }
  return found;
}

// ── A pattern of its own ──
// A regular expression finds a credential when it takes one, value and all, and
// takes none of the same text with its telling part spelled another way.
const BODY = "aB3xK9mQ7zR2tY5wL8nP4vC6hJ1fD0gS";
const TELLING: ReadonlyArray<readonly [tell: string, rest: string]> = [
  ...["ghp_", "gho_", "github_pat_", "sk-ant-api03-", "sk-proj-", "sk_live_", "pk_live_", "xai-", "npm_", "glpat-", "AIza", "gsk_", "hf_"].map((tell) => [tell, BODY + BODY] as const),
  ["xoxb", `-1234567890-${BODY}`], ["AKIA", "Q7RZ2XWMK4TPLN3V"], ["eyJhbGciOiJ", `IUzI1NiJ9.eyJzdWIiOiIxMjM0In0.${BODY}`],
  ["PRIVATE KEY", "-----"],
  ...["password", "api_key", "secret", "token", "Bearer"].flatMap((tell) => [[tell, `=${BODY}`], [tell, `": "${BODY}"`], [tell, ` ${BODY}`]] as const),
];
const FRAME: Record<string, string> = { "PRIVATE KEY": "-----BEGIN RSA " };
/** Other letters of the same kind, so only a pattern that knows the word cares. */
const respelled = (tell: string, by: number) => tell.replace(/[A-Za-z]/g, (c) => { const a = c <= "Z" ? 65 : 97; return String.fromCharCode(a + ((c.charCodeAt(0) - a + by) % 26)); });

function knowsCredential(source: string, flags: string): boolean {
  let regex: RegExp;
  try { regex = new RegExp(source, flags.replace(/[gy]/g, "")); } catch { return false; }
  return TELLING.some(([tell, rest]) => {
    const text = (word: string) => (FRAME[tell] ?? "") + word + rest;
    const took = regex.exec(text(tell))?.[0] ?? "";
    // A name alone (`/token/i`) is a rule about names, not a finder of values.
    return took.length >= Math.min(tell.length + 8, text(tell).length) && ![5, 9, 14].some((by) => regex.test(text(respelled(tell, by))));
  });
}

const patternIn = (node: ts.Node): { source: string; flags: string } | null => {
  if (ts.isRegularExpressionLiteral(node)) {
    const end = node.text.lastIndexOf("/");
    return { source: node.text.slice(1, end), flags: node.text.slice(end + 1) };
  }
  if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && ts.isIdentifier(node.expression) && node.expression.text === "RegExp") {
    const [source, flags] = node.arguments ?? [];
    if (source && ts.isStringLiteralLike(source)) return { source: source.text, flags: flags && ts.isStringLiteralLike(flags) ? flags.text : "" };
  }
  return null;
};

const EQUALITY = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const MEMBERSHIP = new Set(["has", "includes", "test", "startsWith", "endsWith", "match", "indexOf"]);

/** Is this expression what an equality, a membership test or a switch looks at? */
function isCompared(node: ts.Node): boolean {
  const { parent } = node;
  if (ts.isBinaryExpression(parent)) return EQUALITY.has(parent.operatorToken.kind);
  if (ts.isSwitchStatement(parent)) return parent.expression === node;
  if (ts.isCallExpression(parent)) return parent.expression !== node && ts.isPropertyAccessExpression(parent.expression) && MEMBERSHIP.has(parent.expression.name.text);
  return ts.isPropertyAccessExpression(parent) && parent.expression === node && MEMBERSHIP.has(parent.name.text);
}

/** The rows each module of this folder asks for: by name, or `(given)` when its
 *  caller names the row. */
export function rowsAskedByOwners(p: Program): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const source of p.program.getSourceFiles()) {
    const file = relOf(p, source.fileName);
    if (!isOwner(file) || isTest(file) || file === `${HERE}evidence.ts`) continue;
    const asked = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === "sendVerdict") asked.add("send");
        const row = ASKS.has(node.expression.text) ? node.arguments[1] : undefined;
        if (row) asked.add(ts.isStringLiteralLike(row) ? row.text : "(given)");
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (asked.size > 0) out[file.slice(HERE.length)] = [...asked].toSorted();
  }
  return out;
}

/** What every source file outside this folder does with findings; a file that
 *  does nothing with any is left out. `finders`: the declared names to look for. */
export function usesOf(p: Program, finders: ReadonlySet<string>, ownedBy: (name: string, file: string) => boolean): Map<string, FileUse> {
  const checker = p.program.getTypeChecker();
  const out = new Map<string, FileUse>();

  const declaredAt = (symbol: ts.Symbol | undefined): { name: string; file: string; parent?: string } | null => {
    if (!symbol) return null;
    const real = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const declaration = real.declarations?.[0];
    if (!declaration) return null;
    const holder = declaration.parent;
    return { name: real.name, file: relOf(p, declaration.getSourceFile().fileName), parent: holder && ts.isInterfaceDeclaration(holder) ? holder.name.text : undefined };
  };

  /** The property a name stands for: an access, `x["y"]`, or one taken apart. */
  const propertyOf = (node: ts.Identifier | ts.StringLiteralLike): ts.Symbol | undefined => {
    const { parent } = node;
    if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && (parent.propertyName ?? parent.name) === node) return checker.getTypeAtLocation(parent.parent).getProperty(node.text);
    if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return checker.getTypeAtLocation(parent.expression).getProperty(node.text);
    return ts.isPropertyAccessExpression(parent) && parent.name === node ? checker.getSymbolAtLocation(node) : undefined;
  };

  for (const source of p.program.getSourceFiles()) {
    const file = relOf(p, source.fileName);
    if (!file.startsWith("src/") || isOwner(file) || isTest(file)) continue;
    const use: FileUse = { finders: new Set(), asks: new Set(), reads: new Set(), ownPatterns: new Set() };
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && (finders.has(node.text) || ASKS.has(node.text) || node.text === "sendVerdict" || node.text === "matchTier")) {
        const from = declaredAt(propertyOf(node) ?? checker.getSymbolAtLocation(node));
        if (from && finders.has(from.name) && ownedBy(from.name, from.file)) use.finders.add(from.name);
        if (from && (from.name === "sendVerdict" || from.name === "matchTier")) use.asks.add("send");
      }
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ASKS.has(node.expression.text)) {
        // Every row it may name: a choice between two names both.
        const visitRow = (n: ts.Node): void => { if (ts.isStringLiteralLike(n) && /^[a-z]+[:-]?[a-z:-]*$/.test(n.text)) use.asks.add(n.text); ts.forEachChild(n, visitRow); };
        const at = node.expression.text === "hasEffectWhateverFound" ? 0 : 1;
        if (node.arguments[at]) visitRow(node.arguments[at]);
        else use.asks.add(`${node.expression.text} with no effect named`);
      }
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && MEMBER_NAMES.has(node.text)) {
        const from = declaredAt(propertyOf(node));
        if (from?.parent && (isOwner(from.file) || from.file === "src/data-lineage/paths.ts") && MEMBERS[from.parent]?.includes(from.name)) {
          use.reads.add(`${from.parent}.${from.name}${isCompared(node.parent) ? " compared" : ""}`);
        }
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "length" && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "matches" && declaredAt(checker.getSymbolAtLocation(node.expression.name))?.parent === "ScanResult") use.reads.add("ScanResult.matches counted");
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && isCompared(node)) {
        const from = declaredAt(checker.getSymbolAtLocation(node.expression));
        if (from && finders.has(from.name) && ownedBy(from.name, from.file) && !ASKS.has(from.name) && from.name !== "sendVerdict" && from.name !== "matchTier") use.reads.add(`${from.name}() compared`);
      }
      const pattern = patternIn(node);
      if (pattern && knowsCredential(pattern.source, pattern.flags)) use.ownPatterns.add(pattern.source);
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (use.finders.size + use.reads.size + use.ownPatterns.size + use.asks.size > 0) out.set(file, use);
  }
  return out;
}
