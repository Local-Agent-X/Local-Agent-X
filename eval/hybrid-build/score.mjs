// Score a built project against held-out scenario files with one named judge,
// the same for every configuration run.mjs compares. Runs as its own process,
// on the data dir run.mjs prepared (the judge's settings and credential), so
// the scoring never reads the user's ~/.lax.
//
//   LAX_DATA_DIR=<judge dir> npx tsx eval/hybrid-build/score.ts \
//     --project <dir> --scenarios <dir> --provider anthropic --model claude-opus-5-5
//
// Prints one line, `SCORE {"passed":n,"of":m,"unjudged":k,"scenarios":[...]}`.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { resolveCredential } from "../../src/auth/resolve.ts";
import { runWithJudgmentProvider } from "../../src/classifiers/judgment-provider-scope.ts";
import { readLaunchSpec } from "../../src/auto-build/scenario-scorer/launch-spec.ts";
import { scoreScenarioFiles } from "../../src/auto-build/scenario-scorer/phase-gate-runner.ts";
import { isUnjudged } from "../../src/auto-build/scenario-scorer/types.ts";

const arg = (name: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || !process.argv[i + 1]) throw new Error(`--${name} is required`);
  return process.argv[i + 1];
};
const projectDir = arg("project");
const scenariosDir = arg("scenarios");
const provider = arg("provider");
const model = arg("model");

function print(result: object): never {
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
    ...(isUnjudged(r) ? { unjudged: r.abortReason } : { passed: r.passed, score: r.score, failed: r.failedCriteria }),
  })),
  ...("reason" in outcome ? { reason: outcome.reason } : {}),
});
