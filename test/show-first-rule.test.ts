// "Let me see it before you post", "read me the draft before you send": the
// owner's condition for presses in their own chats needing no added yes
// (2026-12-28). Nothing enforces it but the prompts, so every prompt a model
// can send from has to carry it, and none may talk the model past it. This
// lists them all: a new provider, channel or kind of run without it fails here.
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-show-first-"));

import { buildSystemPromptWithTelemetry, type BuildSystemPromptInput } from "../src/agent-request/prepare-request/build-system-prompt.js";
import { providerRiderFor } from "../src/agent-request/prepare-request/provider-riders.js";
import { buildCliPrompt } from "../src/anthropic-client/stream-cli/prompt-builder.js";
import { buildAutopilotNudge } from "../src/autopilot/nudge.js";
import { allChannels } from "../src/channel-context.js";
import { applyCapabilityAwarePromptDegradation } from "../src/context/prompt-degradation.js";
import { promptPartForAgent } from "../src/context/prompt-mode.js";
import { COMPACTION_SYSTEM_PROMPT } from "../src/context-manager/index.js";
import { communicationProtocols } from "../src/protocols/packs/communication.js";
import { instagramPost } from "../src/protocols/packs/instagram.js";
import { SHOW_FIRST } from "../src/protocols/packs/show-first.js";
import { socialProtocols } from "../src/protocols/packs/social.js";
import { PROVIDER_IDS } from "../src/providers/provider-ids.js";
import { CRON_SYSTEM_PROMPT, SHOW_FIRST_IN_A_RUN, WORKER_SYSTEM_PROMPT_TEMPLATE, delegatedWorkerPrompt } from "../src/server/background-jobs/prompts.js";
import { buildExecutionRules } from "../src/server/handler-events.js";
import { buildVoiceTail } from "../src/server/voice-prompt.js";
import { emailDraft } from "../src/tools/email-compose-tools.js";
import { emailSend } from "../src/tools/email-send-tool.js";

const RULE = "**Asked to see or hear it first, show it and stop.**";

const input = (rest: Partial<BuildSystemPromptInput>): BuildSystemPromptInput => ({
  message: "hi there", channel: "web", sessionId: `show-first-${Math.random().toString(36).slice(2)}`,
  config: { systemPrompt: "" } as BuildSystemPromptInput["config"],
  memoryIndex: {} as BuildSystemPromptInput["memoryIndex"],
  integrations: { getAgentContext: () => "" } as BuildSystemPromptInput["integrations"],
  allAgentTools: [], resolvedProvider: "anthropic", resolvedModel: "a-model",
  contextBlock: "", relevantMemories: "", smartContext: "", memoryContext: "", memoryNotifications: [], memoryCurateBlock: "",
  ...rest,
});
const promptOf = async (rest: Partial<BuildSystemPromptInput>): Promise<string> => (await buildSystemPromptWithTelemetry(input(rest))).prompt;

describe("every chat carries the rule", () => {
  it.each([...PROVIDER_IDS])("on %s, in a chat and in a code session", async (resolvedProvider) => {
    for (const mode of ["chat", "code"] as const) expect(await promptOf({ resolvedProvider, mode })).toContain(RULE);
  });

  it.each([...allChannels()])("over %s", async (channel) => {
    expect(await promptOf({ channel })).toContain(RULE);
  });

  it("on the smallest local window, and in a personal agent's chat whatever it holds", async () => {
    const { renderedSections } = await buildSystemPromptWithTelemetry(input({ resolvedProvider: "local" }));
    const { prompt } = applyCapabilityAwarePromptDegradation(renderedSections, {
      runtimeId: "ollama", baseURL: "http://127.0.0.1:11434/v1", model: "small:4b", tier: "weak", maxTools: 8, contextWindow: 8_192,
      tools: { advertised: true, verified: true, rejectsTools: false },
    });
    expect(prompt).toContain(RULE);
    expect(promptPartForAgent("workspace-security", () => false)).toBe(true);
  });

  it("says all of it: what to show, what a yes covers, what is no draft, and whom to tell", async () => {
    const rule = (await promptOf({})).split("\n").find((line) => line.startsWith(RULE)) ?? "";
    for (const part of [
      "read me the draft before you send", "or the whole chat", "full text, recipient or place, attachments", "end the turn, wait for their yes",
      "a changed text, recipient or place is shown again, and so is the next item", "set to send itself is not",
      "tell the worker, scheduled job or build to stop before the send", "Not asked, add no confirmation of your own",
    ]) expect(rule).toContain(part);
  });
});

describe("nothing said beside it talks a model past it", () => {
  it.each(PROVIDER_IDS.filter((p) => providerRiderFor(p) !== ""))("%s: finishing the work stops at what the user asked to see", (provider) => {
    expect(providerRiderFor(provider)).toContain("except a step the user asked to see or hear first: show it");
  });

  it.each(["mcp", "prompt-inject"] as const)("the Claude command line (%s): tools need no asking, this does", (mode) => {
    expect(buildCliPrompt({ systemPrompt: "", messages: [{ role: "user", content: "hi" }], mode, tools: [] }))
      .toContain("The one exception: what the user asked to see or hear before it goes out is shown to them in full");
  });

  it.each([[false, false], [true, true]])("a spoken turn reads the whole draft aloud and waits (visuals %s, talker %s)", (visuals, talker) => {
    const tail = buildVoiceTail(visuals, talker);
    expect(tail).toContain("read the whole draft aloud, word for word, never a summary: who it goes to, the subject, all of the text, each attachment by name. Then stop and wait for their yes.");
    expect(tail).toContain("A web address in it is the one thing you don't read out: say the site's name and that a link is there.");
    expect(tail).toContain("offer all of it. Read a change back before you send it.");
    expect(tail).toContain("so don't ask first, unless they asked to hear it first");
  });
});

/** Every place that starts a run on a prompt of its own: what names the prompt
 *  there and its text, or why it needs none. */
const RUNS: Record<string, { says: string; text: string[] } | { needsNone: string }> = {
  "src/server/handler-events.ts": { says: "buildExecutionRules(", text: [true, false].map((own) => buildExecutionRules("Linux/macOS.", own, new Set(["browser"]))) },
  "src/server/background-jobs/cron-runner.ts": { says: "CRON_SYSTEM_PROMPT", text: [CRON_SYSTEM_PROMPT] },
  "src/server/background-jobs/worker-runner.ts": { says: "WORKER_SYSTEM_PROMPT_TEMPLATE(", text: [WORKER_SYSTEM_PROMPT_TEMPLATE("/app")] },
  "src/ops/tools/shared.ts": { says: "delegatedWorkerPrompt(", text: [delegatedWorkerPrompt(undefined), delegatedWorkerPrompt("/work")] },
  "src/canonical-loop/verification-correct.ts": { says: "delegatedWorkerPrompt(", text: [delegatedWorkerPrompt("/work")] },
  "src/canonical-loop/verification-submit.ts": { says: "DELEGATED_WORKER_PROMPT", text: [delegatedWorkerPrompt(undefined)] },
  "src/autopilot/round-agent.ts": {
    says: "buildAutopilotNudge(",
    text: [buildAutopilotNudge({
      config: { topic: "t", scope: [], maxRounds: 1, maxSelfEditCalls: 1, fileSizeLimit: 350, withTests: false } as unknown as Parameters<typeof buildAutopilotNudge>[0]["config"],
      round: 1, timeRemainingMs: 1, roundsCompleted: 0, selfEditUsed: 0,
    })],
  },
  "src/server/voice-ws.ts": { says: "buildVoiceTail(", text: [] },
  "src/routes/chat/delegation-handoff.ts": { needsNone: "the chat's own prompt, and no tools: it says the work was handed on" },
  "src/server/background-jobs/dream-check.ts": { needsNone: "tidies memory, with the memory tools only" },
  "src/server/background-jobs/review-fork.ts": { needsNone: "LAX's own reviews of skills, failures, mail and trips: no tool that sends" },
  "src/server/background-jobs/self-edit-surgeon-runner.ts": { needsNone: "changes LAX's source in a copy the harness merges" },
  "src/canonical-loop/agent-runner/register-adapter.ts": { needsNone: "seals the run another entry here started, with the prompt it was given" },
  "src/canonical-loop/agent-runner/runtime-surface.ts": { needsNone: "the same, for a run taken up again" },
  "src/canonical-loop/runtime-failover-candidates.ts": { needsNone: "the same, for its other models" },
  "src/canonical-loop/publish-review-submit.ts": { needsNone: "holds read, grep and glob" },
};

describe("every run nobody is watching carries it", () => {
  const STARTS = /\b(?:runAgentViaCanonical|sealDelegatedRuntime|configureWorkerOpRuntime)\(/;
  const DECLARES = /function (?:runAgentViaCanonical|sealDelegatedRuntime|configureWorkerOpRuntime)\(/;
  const sources = readdirSync("src", { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.includes(".test"))
    .map((e) => relative(".", join(e.parentPath, e.name)).replace(/\\/g, "/"));

  it("each place that starts one is on the list", () => {
    const starts = sources.filter((file) => {
      const code = readFileSync(file, "utf-8").replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, "");
      return STARTS.test(code) && !DECLARES.test(code);
    });
    expect(starts.sort()).toEqual(Object.keys(RUNS).sort());
  });

  it.each(Object.entries(RUNS))("%s", (file, run) => {
    if ("needsNone" in run) return;
    expect(readFileSync(file, "utf-8")).toContain(run.says);
    for (const text of run.text) expect(text).toContain(SHOW_FIRST_IN_A_RUN);
  });

  it("tells it to stop before the send and hand the whole draft back", () => {
    for (const part of ["stop before that step", "never set to send itself later", "the full text, the recipient or place, the attachments", "Nobody can say yes during this run"]) {
      expect(SHOW_FIRST_IN_A_RUN).toContain(part);
    }
  });
});

describe("a long chat keeps the wish", () => {
  it("the summary holds it for everything that follows, and an unanswered draft as not sent", () => {
    const line = (section: string) => COMPACTION_SYSTEM_PROMPT.split("\n").find((l) => l.startsWith(section)) ?? "";
    expect(line("CONSTRAINTS:")).toContain('A standing wish about how you act counts ("show me before you post", "read me drafts before you send")');
    expect(line("CONSTRAINTS:")).toContain("it still holds, for everything that follows, whatever single item the user has since said yes to");
    expect(line("OUTSTANDING_ASKS:")).toContain("still waiting for their yes belongs here: what it is, who or where it goes to, that it is not sent");
  });
});

describe("the mail tools and the packs that send or post agree with it", () => {
  it("the mail tools", () => {
    expect(emailSend.description).toContain("when the user asked to see or hear it first, give them the whole draft (to, cc, bcc, subject, text, attachments) and wait for their yes");
    expect(emailDraft.description).toContain("Only you see the result: for the user to review it, put the whole draft in your reply");
  });

  it.each(communicationProtocols.map((p) => [p.name, p] as const))("%s checks all of it, and shows it when asked to, before the step that sends", (_name, pack) => {
    const at = (id: string) => pack.steps.findIndex((s) => s.id === id);
    expect(at("review")).toBeGreaterThan(-1);
    expect(at("review")).toBeLessThan(at("send"));
    expect(pack.steps[at("review")].instruction).toMatch(/whole (?:body|message).*attachment/);
    expect(pack.steps[at("review")].instruction).toContain(SHOW_FIRST);
  });

  it.each(socialProtocols.map((p) => [p.name, p] as const))("%s posts what the user asked to see only after their yes", (_name, pack) => {
    expect(pack.rules).toContain(SHOW_FIRST);
  });

  // "The owner's decision is that nothing is added unless asked", said of posts
  // and emails alike (2026-12-28): the packs used to stop for a yes every time.
  it("nobody asked, so no pack and no rider adds a confirmation of its own", () => {
    expect(SHOW_FIRST).toMatch(/^If the user asked to see or hear it first: show the whole text.*end the turn, and send or publish only after their yes\. If they did not ask, add no confirmation of your own\.$/);
    for (const pack of [...communicationProtocols, ...socialProtocols, instagramPost]) {
      for (const text of [...(pack.rules ?? []), ...pack.steps.map((s) => s.instruction)]) {
        const own = text.replace(SHOW_FIRST, "");
        expect(own, pack.name).not.toMatch(/approv|user confirmation|go ahead|wait for their|end the turn/i);
      }
      const last = pack.steps.filter((s) => ["review", "pre_publish_check", "send", "publish"].includes(s.id));
      expect(last.filter((s) => s.requiresUserAction), pack.name).toEqual([]);
    }
    for (const provider of PROVIDER_IDS) expect(providerRiderFor(provider)).not.toMatch(/confirm\?/);
    expect(providerRiderFor("codex")).toContain('follow "Asked to see or hear it first": asked, show it and end the turn; not asked, add no confirmation of your own');
  });

  it("an Instagram post is shown whole before it is published", () => {
    const steps = instagramPost.steps.map((s) => s.id);
    expect(steps.indexOf("pre_publish_check")).toBeLessThan(steps.indexOf("publish"));
    expect(instagramPost.steps.find((s) => s.id === "pre_publish_check")?.instruction).toContain(SHOW_FIRST);
    expect(instagramPost.rules).toContain(SHOW_FIRST);
  });
});
