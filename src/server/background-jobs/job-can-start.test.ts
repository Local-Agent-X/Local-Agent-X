// "Can this job start now?" is answered by the resolver its run uses: a key only in the
// environment, whatever was picked since, and an agent's own model all count.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "lax-job-can-start-"));
process.env.LAX_DATA_DIR = dir;

const { AgentTemplateStore } = await import("../../agent-store/index.js");
const { createPersonalAgent } = await import("../../agents/personal.js");
const { sessionModelPins } = await import("../../session/model-pin.js");
const { setSetting } = await import("../../settings.js");
const { jobCanStart } = await import("./job-can-start.js");
type CronJob = Parameters<typeof jobCanStart>[0];

const canStart = (job: Partial<CronJob>) =>
  jobCanStart({ id: "j", name: "News", ...job } as CronJob, { config: { workspace: dir } as never, secretsStore: { get: () => undefined } as never, dataDir: dir });

beforeEach(() => {
  expect(homedir()).toContain(tmpdir()); // never the real sign-ins
  for (const name of ["ANTHROPIC_OAUTH_TOKEN", "XAI_API_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "LAX_ANTHROPIC_CLI_TRANSPORT"]) vi.stubEnv(name, undefined);
  setSetting("provider", "");
});
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

it("a key only in the environment", async () => {
  setSetting("provider", "xai");
  expect(await canStart({})).toBe(false);
  vi.stubEnv("XAI_API_KEY", "made-up");
  expect(await canStart({})).toBe(true);
});

it("whichever provider is connected, when none was ever chosen", async () => {
  expect(await canStart({})).toBe(false);
  vi.stubEnv("ANTHROPIC_OAUTH_TOKEN", "made-up");
  expect(await canStart({})).toBe(true);
});

it("the provider picked in the app, unless the job has its own", async () => {
  vi.stubEnv("GEMINI_API_KEY", "made-up");
  setSetting("provider", "xai");
  expect(await canStart({})).toBe(false);
  setSetting("provider", "gemini");
  expect(await canStart({})).toBe(true);
  expect(await canStart({ provider: "xai" })).toBe(false);
});

it("an agent's job runs on the agent's model, else its chat's", async () => {
  vi.stubEnv("GEMINI_API_KEY", "made-up");
  setSetting("provider", "gemini");
  const agent = createPersonalAgent({ name: "Steve", job: "Manage my email.", chatId: "chat-steve-can-start" });
  const job = { agent: { agentId: agent.id, jobId: agent.jobs[0].id } };
  expect(await canStart(job)).toBe(true);
  sessionModelPins().set("chat-steve-can-start", { provider: "xai", model: "grok-4" });
  expect(await canStart(job)).toBe(false);
  AgentTemplateStore.getInstance().update(agent.id, { defaultModel: { provider: "gemini", model: "gemini-4-carbon" } });
  expect(await canStart(job)).toBe(true);
});
