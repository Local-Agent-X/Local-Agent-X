import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { removeTestRoot } from "./leftover-temp-roots.js";

// Canonicalize the temp root BEFORE anything mints a temp dir. macOS hands
// every process a symlinked TMPDIR (/var/folders/… → /private/var/folders/…),
// so fixtures that build roots via mkdtempSync(join(tmpdir(), …)) and then
// compare against product output that canonicalizes paths (realpathSync) fail
// with "/var vs /private/var" — and fail-closed "linked ancestor" guards
// (installer data-root, plugin-system) reject the root outright. os.tmpdir()
// re-reads the env on every call, so realpathing it here — the shared vitest
// setup file, which runs before each test file — is the ONE seam that gives
// every fixture (and every child process that inherits the env) a canonical,
// symlink-free temp root. Windows spells the variable TMP/TEMP; set all three.
// The native resolver, not the JS one: on a Windows runner TEMP is spelled
// with an 8.3 short name (C:\Users\RUNNER~1\…), which only the OS expands —
// product code canonicalizes with realpathSync.native, so a fixture rooted in
// the short form compared unequal to the long form the product returned.
try {
  const canonicalTmp = realpathSync.native(tmpdir());
  process.env.TMPDIR = canonicalTmp;
  process.env.TMP = canonicalTmp;
  process.env.TEMP = canonicalTmp;
} catch {
  // tmpdir unresolvable — leave the env alone; the failing fixture will say so.
}

// Per-file test isolation. Runs before each test file (vitest setupFiles).
//
// Point HOME/USERPROFILE at a throwaway dir so getLaxDir() resolves to a
// clean <home>/.lax that this file owns — same isolation the auth tests do
// by hand. Seed settings.json with a model so canonical-loop model
// resolution (getSetting("model")) is deterministic: pointed at the real
// ~/.lax these tests passed only on a developer machine that happened to
// have a model configured, and failed on a clean CI runner. Never touches
// the developer's real ~/.lax. Tests that set their own HOME / LAX_DATA_DIR
// override this.
const home = mkdtempSync(join(tmpdir(), "lax-home-"));
const laxDir = join(home, ".lax");
mkdirSync(laxDir, { recursive: true });
writeFileSync(join(laxDir, "settings.json"), JSON.stringify({ model: "claude-sonnet-4-6" }), "utf-8");
process.env.HOME = home;
process.env.USERPROFILE = home;
// No test touches the checkout's workspace/ — per-machine user data — unless it
// opts in. The default config's "./workspace" is that folder, so any test that
// wrote through the workspace (a fixture, a thumbnail, an opened database)
// wrote into it: two did (2026-10-16), and another test asserts nothing
// changed it. Each file gets a workspace of its own instead, nested under its
// temp folder because the file-access gate allows the workspace's PARENT — a
// workspace directly in tmpdir would put every tmpdir fixture inside the zone.
// An env override, so it holds for a test that points HOME or LAX_DATA_DIR
// elsewhere; ensureWorkspaceLink never links the checkout to a temp workspace.
// A test that exercises the default workspace deletes it.
const workspaceHost = mkdtempSync(join(tmpdir(), "lax-workspace-"));
process.env.LAX_WORKSPACE = join(workspaceHost, "app", "workspace");
mkdirSync(process.env.LAX_WORKSPACE, { recursive: true });
// No test makes, lists or deletes a worktree in the machine's worktree folder
// (%TEMP%/lax-worktrees), which the installed app is using. The build engine
// names its worktrees there (autobuild-c<n>, now with the project's key); a test that cleared "its"
// autobuild-c1..c3 deleted a running build's chunk 3 twice (2026-11-22), and
// the boot sweep and recovery tests walk the same folder. Each file gets one
// of its own.
const worktreeHost = mkdtempSync(join(tmpdir(), "lax-test-worktrees-"));
process.env.LAX_WORKTREE_BASE = join(worktreeHost, "lax-worktrees");
// Never route a test's safe-delete into the developer's real OS Trash — force
// the ~/.lax fallback so trash assertions are deterministic and self-contained.
process.env.LAX_NO_NATIVE_TRASH = "1";
// No test's git may reach a network remote. The pre-publish review runs `git
// push --dry-run` in whatever repository a publishing command's directory is
// in — for a test that is often this checkout, whose origin is GitHub. Git
// itself honors GIT_ALLOW_PROTOCOL for every transport, in this process and
// every child it spawns: only local-path remotes work, and a test that needs a
// remote builds a bare one on disk.
process.env.GIT_ALLOW_PROTOCOL = "file";
// A unit test never drives the machine's Windows shell cage. With the helper
// installed (a developer box, not a CI runner), guarded mode is live: a caged
// spawn grants the sandbox account ACLs on real folders, 10+ s each, and the
// outcome depends on what the box has installed. The helper is looked up under
// %ProgramData% or LAX_WIN_CAGE_HELPER; a test that needs one points there itself.
process.env.ProgramData = join(home, "ProgramData");
delete process.env.LAX_WIN_CAGE_HELPER;

// A unit test never reaches a real local model server. Two tests sent warms
// to the developer's running Ollama on every run (2026-09-28) because their
// fake runtime used Ollama's real address; on a box with a model server up,
// that loads models on the GPU mid-eval, and the tests' outcome depended on
// what happened to be installed. An unmocked fetch to a loopback Ollama
// (11434) or LM Studio (1234) port now fails loudly; a test that means to
// talk to one stubs fetch (vi.stubGlobal / vi.spyOn replace this wrapper) or
// runs a fake server on a port of its own.
const LOCAL_MODEL_PORTS = new Set(["11434", "1234"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url: URL | null = null;
  try { url = new URL(raw); } catch { /* not an absolute URL — let fetch reject it */ }
  if (url && LOOPBACK_HOSTS.has(url.hostname) && LOCAL_MODEL_PORTS.has(url.port)) {
    throw new Error(`unit test tried to reach a real local model server at ${url.origin}${url.pathname} — stub fetch or the residency/discovery call`);
  }
  return realFetch(input, init);
}) as typeof fetch;

// Windows releases a folder some time after the last process in it exits (and
// an indexer or scanner may hold it longer), so a root Windows still holds is
// deleted at the end of the run instead (leftover-temp-roots.ts).
afterAll(async () => {
  await Promise.all([removeTestRoot(home), removeTestRoot(workspaceHost), removeTestRoot(worktreeHost)]);
});
