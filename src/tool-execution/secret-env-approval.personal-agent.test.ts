// A personal agent's chat hands a command only the secrets of the connectors
// switched on for it. Refused before anyone is asked: no yes to the card stands
// in for the switch. Every other chat is asked as before.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolCallContext } from "./context.js";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-secret-env-agent-"));

const asked: unknown[] = [];
const { CallGrants } = await import("../approval-call-grants.js");
vi.mock("../approval-manager.js", () => ({
  getApprovalManager: () => ({ callGrants: new CallGrants(), requestApprovalDetailed: async (o: unknown) => { asked.push(o); return { approved: true }; } }),
  getRiskDecision: () => "ask",
  decisionDenies: (d: string) => d === "deny",
  decisionRequiresPrompt: (d: string) => d === "ask",
}));
vi.mock("../settings.js", async (orig) => ({ ...(await orig<typeof import("../settings.js")>()), loadSettings: () => ({}) }));

const { secretEnvGate } = await import("./secret-env-approval.js");
const { agentBindings, setBoundAgentSource } = await import("../session/agent-binding.js");

const CHAT = "chat-steve";
const ctx = (sessionId: string, secret: string): ToolCallContext => ({
  tc: { id: "c1", name: "bash", arguments: "{}" },
  args: { command: "gh repo list", secret_env: { GH_TOKEN: secret } },
  callContext: "local",
  sessionId,
  onEvent: () => {},
}) as unknown as ToolCallContext;

beforeEach(() => {
  asked.length = 0;
  agentBindings().set(CHAT, "tpl-steve");
  setBoundAgentSource({
    toolRefusal: () => undefined,
    secretRefusal: (_agentId, name) => (name === "GITHUB_TOKEN" ? undefined : `the stored secret "${name}" belongs to no service switched on for this agent`),
    connectors: () => ["integration:github"],
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false }), label: () => undefined, identity: () => undefined,
  });
});

afterEach(() => {
  agentBindings().clearAgent("tpl-steve");
  setBoundAgentSource(null);
});

describe("secretEnvGate in a personal agent's chat", () => {
  it("refuses a secret none of the agent's connectors use, and asks no one", async () => {
    const gate = await secretEnvGate(ctx(CHAT, "SLACK_BOT_TOKEN"));
    expect(gate.kind).toBe("blocked");
    expect(gate.kind === "blocked" && gate.result.content).toMatch(/SLACK_BOT_TOKEN.*belongs to no service switched on for this agent/);
    expect(asked).toEqual([]);
  });

  it("asks as usual for a secret a switched-on connector uses", async () => {
    expect(await secretEnvGate(ctx(CHAT, "GITHUB_TOKEN"))).toEqual({ kind: "continue" });
    expect(asked).toHaveLength(1);
  });

  it("asks as usual in every other chat, whatever the secret", async () => {
    expect(await secretEnvGate(ctx("chat-an-ordinary-one", "SLACK_BOT_TOKEN"))).toEqual({ kind: "continue" });
    expect(asked).toHaveLength(1);
  });
});
