/**
 * What the server loads before it answers its first request: every file the
 * boot entry (server/index.ts) reaches through static value imports. Type-only
 * imports are erased by the compiler and a dynamic `import()` runs only when
 * its line does, so neither counts.
 *
 * The packages below are each loaded on first use by the feature that needs
 * them. Imported statically anywhere on the boot path, they were ~120 MB
 * resident and ~0.6 s of every start (measured 2026-11-29: a fresh server at
 * 258 MB) for features most sessions never touch. A failure names the import
 * chain that pulled one in: make that import dynamic at its use site.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BOOT_ENTRY = join(SRC, "server", "index.ts");

const LOADED_ON_FIRST_USE: Record<string, string> = {
  typescript: "language-intel (code navigation, post-edit diagnostics)",
  exceljs: "spreadsheet tools and the document viewer",
  "pdf-parse": "PDF reading, the document viewer, project-doc indexing",
  pdfkit: "PDF creation",
  "pdf-lib": "PDF merging",
  mammoth: "Word reading and the document viewer",
  imapflow: "the email tools' IMAP session",
  nodemailer: "SMTP sends and the mail-settings check",
  werift: "WebRTC peers (live screen, voice)",
  "kokoro-js": "the in-process TTS engine",
  "@huggingface/transformers": "the in-process TTS engine",
};

/** The module specifiers a file imports for their values, in source order. */
function valueImports(file: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
  const out: string[] = [];
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      if (clause?.isTypeOnly) continue;
      const named = clause?.namedBindings;
      const onlyTypes = clause !== undefined && !clause.name && named !== undefined
        && ts.isNamedImports(named) && named.elements.every((e) => e.isTypeOnly);
      if (!onlyTypes) out.push((st.moduleSpecifier as ts.StringLiteral).text);
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly) {
      const clause = st.exportClause;
      if (clause && ts.isNamedExports(clause) && clause.elements.every((e) => e.isTypeOnly)) continue;
      out.push((st.moduleSpecifier as ts.StringLiteral).text);
    }
  }
  return out;
}

/** `./x.js` from `from` → the source file it names, or null outside src. */
function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.(m?js)$/, "");
  for (const candidate of [`${stem}.ts`, `${stem}.tsx`, join(base, "index.ts"), base]) {
    if (candidate.startsWith(SRC) && existsSync(candidate) && /\.tsx?$/.test(candidate)) return candidate;
  }
  return null;
}

const packageOf = (spec: string): string =>
  spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];

/** Every package the boot path imports for its values, with the chain of
 *  files that first reached it. */
function bootPackages(): Map<string, string[]> {
  const parent = new Map<string, string | null>([[BOOT_ENTRY, null]]);
  const packages = new Map<string, string[]>();
  const queue = [BOOT_ENTRY];
  const chainTo = (file: string): string[] => {
    const chain: string[] = [];
    for (let at: string | null = file; at; at = parent.get(at) ?? null) chain.unshift(relative(SRC, at).replaceAll("\\", "/"));
    return chain;
  };
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const spec of valueImports(file)) {
      if (spec.startsWith(".")) {
        const next = resolveRelative(file, spec);
        if (next && !parent.has(next)) { parent.set(next, file); queue.push(next); }
      } else if (!spec.startsWith("node:")) {
        const pkg = packageOf(spec);
        if (!packages.has(pkg)) packages.set(pkg, chainTo(file));
      }
    }
  }
  return packages;
}

describe("server boot imports", () => {
  it("loads none of the on-first-use packages before the first request", () => {
    const packages = bootPackages();
    const pulledIn = Object.keys(LOADED_ON_FIRST_USE)
      .filter((pkg) => packages.has(pkg))
      .map((pkg) => `${pkg} (for ${LOADED_ON_FIRST_USE[pkg]}) via ${packages.get(pkg)!.join(" -> ")}`);
    expect(pulledIn).toEqual([]);
  }, 60_000);

  it("walks the real boot graph", () => {
    // Guards the walk itself: a resolver that stopped at the entry would pass
    // the test above while checking nothing.
    const packages = bootPackages();
    expect(packages.has("better-sqlite3")).toBe(true);
    expect(packages.has("ws")).toBe(true);
  }, 60_000);
});
