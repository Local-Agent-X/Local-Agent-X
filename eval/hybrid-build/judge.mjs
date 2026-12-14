// Score a built app against held-out scenarios with one named judge, in a
// child process (score.mjs) on a data dir of its own that holds only the
// judge's settings. Its credential is read in place, as the isolated servers
// read theirs (eval/op-outcomes/isolated.mjs).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedProbeProvider } from "../../src/self-edit/sandbox-gates.ts";
import { assertDistMatchesSource } from "../op-outcomes/isolated.mjs";

const here = dirname(fileURLToPath(import.meta.url));

/** The scorer's result: passed, of, unjudged, and each scenario's verdict and steps. */
export function scoreApp({ repoRoot, judge, projectDir, scenariosDir }) {
  // score.mjs runs the built scorer: a stale build would score with old code.
  assertDistMatchesSource(repoRoot);
  const judgeDir = mkdtempSync(join(tmpdir(), "lax-judge-"));
  const seeded = seedProbeProvider(judgeDir, judge.provider);
  writeFileSync(join(judgeDir, "settings.json"), JSON.stringify({ provider: judge.provider, model: judge.model }));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, "score.mjs"), "--project", projectDir, "--scenarios", scenariosDir, "--provider", judge.provider, "--model", judge.model], {
      cwd: repoRoot, stdio: ["ignore", "pipe", "inherit"],
      env: {
        ...process.env, LAX_DATA_DIR: judgeDir, LAX_SELF_EDIT_PROBE: "1",
        ...(seeded.credentialPath ? { LAX_PROBE_PROVIDER_AUTH_PATH: seeded.credentialPath } : {}),
      },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.on("close", () => {
      rmSync(judgeDir, { recursive: true, force: true });
      const line = out.split("\n").find((l) => l.startsWith("SCORE "));
      resolve(line ? JSON.parse(line.slice(6)) : { error: "the scorer printed no result", output: out.slice(-2000) });
    });
  });
}
