// The imports of a source file, resolved the way the compiler resolves them.
//
// A caller that needs to know which file an import loads (`./search/index.js`,
// a tsconfig `paths` alias, `./x.js` naming x.ts under NodeNext, a folder
// import) asks here instead of matching the text itself: the compiler's own
// module resolution, with the options of the tsconfig that owns the file
// (ts-project.ts compilerOptionsFor), is the one answer the build agrees with.
//
// What the compiler cannot resolve it reports as unresolved (`resolved: null`)
// rather than guessing: a package, a bundler-only alias, a computed path. The
// caller decides what an unresolved import means for its question.

import { dirname, resolve } from "node:path";
import ts from "typescript";
import { projectDisk } from "./project-disk.js";
import { compilerOptionsFor, type ConfigCache } from "./ts-project.js";
import { TS_FAMILY_EXT_RE } from "./types.js";

export interface ResolvedImport {
  /** The specifier as written: `./search/index.js`, `@/lib/x`, `react`. */
  specifier: string;
  /** The project file it loads, absolute; null for a package or a specifier
   *  the compiler cannot resolve. */
  resolved: string | null;
}

export interface ImportResolver {
  /** Files whose imports this resolver can read (the TS/JS family). */
  supports(file: string): boolean;
  /** Every static import, export-from, `import()` and `require()` with a
   *  literal argument in `text` (the content of `file`), resolved. */
  importsOf(file: string, text: string): ResolvedImport[];
}

/**
 * A resolver for one batch of questions. It keeps the parsed tsconfigs and the
 * compiler's resolution cache while it lives, so a scan over a whole repository
 * reads each config once. Make a new one when files may have changed: a cached
 * resolution does not notice a file deleted since.
 */
export function createImportResolver(): ImportResolver {
  const configs: ConfigCache = new Map();
  const caches = new Map<ts.CompilerOptions, ts.ModuleResolutionCache>();
  const cacheFor = (options: ts.CompilerOptions): ts.ModuleResolutionCache => {
    let cache = caches.get(options);
    if (cache === undefined) {
      cache = ts.createModuleResolutionCache(process.cwd(), (f) => (ts.sys.useCaseSensitiveFileNames ? f : f.toLowerCase()), options);
      caches.set(options, cache);
    }
    return cache;
  };
  return {
    supports: (file) => TS_FAMILY_EXT_RE.test(file),
    importsOf(file, text) {
      const abs = resolve(file);
      const options = compilerOptionsFor(abs, configs);
      const cache = cacheFor(options);
      const disk = projectDisk(dirname(abs));
      return ts.preProcessFile(text, true, true).importedFiles.map(({ fileName }) => {
        const hit = ts.resolveModuleName(fileName, abs, options, disk, cache).resolvedModule;
        const project = hit !== undefined && !hit.isExternalLibraryImport && !/[\\/]node_modules[\\/]/.test(hit.resolvedFileName);
        return { specifier: fileName, resolved: project ? resolve(hit.resolvedFileName) : null };
      });
    },
  };
}
