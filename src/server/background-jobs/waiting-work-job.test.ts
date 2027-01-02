// What waits for a provider: nothing is moved to another one, the user is told once, nothing
// is lost, and it starts when the provider is connected again.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ connected: new Set<string>(), extract: vi.fn(), sweep: vi.fn() }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential: async (id: string) => (world.connected.has(id) ? { provider: id, credential: `key-${id}`, source: "secrets-store" } : null) }));
vi.mock("../../memory/extract.js", () => ({ runExtraction: world.extract }));
vi.mock("../../protocols/curator/state.js", async (importOriginal) => ({ ...(await importOriginal<object>()), shouldCurate: () => true }));

const { extractImportedFacts } = await import("../../conversation/ingest.js");
const { inboxStore } = await import("../../inbox/index.js");
const { inboxSignInProblem } = await import("../../inbox/producers.js");
const { runConsolidation } = await import("../../memory/consolidation-pipeline.js");
const { runCuratorWhenDue } = await import("../../protocols/curator.js");
const { resolveProviderContext } = await import("../../providers/resolve-provider-context.js");
const { setSetting } = await import("../../settings.js");
const { CronService } = await import("../../cron/cron-service.js");
const { ProviderNotConnectedError } = await import("../../agent-request/unattended-provider.js");
const { runForSession } = await import("../../session/private-session.js");
const { sessionModelPins } = await import("../../session/model-pin.js");
const { startWaitingWork } = await import("./waiting-work-job.js");

let dir: string;
let cronService: InstanceType<typeof CronService>;
let deps: Parameters<typeof startWaitingWork>[0];
const open = () => inboxStore().list().filter((item) => !item.resolvedAt).map((item) => item.title);
const SAID = "Anthropic Claude isn't connected, so its work is waiting";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-waiting-work-"));
  vi.stubEnv("LAX_DATA_DIR", dir);
  world.connected = new Set(["xai", "codex"]); // others, which nothing may move to
  world.extract.mockReset().mockResolvedValue({ sessionsAnalyzed: 1, factsExtracted: 1, operations: {} });
  world.sweep.mockReset().mockResolvedValue({ examined: 0, replaced: 0, backlogLeft: false });
  setSetting("provider", "anthropic");
  cronService = new CronService(dir);
  cronService.onExecute(async (id) => { throw new ProviderNotConnectedError(cronService.get(id)!.provider!); });
  deps = { cronService, memoryIndex: { name: "memory" }, sessionStore: { load: () => null }, secretsStore: { get: () => undefined }, config: {}, dataDir: dir } as unknown as typeof deps;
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

it("the notice is over once the user picked another provider, connected or not", async () => {
  await resolveProviderContext();
  expect(open()).toEqual([SAID]);
  setSetting("provider", "gemini");
  await startWaitingWork(deps);
  expect(open()).toEqual([]);
});

it("the notice stays while a job of its own is held for the provider, and goes when that is paused", async () => {
  setSetting("provider", "xai");
  const job = cronService.create("News", "24h", "Do it.", false, { provider: "anthropic" });
  await cronService.executeJob(job, { manual: false });
  for (let i = 0; i < 2; i++) { await startWaitingWork(deps); expect(open()).toEqual([SAID]); }
  cronService.toggle(job.id);
  await startWaitingWork(deps);
  expect(open()).toEqual([]);
});

it.each(["xai", ""])("the notice stays while it is a chat's own model that is not connected (selected: '%s')", async (selected) => {
  setSetting("provider", selected);
  sessionModelPins().set("chat-pinned", { provider: "anthropic", model: "claude-opus-4-8" });
  await runForSession("chat-pinned", () => resolveProviderContext("chat-pinned"));
  await startWaitingWork(deps);
  expect(open()).toEqual([SAID]);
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
