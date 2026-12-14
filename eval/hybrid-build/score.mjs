// Score a built project against held-out scenario files with one named judge,
// the same for every configuration run.mjs compares. Runs as its own process,
// on the data dir judge.mjs prepared (the judge's settings and credential), so
// the scoring never reads the user's ~/.lax.
//
// It runs the built scorer in dist/, the code the product runs, never the
// sources through tsx: esbuild wraps named functions in a __name() helper,
// the page reader's function is sent into the browser where no such helper
// exists, and every page read as blank (2026-12-14). The isolated servers
// already insist dist/ matches the sources.
//
//   LAX_DATA_DIR=<judge dir> node eval/hybrid-build/score.mjs \
//     --project <dir> --scenarios <dir> --provider anthropic --model claude-opus-5-5
//
// Prints one line, `SCORE {"passed":n,"of":m,"unjudged":k,"scenarios":[...]}`.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveCredential } from "../../dist/auth/resolve.js";
import { runWithJudgmentProvider } from "../../dist/classifiers/judgment-provider-scope.js";
import { readLaunchSpec } from "../../dist/auto-build/scenario-scorer/launch-spec.js";
import { scoreScenarioFiles } from "../../dist/auto-build/scenario-scorer/phase-gate-runner.js";
import { isUnjudged } from "../../dist/auto-build/scenario-scorer/types.js";

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`--${name} is required`);
  return process.argv[i + 1];
};
const projectDir = arg("project");
const scenariosDir = arg("scenarios");
const provider = arg("provider");
const model = arg("model");

function print(result) {
  console.log(`SCORE ${JSON.stringify(result)}`);
  process.exit(0);
}

const launch = readLaunchSpec(projectDir);
const scenarioPaths = readdirSync(scenariosDir).filter((f) => f.endsWith(".md")).sort().map((f) => join(scenariosDir, f));
if (launch.kind !== "ok") print({ passed: 0, of: scenarioPaths.length, unjudged: 0, error: `the build left no usable launch spec (${launch.kind}${"reason" in launch ? `: ${launch.reason}` : ""})` });

const apiKey = provider === "local" ? "ollama" : ((await resolveCredential(provider).catch(() => null))?.credential ?? "");
const outcome = await runWithJudgmentProvider(
  () => ({ provider, apiKey, model }),
  () => scoreScenarioFiles({ projectDir, launch: launch.spec, scenarioPaths, onProgress: (m) => console.error(`[score] ${m}`) }),
);
const reports = "reports" in outcome ? outcome.reports : [];
print({
  kind: outcome.kind,
  passed: reports.filter((r) => !isUnjudged(r) && r.passed).length,
  of: scenarioPaths.length,
  unjudged: reports.filter((r) => isUnjudged(r)).length,
  scenarios: reports.map((r) => ({
    file: r.scenarioPath.split(/[\\/]/).pop(),
    ...(isUnjudged(r) ? { unjudged: r.abortReason } : { passed: r.passed, score: r.score, failed: r.failedCriteria, reasoning: r.reasoning }),
    // What the driver did at each step, so a failure can be told apart from
    // a driver that could not do the step.
    steps: r.steps.map((st) => ({ step: st.index, action: st.action, outcome: st.outcome.slice(0, 300), pageAfter: st.pageAfter?.slice(0, 300) })),
  })),
  ...("reason" in outcome ? { reason: outcome.reason } : {}),
});
