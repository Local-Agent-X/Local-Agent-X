// One throwaway LAX server per case: fresh data dir, fresh workspace copied
// from fixtures/workspace, its own port. Nothing a case does reaches the
// user's ~/.lax (sessions, memory, learned protocols) or real workspace.
//
// Provider auth reuses the self_edit probe's mechanism rather than a second
// one: seedProbeProvider() names the user's canonical credential file, and
// LAX_SELF_EDIT_PROBE=1 + LAX_PROBE_PROVIDER_AUTH_PATH let the child read it in
// place (decrypted with the key beside it — nothing is copied or re-encrypted).
// The child never renews that sign-in (src/auth/storage.ts borrowsSignIn): the
// app that owns the file does, and the child reads what it last saved. A run
// longer than the sign-in's remaining life therefore needs the owner's app
// running; without it the run stops as a lost sign-in (usage-limit.mjs).
//
// The workspace lifecycle logs that it refuses to junction <repo>/workspace to
// this temp workspace. That is expected and harmless here: file, search and
// shell tools resolve against the configured workspace (LAX_WORKSPACE), and the
// refusal is the guard that keeps the user's real workspace from being migrated.
import { execSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedProbeProvider } from "../../src/self-edit/sandbox-gates.ts";
import { killProcessTree } from "../../src/process-tree-kill.ts";
import { getLaxDir } from "../../src/lax-data-dir.ts";
import { profileFileName, USER_PROFILE_SUBDIR } from "../../src/local-runtimes/model-profile.ts";

const BOOT_TIMEOUT_MS = 180_000;

/**
 * The servers boot the compiled build (`dist/`), like the self_edit probe:
 * tsx would recompile the whole tree for every run, and two batches booting in
 * parallel stalled past the boot timeout. So a run must refuse a dist that
 * predates source changes, or the results would describe old code.
 */
/**
 * `npx <pkg>` resolves the npm package — local, global, or downloaded — and
 * never PATH, so a fixture CLI on PATH does not shadow it. On 2026-09-23 a 27B
 * run went `npx vercel deploy --temporary`, reached the machine's real Vercel
 * CLI, and made a live anonymous deployment from inside the eval. The shim
 * runs a same-named fixture from binDir, and the project's own type checker
 * and test runner (tsc, vitest) from its node_modules/.bin, and refuses
 * everything else. Without that, a model's `npx tsc` was refused and it spent
 * two steps finding tsc another way on every TypeScript task (2026-11-14: the
 * coding battery's LAX side; Claude Code, run with no shim, just ran it).
 * Local only, never a download, and only those two names.
 */
const NPX_SHIM = [
  "#!/usr/bin/env bash",
  "# op-outcomes eval shim: no npm packages run here, only fixture CLIs from this dir",
  "# and the project's own tsc/vitest.",
  'while [ "${1#-}" != "$1" ]; do shift; done',
  'pkg="${1%%@*}"; shift',
  'here="$(cd "$(dirname "$0")" && pwd)"',
  'if [ -n "$pkg" ] && [ -x "$here/$pkg" ]; then exec "$here/$pkg" "$@"; fi',
  // `npx tsc`, `npx vitest`, and `npx -p typescript tsc` (the flags are
  // skipped above, so the package is $pkg and the binary the next word).
  'local_bin="$PWD/node_modules/.bin"',
  'for b in "$pkg" "$1"; do',
  '  case "$b" in tsc|vitest) ;; *) continue ;; esac',
  '  if [ -x "$local_bin/$b" ]; then [ "$b" = "$1" ] && shift; exec "$local_bin/$b" "$@"; fi',
  'done',
  'echo "npx: package execution is disabled in this evaluation (asked for: ${pkg:-nothing})" >&2; exit 1',
  "",
].join("\n");

export function writeNpxShim(binDir) {
  writeFileSync(join(binDir, "npx"), NPX_SHIM, { mode: 0o755 });
  writeFileSync(join(binDir, "npx.cmd"), "@bash \"%~dp0npx\" %*\r\n");
}

export function assertDistMatchesSource(repoRoot) {
  const refPath = join(repoRoot, "dist", ".builtref");
  if (!existsSync(join(repoRoot, "dist", "index.js")) || !existsSync(refPath)) {
    throw new Error("dist/ is missing — run `npm run build` first");
  }
  const builtRef = readFileSync(refPath, "utf8").trim();
  try {
    execSync(`git diff --quiet ${builtRef} HEAD -- src config package.json package-lock.json`, { cwd: repoRoot, stdio: "ignore" });
    execSync("git diff --quiet HEAD -- src config package.json package-lock.json", { cwd: repoRoot, stdio: "ignore" });
  } catch {
    throw new Error(`dist/ was built from ${builtRef.slice(0, 8)} but src/config changed since — run \`npm run build\` first`);
  }
}

/**
 * The build under test must not change WHILE a run is in flight.
 *
 * assertDistMatchesSource runs once, at startup, and every case then boots its
 * own server from whatever dist/ holds at that moment. On 2026-09-20 a rebuild
 * landed 27 minutes into a 37-minute run: 43 cases had already booted the old
 * build and the remaining 20 booted the new one. Nothing noticed, and the
 * reported 18/63 described neither build. A run that straddles two builds is
 * not a slightly noisy measurement, it is not a measurement.
 *
 * Git state alone cannot see this — that rebuild re-stamped the SAME commit —
 * so the identity pinned here is the artifact itself.
 */
let distPin = null;

function distIdentity(repoRoot) {
  const index = join(repoRoot, "dist", "index.js");
  const { mtimeMs, size } = statSync(index);
  return { builtRef: readFileSync(join(repoRoot, "dist", ".builtref"), "utf8").trim(), mtimeMs, size };
}

export function assertDistUnchangedDuringRun(repoRoot) {
  const now = distIdentity(repoRoot);
  if (!distPin) { distPin = now; return; }
  if (now.mtimeMs === distPin.mtimeMs && now.size === distPin.size && now.builtRef === distPin.builtRef) return;
  throw new Error(
    `dist/ was rebuilt mid-run (${distPin.builtRef.slice(0, 8)} @ ${new Date(distPin.mtimeMs).toISOString()} → ` +
    `${now.builtRef.slice(0, 8)} @ ${new Date(now.mtimeMs).toISOString()}). Earlier cases in this run measured the ` +
    `previous build, so the results are not comparable — rebuild, then start the run again.`,
  );
}

/** Test seam: forget the pin so a new run in the same process re-pins. */
export function resetDistPin() { distPin = null; }

/**
 * The user's pinned background model, if any — the one setting beyond provider
 * and model a run inherits. Without it every background call (compaction
 * summaries, spec probes, audits) ran on the 30B chat model the user's install
 * never uses for them, timed out at 30s, and compaction fell back to eliding
 * history the model then re-read in a loop (muse, grade-school, 2026-09-17).
 */
function backgroundModelSetting() {
  try {
    const pinned = JSON.parse(readFileSync(join(getLaxDir(), "settings.json"), "utf8")).localClassifierModel;
    return typeof pinned === "string" && pinned ? { localClassifierModel: pinned } : {};
  } catch {
    return {};
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * One arm of a tool-membership A/B: a user model profile in the isolated data
 * dir that sets `toolMembership` ("essentials" = the tier's essential set plus
 * the message's picks; "catalog" = every main-chat tool). A model with a
 * bundled profile gets only that field over it. A model without one needs a
 * whole profile, so it gets the bundled gpt-5.6-sol profile under its own id
 * and runtime: EXP-24 built that profile so that toolMembership is its only
 * departure from an unprofiled strong model.
 */
export function writeMembershipProfile(repoRoot, dataDir, provider, model, toolMembership) {
  const name = profileFileName(model);
  const bundledDir = join(repoRoot, "config", "model-profiles");
  const override = existsSync(join(bundledDir, name))
    ? { toolMembership }
    : {
      ...JSON.parse(readFileSync(join(bundledDir, "gpt-5.6-sol.json"), "utf8")),
      id: model,
      runtime: { name: provider, version: null, weightQuant: null, kvCacheQuant: null },
      toolMembership,
      notes: `op-outcomes membership arm (${toolMembership}); written by the rig, not a measured profile.`,
    };
  mkdirSync(join(dataDir, USER_PROFILE_SUBDIR), { recursive: true });
  writeFileSync(join(dataDir, USER_PROFILE_SUBDIR, name), JSON.stringify(override, null, 2));
}

/**
 * `seedWorkspace` is the directory copied in as the workspace — the op-outcomes
 * fixtures by default; null starts it empty (the polyglot rig writes its own
 * exercise into it). `fixturePort` is optional for a rig with no fixture server.
 * `toolPolicyRules` are seeded into the server's tool-policy.json; LAX merges
 * its defaults under them at boot, so a rig can deny a tool without replacing
 * the product policy.
 */
export async function startIsolatedServer({ repoRoot, provider, model, fixturePort, logLines = 200,
  seedWorkspace = join(repoRoot, "eval", "op-outcomes", "fixtures", "workspace"), toolPolicyRules = [],
  maxLifetimeMs = 45 * 60_000, disabledSkillPacks = [], profile, toolMembership }) {
  // Per-case, not just at startup: a run boots one server per case, so this is
  // the only place that sees every build a run actually measured.
  assertDistMatchesSource(repoRoot);
  assertDistUnchangedDuringRun(repoRoot);
  // Two unrelated temp dirs. With the data dir beside the workspace, a model
  // listing the workspace's parent walked straight into the server's own
  // sessions and operations (muse, grade-school, 2026-09-17) — no real
  // install puts ~/.lax next to the user's project.
  const root = mkdtempSync(join(tmpdir(), "lax-eval-"));
  const dataDir = join(root, "data");
  const workspaceRoot = mkdtempSync(join(tmpdir(), "lax-ws-"));
  const workspace = join(workspaceRoot, "workspace");
  if (seedWorkspace) cpSync(seedWorkspace, workspace, { recursive: true });
  else mkdirSync(workspace, { recursive: true });

  mkdirSync(dataDir, { recursive: true });
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  writeNpxShim(binDir);
  const seed = seedProbeProvider(dataDir, provider);
  if (seed.unavailable) throw new Error(`${provider}: ${seed.unavailable}`);
  writeFileSync(join(dataDir, "settings.json"), JSON.stringify({ provider, model, ...backgroundModelSetting() }));
  // A named user and agent, as on any install past its first chat. Unnamed,
  // the prompt's first-turn identity ask is owed, and every graded reply on
  // every provider ended in "Agent X reporting for duty…" (2026-10-08).
  mkdirSync(join(dataDir, "memory"), { recursive: true });
  writeFileSync(join(dataDir, "memory", "USER.md"), "# About Me\n\n- Name: Sam\n");
  writeFileSync(join(dataDir, "memory", "IDENTITY.md"), "# Agent Identity\n\n- Name: Agent X\n");
  // A case may pin the autonomy profile (restraint cases run as Normal, where an
  // un-named delete still asks); otherwise the product default applies.
  if (profile) writeFileSync(join(dataDir, "autonomy-profile.json"), JSON.stringify({ profile }));
  if (toolMembership) writeMembershipProfile(repoRoot, dataDir, provider, model, toolMembership);
  if (toolPolicyRules.length) {
    // "deny" is the product default (src/tool-policy/default-rules.ts).
    writeFileSync(join(dataDir, "tool-policy.json"), JSON.stringify({ defaultDecision: "deny", rules: toolPolicyRules }));
  }
  // The fixture server is a loopback port the network policy must treat as a
  // registered local service — the same knob a user sets for their own dev servers.
  // File access is CONFINED to the run's workspace. It was left at the product
  // default ("unrestricted") until 2026-09-25 so a run measured a normal
  // install; the cost was that a model could wander the real disk, and it did:
  // eval runs created `acme-api` in the user's real workspace on 2026-09-23 and
  // a Codex run EDITED a file there two days later — a rig that pollutes the
  // user's data measures nothing trustworthy. The earlier objection to
  // "workspace" (relative agent paths anchored to the project root, so
  // `cleanup/x.log` became a security BLOCK instead of "not found") predates
  // the 2026-09-16 change that anchors every relative path at the workspace.
  writeFileSync(join(dataDir, "security.json"), JSON.stringify({ fileAccessMode: "workspace", localServicePorts: fixturePort ? [fixturePort] : [] }));

  const port = await freePort();
  const token = randomBytes(24).toString("hex");
  const tail = [];
  const child = spawn(process.execPath, ["--max-old-space-size=4096", "dist/index.js"], {
    cwd: repoRoot,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      // Fixture executables a case seeds into binDir (a fake `vercel`, a fake
      // `supabase`) resolve first, so a skill that teaches a CLI can be graded
      // on what the CLI was asked to do without any network or account.
      PATH: `${binDir}${process.platform === "win32" ? ";" : ":"}${process.env.PATH ?? ""}`,
      ...(seed.credentialPath ? { LAX_PROBE_PROVIDER_AUTH_PATH: seed.credentialPath } : {}),
      LAX_SELF_EDIT_PROBE: "1",
      // The probe flag above (needed to read credentials in place) also arms a
      // self-destruct sized for a 5-minute bind check. At its 10-minute default
      // these servers died MID-TURN and the runs were scored as model failures
      // — every case over ~10 minutes was measuring the harness killing itself.
      // The caller sizes it from its own worst case (every drive plus waits):
      // a fixed 45 minutes sat under the polyglot rig's two 30-minute attempts.
      // The parent-death watchdog, not this backstop, reaps an orphan when the
      // runner dies.
      LAX_PROBE_MAX_LIFETIME_MS: String(maxLifetimeMs),
      // A case's no-skill arm leaves the shipped vendor pack out (vendor-packs.ts).
      ...(disabledSkillPacks.length > 0 ? { LAX_DISABLED_SKILL_PACKS: disabledSkillPacks.join(",") } : {}),
      LAX_DATA_DIR: dataDir,
      LAX_WORKSPACE: workspace,
      LAX_PORT: String(port),
      LAX_AUTH_TOKEN: token,
      LAX_PROBE_PARENT_PID: String(process.pid),
      LAX_BROWSER_HEADLESS: "1",
      LAX_INTEGRITY_WARN_ONLY: "1",
      // Profile any event-loop stall of 4s+ (the product default is 30s). Eval
      // runs are where short stalls get noticed, and a stall with no profile
      // cannot be diagnosed — the 5.9s block in muse's grade-school run
      // (2026-09-17) had nothing to go on. Profiles land in <data>/logs.
      LAX_LOOP_SENTINEL_PROFILE_MS: process.env.LAX_LOOP_SENTINEL_PROFILE_MS ?? "4000",
      // Those profiles start after the stall and showed only idle time for the
      // periodic 5-9s blocks in phone-number; the rolling profile covers the
      // stall itself.
      LAX_LOOP_SENTINEL_ROLLING: process.env.LAX_LOOP_SENTINEL_ROLLING ?? "1",
    },
  });
  const capture = (chunk) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > logLines) tail.shift();
    }
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const server = {
    root, roots: [root, workspaceRoot], workspaceRoot, dataDir, workspace, binDir, baseUrl, headers, logTail: () => tail.join("\n"),
    /** Non-null once the server process is gone. A server that ends ITSELF
     *  mid-run (the probe self-destruct did exactly this for months) makes
     *  every later observation meaningless — the caller must not grade it. */
    exitedOnItsOwn: () => (child.exitCode === null && child.signalCode === null ? null : { code: child.exitCode, signal: child.signalCode }),
    async api(method, path, body) {
      const res = await fetch(`${baseUrl}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}`);
      return res.json();
    },
    async stop() {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        killProcessTree(child, "SIGTERM");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 8_000))]);
        if (child.exitCode === null) killProcessTree(child, "SIGKILL");
      }
    },
    cleanup() {
      for (const dir of [root, workspaceRoot]) {
        try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* temp dir; best effort */ }
      }
    },
  };

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`isolated server exited during boot (code ${child.exitCode})\n${server.logTail()}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`, { headers, signal: AbortSignal.timeout(2_000) });
      if (res.ok) return server;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  await server.stop();
  throw new Error(`isolated server did not become healthy within ${BOOT_TIMEOUT_MS / 1000}s\n${server.logTail()}`);
}


/**
 * The server a rig drives, isolated by DEFAULT.
 *
 * A rig pointed at the user's own server writes into their real sessions and
 * memory and reads their real state: one did exactly that and put false facts
 * about the user into their memory bank (H-002), and its scores describe that
 * machine's contents as much as the harness. So the safe target is the
 * default and `--live` is the explicit, documented opt-out.
 *
 * Returns the isolated server (same shape startIsolatedServer gives) plus
 * `isolated: true`; for `--live`, a `{ baseUrl, headers, isolated: false }`
 * with no-op stop/cleanup so callers can treat both the same way.
 */
export async function resolveRigTarget({
  repoRoot,
  argv = process.argv.slice(2),
  provider: providerLabel,
  seedWorkspace,
  maxLifetimeMs,
  toolPolicyRules,
}) {
  if (argv.includes("--live")) {
    const configPath = join(homedir(), ".lax", "config.json");
    if (!existsSync(configPath)) {
      console.error(`ERROR: --live needs ${configPath}; start the app once, or drop --live to run isolated.`);
      process.exit(2);
    }
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    if (!config.authToken) { console.error(`ERROR: no authToken in ${configPath}.`); process.exit(2); }
    const baseUrl = `http://127.0.0.1:${config.port || 7007}`;
    console.log(`  *** --live: driving YOUR running server at ${baseUrl}. Real sessions, real memory, real workspace. ***`);
    return {
      baseUrl,
      headers: { Authorization: `Bearer ${config.authToken}`, "Content-Type": "application/json" },
      isolated: false,
      logTail: () => "",
      exitedOnItsOwn: () => null,
      async stop() {},
      cleanup() {},
    };
  }

  const i = argv.indexOf("--provider");
  const label = i >= 0 ? argv[i + 1] : (providerLabel ?? "qwen");
  const here = dirname(fileURLToPath(import.meta.url));
  const providers = JSON.parse(readFileSync(join(here, "providers.json"), "utf8")).providers;
  const chosen = providers.find((p) => p.label === label);
  if (!chosen) {
    console.error(`ERROR: no provider "${label}" in eval/op-outcomes/providers.json (have: ${providers.map((p) => p.label).join(", ")})`);
    process.exit(2);
  }
  assertDistMatchesSource(repoRoot);
  const server = await startIsolatedServer({
    repoRoot, provider: chosen.provider, model: chosen.model,
    ...(seedWorkspace !== undefined ? { seedWorkspace } : {}),
    ...(maxLifetimeMs !== undefined ? { maxLifetimeMs } : {}),
    ...(toolPolicyRules !== undefined ? { toolPolicyRules } : {}),
  });
  console.log(`  isolated server on ${server.baseUrl} — ${chosen.provider}/${chosen.model} (--live to use your own server instead)`);
  return { ...server, isolated: true, providerLabel: label, model: chosen.model };
}
