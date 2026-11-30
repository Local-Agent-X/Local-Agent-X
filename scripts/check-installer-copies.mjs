#!/usr/bin/env node
/**
 * The installer (scripts/installer/) runs before anything is built: it is what
 * builds the server. So the few modules it shares with the server or the
 * desktop app cannot be imported from dist/, and it cannot load TypeScript.
 * Each shared module has one source, under src/, and the installer imports a
 * copy of it, transpiled to JavaScript here and never hand-edited: a copy that
 * differs from what its source transpiles to fails `npm run build`
 * (check:installer-copies) and test/installer-copies.test.ts.
 *
 *   --sync   regenerate every copy from its source. The only way a copy changes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Each source and the installer's copy of it. A copy may import only Node's
 *  modules and other copies listed here. */
export const INSTALLER_COPIES = [
  { source: "src/desktop-contract/linux-install.ts", copy: "scripts/installer/linux-install.mjs" },
  { source: "src/sandbox/linux-distro.ts", copy: "scripts/installer/linux-distro.mjs" },
  { source: "src/sandbox/linux-userns.ts", copy: "scripts/installer/linux-userns.mjs" },
  { source: "src/sandbox/trusted-executable.ts", copy: "scripts/installer/trusted-executable.mjs" },
];

const lf = (text) => text.replace(/\r\n/g, "\n");

const header = (source) =>
  `// GENERATED from ${source} by scripts/check-installer-copies.mjs --sync. Do not edit.\n`;

/** A relative import of a sibling source names the sibling's copy. */
function rewriteImports(code, entry) {
  return code.replace(/(from\s+|import\s*\(\s*)"(\.{1,2}\/[^"]+)\.js"/g, (match, lead, specifier) => {
    const target = posix.join(posix.dirname(entry.source), `${specifier}.ts`);
    const copy = INSTALLER_COPIES.find((each) => each.source === target);
    if (!copy) throw new Error(`${entry.source} imports ${specifier}.js, which has no installer copy; list it in INSTALLER_COPIES.`);
    let relative = posix.relative(posix.dirname(entry.copy), copy.copy);
    if (!relative.startsWith(".")) relative = `./${relative}`;
    return `${lead}"${relative}"`;
  });
}

/** What the copy of `entry` must hold. */
export function expectedCopy(entry, read = (path) => readFileSync(join(repoRoot, path), "utf-8")) {
  const { outputText } = ts.transpileModule(lf(read(entry.source)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, newLine: ts.NewLineKind.LineFeed },
    fileName: entry.source,
  });
  return header(entry.source) + rewriteImports(outputText, entry);
}

/** The copies that differ from their source. */
export function installerCopyDrift() {
  const drift = [];
  for (const entry of INSTALLER_COPIES) {
    let actual;
    try { actual = lf(readFileSync(join(repoRoot, entry.copy), "utf-8")); } catch { actual = null; }
    if (actual === null) drift.push(`${entry.copy} is missing`);
    else if (actual !== expectedCopy(entry)) drift.push(`${entry.copy} differs from what ${entry.source} transpiles to`);
  }
  return drift;
}

export function syncInstallerCopies() {
  for (const entry of INSTALLER_COPIES) writeFileSync(join(repoRoot, entry.copy), expectedCopy(entry));
  return INSTALLER_COPIES.length;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--sync")) console.log(`check-installer-copies: wrote ${syncInstallerCopies()} copies`);
  const drift = installerCopyDrift();
  if (drift.length > 0) {
    console.error("The installer's copies of shared modules are out of date (never hand-edit them; run `node scripts/check-installer-copies.mjs --sync`):");
    for (const each of drift) console.error(`  ${each}`);
    process.exit(1);
  }
  console.log(`check-installer-copies: OK (${INSTALLER_COPIES.length} copies)`);
}
