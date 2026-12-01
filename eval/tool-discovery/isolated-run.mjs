#!/usr/bin/env node
/**
 * Tool-discovery eval in an ISOLATED server: does the agent reach the right
 * tool for an everyday request, at a given tool membership?
 *
 *   npx tsx eval/tool-discovery/isolated-run.mjs --provider claude-ess [--repeat 2] [--only settings]
 *
 * `--provider` is a label from eval/op-outcomes/providers.json, so the same
 * arms (catalog vs essentials, written by writeMembershipProfile) run here.
 * One isolated server per arm: its own data dir and workspace, so a request
 * like "turn off shell access" can never change the user's real settings
 * (run.mjs, the live mode, is what the pre-commit eval gate uses).
 *
 * Every case goes through /api/eval/run in dry-run mode, which captures each
 * call without running it, except tool_search, which runs for real so a load
 * is a real load. The endpoint waits for the whole turn (untilTurnEnds), and
 * score.mjs passes a case that reached an expected tool by any route.
 *
 * Stops the arm at the first "out of usage" error (usage-limit.mjs).
 */
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertDistMatchesSource, startIsolatedServer } from "../op-outcomes/isolated.mjs";
import { usageLimitOf } from "../op-outcomes/usage-limit.mjs";
import { scoreDiscoveryCase } from "./score.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const LABEL = opt("--provider");
const REPEAT = Math.max(1, Number(opt("--repeat")) || 1);
const ONLY = opt("--only");
const CASE_TIMEOUT_MS = 120_000;

const provider = JSON.parse(readFileSync(join(REPO_ROOT, "eval", "op-outcomes", "providers.json"), "utf8")).providers.find((p) => p.label === LABEL);
if (!provider) { console.error(`--provider must be a label in eval/op-outcomes/providers.json (got "${LABEL}")`); process.exit(2); }
const cases = JSON.parse(readFileSync(join(HERE, "cases.json"), "utf8")).cases.filter((c) => !ONLY || c.id.includes(ONLY));
if (cases.length === 0) { console.error(`no case matches "${ONLY}"`); process.exit(2); }

async function runOne(server, c) {
  try {
    const res = await fetch(`${server.baseUrl}/api/eval/run`, {
      method: "POST", headers: server.headers,
      body: JSON.stringify({ message: c.message, timeoutMs: CASE_TIMEOUT_MS, untilTurnEnds: true }),
      signal: AbortSignal.timeout(CASE_TIMEOUT_MS + 30_000),
    });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    return await res.json();
  } catch (e) {
    return { error: e.message };
  }
}

assertDistMatchesSource(REPO_ROOT);
const server = await startIsolatedServer({
  repoRoot: REPO_ROOT, provider: provider.provider, model: provider.model, toolMembership: provider.toolMembership,
  maxLifetimeMs: (cases.length * REPEAT * (CASE_TIMEOUT_MS + 30_000)) + 15 * 60_000,
});
const results = [];
let stopped = null;
console.log(`tool-discovery (isolated): ${cases.length} case(s) × ${REPEAT} × ${provider.label} (${provider.provider}/${provider.model}${provider.toolMembership ? `, ${provider.toolMembership}` : ""})\n`);
try {
  outer: for (const c of cases) {
    for (let i = 0; i < REPEAT; i++) {
      const turn = await runOne(server, c);
      const outOfUsage = usageLimitOf([turn.error]);
      if (outOfUsage) { stopped = { atCase: c.id, reason: outOfUsage.slice(0, 300) }; break outer; }
      const r = { id: c.id, ...scoreDiscoveryCase(c, turn) };
      results.push(r);
      console.log(`  [${provider.label}] ${r.pass ? "PASS" : "FAIL"} ${c.id.padEnd(24)}${REPEAT > 1 ? ` #${i + 1}` : ""}  ${r.reason}`);
    }
  }
} finally {
  await server.stop();
  server.cleanup();
}

const pass = results.filter((r) => r.pass).length;
const byRoute = results.reduce((m, r) => ({ ...m, [r.route]: (m[r.route] ?? 0) + 1 }), {});
console.log(`\n  TOTAL   ${pass}/${results.length} reached the right tool  ${JSON.stringify(byRoute)}`);
if (stopped) console.log(`  STOPPED at ${stopped.atCase}: the provider account is out of usage. Totals are partial.`);
const outDir = join(HERE, "results");
mkdirSync(outDir, { recursive: true });
const outPath = join(outDir, `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${provider.label}-${process.pid}.json`);
writeFileSync(outPath, JSON.stringify({ provider, repeat: REPEAT, stopped, results }, null, 2));
console.log(`  results → ${outPath}`);
process.exit(stopped ? 4 : 0);
