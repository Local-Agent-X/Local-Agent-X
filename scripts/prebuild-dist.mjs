import { execSync } from "node:child_process";

// Build the compiled server (dist/) at install time so the desktop can boot
// via plain node instead of tsx — skips the per-file transpile cost on every
// cold start. Non-fatal: dist is an optimization. If the build fails (e.g. a
// WIP type error during a dev install) the desktop's freshness gate falls
// back to tsx-from-source, so a failed dist build must never block install.
try {
  // The compile step of `build:runtime`, heap included: a bare `tsc` gets node's
  // default heap (~2 GB on an 8 GB machine) and died there out of memory.
  execSync("node --max-old-space-size=4096 scripts/tsc.mjs", { stdio: "inherit" });
  // One file for node to load instead of thousands; the same step
  // `build:runtime` runs (scripts/bundle-server.mjs says why).
  execSync("node scripts/bundle-server.mjs", { stdio: "inherit" });
  // tsc ignores .md and .mjs — mirror the bundled SKILL.md bodies and the
  // structure kit into dist/ so the compiled server resolves them. Same copy
  // step the `build` script runs.
  execSync("node scripts/copy-bundled-assets.mjs", { stdio: "inherit" });
} catch {
  console.warn("[prebuild-dist] early build failed — desktop will boot via tsx until `npm run build` succeeds");
}
