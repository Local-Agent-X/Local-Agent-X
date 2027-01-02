// What waits for a provider: nothing is moved to another one, the user is told once, nothing
// is lost, and it starts when the provider is connected again.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ connected: new Set<string>(), extract: vi.fn(), sweep: vi.fn() }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential: async (id: string) => (world.connected.has(id) ? { provider: id, credential: `key-${id}`, source: "secrets-store" } : null) }));
vi.mock("../../providers/ai-connections.js", () => ({ isAiConnected: (id: string) => world.connected.has(id) }));
vi.mock("../../memory/extract.js", () => ({ runExtraction: world.extract }));
vi.mock("../../protocols/curator/state.js", async (importOriginal) => ({ ...(await importOriginal<object>()), shouldCurate: () => true }));

const { extractImportedFacts } = await import("../../conversation/ingest.js");
const { inboxStore } = await import("../../inbox/index.js");
const { inboxSignInProblem } = await import("../../inbox/producers.js");
const { runConsolidation } = await import("../../memory/consolidation-pipeline.js");
const { runCuratorWhenDue } = await import("../../protocols/curator.js");
const { resolveProviderContext } = await import("../../providers/resolve-provider-context.js");
const { setSetting } = await import("../../settings.js");
const { startWaitingWork } = await import("./waiting-work-job.js");

let dir: string;
const startHeld = vi.fn(() => []);
const deps = { cronService: { settings: { enabled: true }, list: startHeld }, memoryIndex: { name: "memory" }, secretsStore: { get: () => undefined } } as unknown as Parameters<typeof startWaitingWork>[0];
const open = () => inboxStore().list().filter((item) => !item.resolvedAt).map((item) => item.title);
const SAID = "Anthropic Claude isn't connected, so its work is waiting";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-waiting-work-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  world.connected = new Set(["xai", "codex"]); // others, which nothing may move to
  world.extract.mockReset().mockResolvedValue({ sessionsAnalyzed: 1, factsExtracted: 1, operations: {} });
  world.sweep.mockReset().mockResolvedValue({ examined: 0, replaced: 0, backlogLeft: false });
  setSetting("provider", "anthropic");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

it("the user is told once, and again only after it was connected in between", async () => {
  for (let i = 0; i < 3; i++) { expect(await resolveProviderContext()).toBeNull(); await startWaitingWork(deps); }
  expect(open()).toEqual([SAID]);
  inboxStore().dismiss(inboxStore().list()[0].id);
  await resolveProviderContext();
  expect(open()).toEqual([]);

  world.connected.add("anthropic");
  await startWaitingWork(deps);
  world.connected.delete("anthropic");
  await resolveProviderContext();
  expect(open()).toEqual([SAID]);
  world.connected.add("anthropic");
  await startWaitingWork(deps);
  expect(open()).toEqual([]);
});

it("the notice that the sign-in was lost has told them already", async () => {
  inboxSignInProblem({ provider: "anthropic", label: "Claude", state: "lost", detail: "d", day: "2027-01-01" });
  await resolveProviderContext();
  expect(open()).toEqual(["Claude is signed out"]);
});

it("an import's facts are owed until a provider can extract them, and extracted once", async () => {
  await extractImportedFacts(deps.memoryIndex);
  await startWaitingWork(deps);
  expect(world.extract).not.toHaveBeenCalled();
  world.connected.add("anthropic");
  await startWaitingWork(deps);
  await startWaitingWork(deps);
  expect(world.extract).toHaveBeenCalledOnce();
});

it("an import that lands while another's facts are extracted is still owed", async () => {
  world.connected.add("anthropic");
  world.extract.mockImplementationOnce(async () => { await extractImportedFacts(deps.memoryIndex); return { operations: {} }; });
  await extractImportedFacts(deps.memoryIndex);
  await startWaitingWork(deps);
  await startWaitingWork(deps);
  expect(world.extract).toHaveBeenCalledTimes(2);
});

it("an import cut off by a sign-out is owed still", async () => {
  world.connected.add("anthropic");
  world.extract.mockImplementationOnce(async () => { world.connected.delete("anthropic"); return { operations: {} }; });
  await extractImportedFacts(deps.memoryIndex);
  world.connected.add("anthropic");
  await startWaitingWork(deps);
  expect(world.extract).toHaveBeenCalledTimes(2);
});

it("stored facts are not taken as examined with nobody to examine them", async () => {
  const sweep = () => runConsolidation({ sweepSupersededFacts: world.sweep } as never, { consolidate: false, supersede: 5, conductRules: false, reflect: false, operational: false });
  await sweep();
  expect(world.sweep).not.toHaveBeenCalled();
  world.connected.add("anthropic");
  await sweep();
  expect(world.sweep).toHaveBeenCalledWith(5);
});

it("the day's look over the protocols waits for the provider that judges them", async () => {
  expect(await runCuratorWhenDue()).toBeNull();
});
