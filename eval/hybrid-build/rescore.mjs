#!/usr/bin/env -S npx tsx
// Score a kept app again (after a judge or driver fix) without building it
// again: run.mjs keeps every built app beside its result.
//
//   npx tsx eval/hybrid-build/rescore.mjs --app <kept app dir> [--fixture tip-split] [--judge claude]
//
// Prints the scorer's result; writes nothing.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scoreApp } from "./judge.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const app = arg("app");
if (!app) { console.error("--app <kept app dir> is required"); process.exit(2); }
const privateDir = process.env.LAX_EVAL_PRIVATE_DIR ?? join(homedir(), ".lax-eval-private");
const scenariosDir = join(privateDir, "hybrid-build", "fixtures", arg("fixture", "tip-split"), "scenarios");
const label = arg("judge", "claude");
const judge = JSON.parse(readFileSync(join(repoRoot, "eval", "op-outcomes", "providers.json"), "utf8")).providers.find((p) => p.label === label);
if (!judge) { console.error("--judge is a label in eval/op-outcomes/providers.json"); process.exit(2); }
console.log(JSON.stringify(await scoreApp({ repoRoot, judge, projectDir: app, scenariosDir }), null, 2));
process.exit(0);
