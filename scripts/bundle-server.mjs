/**
 * Bundle the compiled server into one file: dist/index.js, after tsc.
 *
 * Why: Node loads an unbundled server one module at a time, and dist/ holds
 * ~4,400 of them. On a Ryzen 3 with 7.4 GB (2026-12-03) the installed server
 * took 12.5 s from spawn to listening; a CPU profile put 9.2 s of it in the
 * module loader opening, reading and stat-ing files, and 0.6 s in compiling.
 * Bundled, the same install listened at 6.0 s. (Node's compile cache was
 * measured too and made no difference: compiling is not the cost here.)
 *
 * The bundle replaces dist/index.js, so everything that runs, freshness-checks
 * or touches the server entry (desktop/src/server-process.ts,
 * desktop/src/dist-freshness.ts, src/ota-update.ts, the update gate's boot
 * probe) is unchanged. The rest of dist/ stays as tsc wrote it: worker entries,
 * modules loaded by path and the tests run from there.
 *
 * Three rules keep the bundled server behaving like the unbundled one:
 *  - Every module keeps its own URL. `import.meta.url` (and .filename,
 *    .dirname) is rewritten to the URL the module had in dist/, so a path a
 *    module finds beside itself (config/, a worker, the structure kit) is the
 *    same path. The bundle sits at dist/index.js, so `new URL("./a/b.js",
 *    import.meta.url)` is exactly dist/a/b.js.
 *  - A module that waits at load (top-level await) stays its own file, loaded
 *    from dist/ beside the bundle: the bundler cannot hold one inside a module
 *    it loads lazily (Node refuses the result with "Unexpected reserved
 *    word"). Such a module may import nothing of LAX's own, or the server
 *    would hold two copies of what it imports and their state would split; the
 *    bundle fails and names it instead.
 *  - Packages stay in node_modules, loaded as before (native addons, and the
 *    files packages find beside themselves).
 *
 * Usage: node scripts/bundle-server.mjs [distDir]
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build, transform } from "esbuild";

/** The first line of a bundled entry: a second run leaves it alone. */
export const BUNDLE_MARKER = "// Local Agent X server bundle (scripts/bundle-server.mjs)";

const META_RE = /\bimport\.meta\.(url|filename|dirname)\b/;
// A specifier naming another file of LAX's own: relative, in a static or dynamic import.
const OWN_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']\.\.?\//;

const toPosix = (p) => p.split(sep).join("/");

// Async: esbuild's sync API cannot be called from inside its own async build.
async function waitsAtLoad(source) {
  if (!/\bawait\b/.test(source)) return false;
  try {
    await transform(source, { format: "cjs", loader: "js" });
    return false;
  } catch (e) {
    if (e.errors?.some((x) => /top-level await/i.test(x.text))) return true;
    throw e;
  }
}

/**
 * Point the module's own-location reads at the URL it had in dist/. esbuild's
 * `define` swaps the expressions only where they are code, so a string that
 * names `import.meta.url` (guidance text a tool returns, a template written
 * into a project) is left as it is.
 */
export async function keepModuleUrl(source, relFromDist) {
  if (!META_RE.test(source)) return source;
  const { code } = await transform(source, {
    loader: "js",
    define: { "import.meta.url": "__laxOwnUrl", "import.meta.filename": "__laxOwnFilename", "import.meta.dirname": "__laxOwnDirname" },
  });
  return [
    `import { fileURLToPath as __laxFileURLToPath } from "node:url";`,
    `import { dirname as __laxDirname } from "node:path";`,
    `const __laxOwnUrl = new URL(${JSON.stringify(relFromDist)}, import.meta.url).href;`,
    `const __laxOwnFilename = __laxFileURLToPath(__laxOwnUrl);`,
    `const __laxOwnDirname = __laxDirname(__laxOwnFilename);`,
    code,
  ].join("\n");
}

function distPlugin(distDir, entry) {
  const separate = new Map(); // abs path -> waits at load
  const kept = [];
  const bundled = { count: 0 };
  return {
    kept,
    bundled,
    plugin: {
      name: "lax-dist",
      setup(b) {
        b.onResolve({ filter: /^\.\.?\// }, async (args) => {
          if (!args.importer) return undefined;
          const abs = resolve(args.resolveDir, args.path);
          if (abs === entry || !abs.startsWith(distDir + sep) || !abs.endsWith(".js")) return undefined;
          if (!separate.has(abs)) {
            const source = readFileSync(abs, "utf8");
            const waits = await waitsAtLoad(source);
            if (waits && OWN_IMPORT_RE.test(source)) {
              throw new Error(`${toPosix(relative(distDir, abs))} waits at load (top-level await) and imports other LAX modules, so it cannot be bundled without a second copy of them. Load what it awaits on first use instead.`);
            }
            separate.set(abs, waits);
            if (waits) kept.push(toPosix(relative(distDir, abs)));
          }
          if (!separate.get(abs)) return undefined;
          return { path: `./${toPosix(relative(distDir, abs))}`, external: true };
        });
        b.onLoad({ filter: /\.js$/ }, async (args) => {
          if (!args.path.startsWith(distDir + sep)) return undefined;
          const source = readFileSync(args.path, "utf8");
          bundled.count++;
          return { contents: await keepModuleUrl(source, `./${toPosix(relative(distDir, args.path))}`), loader: "js" };
        });
      },
    },
  };
}

/** The file beside the bundle naming the build both the server and its workers run. */
export const BUILD_ID_FILE = ".build-id";

/**
 * Stamp <distDir>/.build-id with a hash of the compiled code as tsc wrote it,
 * before the bundle replaces index.js. A delegated worker (a child process)
 * loads the unbundled files, and the bundle renames variables and drops
 * comments, so the server and the worker print the same tool's function
 * differently: a check comparing that text refused every worker from the
 * bundled server (2026-12-03 to 12-12). Both read this one id instead
 * (src/canonical-loop/worker-code-freshness.ts). index.js is left out: it is
 * the bundle afterwards, and the bundle is built from the files hashed here.
 */
export function writeBuildId(distDir) {
  const files = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) files.push(toPosix(relative(distDir, p)));
    }
  };
  walk(distDir);
  const hash = createHash("sha256");
  for (const rel of files.filter((f) => f !== "index.js").sort()) {
    hash.update(`${rel}\0`).update(readFileSync(join(distDir, rel))).update("\0");
  }
  const id = hash.digest("hex");
  writeFileSync(join(distDir, BUILD_ID_FILE), `${id}\n`);
  return id;
}

/** Bundle <distDir>/index.js in place. Returns what it did, for the log. */
export async function bundleServer(distDir) {
  const dir = resolve(distDir);
  const entry = resolve(dir, "index.js");
  const head = readFileSync(entry, "utf8").slice(0, BUNDLE_MARKER.length);
  if (head === BUNDLE_MARKER) return { skipped: true, modules: 0, kept: [] };
  writeBuildId(dir);
  const { plugin, kept, bundled } = distPlugin(dir, entry);
  const out = `${entry}.bundle-tmp`;
  await build({
    entryPoints: [entry],
    outfile: out,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    // No metafile: esbuild 0.27 crashes parsing an empty one when the build
    // fails, so a refused module would kill the process instead of naming it.
    logLevel: "silent",
    plugins: [plugin],
    banner: { js: BUNDLE_MARKER },
  });
  renameSync(out, entry);
  return { skipped: false, modules: bundled.count, kept };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const distDir = process.argv[2] || "dist";
  const entry = toPosix(relative(process.cwd(), resolve(distDir, "index.js")));
  const t0 = Date.now();
  try {
    const r = await bundleServer(distDir);
    console.log(r.skipped
      ? `[bundle-server] ${entry} is already a bundle`
      : `[bundle-server] ${r.modules} modules into ${entry} in ${Date.now() - t0} ms${r.kept.length ? `; kept separate (top-level await): ${r.kept.join(", ")}` : ""}`);
  } catch (e) {
    rmSync(resolve(distDir, "index.js.bundle-tmp"), { force: true });
    console.error(`[bundle-server] ${e.message ?? e}`);
    process.exit(1);
  }
}
