/**
 * canonical-loop public sub-barrel: TEST-ONLY reach-through.
 *
 * A test that lives outside canonical-loop but drives code the loop wraps
 * (server/background-jobs/self-edit-surgeon-runner.test.ts) needs the module's
 * per-test reset helpers and context factory. Those are deliberately off the
 * production surfaces — index.ts and the other public/* barrels — because no
 * shipping code should ever call them.
 *
 * Routing that need through ONE named door keeps the seal enforceable instead
 * of granting tests a blanket exemption from it: the seal has a companion
 * assertion that no NON-test file may import this barrel, so a production
 * caller reaching for a reset helper fails CI the same way a deep import does.
 */
export { _resetOpLedgers } from "../instruction-ledger/ledger.js";
// A replay test drives a tool call through the same dispatch the chat lane uses.
export { dispatchTools } from "../turn-loop/dispatch-tools.js";
export { _resetMiddlewareStates } from "../middlewares/state.js";
export { makeCanonicalLoopContext } from "../middlewares/ctx.test-helper.js";
// The injection-exposure test (tool-execution/injection-exposure.test.ts) runs
// the real repeat-failure middleware over audit-phase output, so a note placed
// ahead of a failure is checked against the signature that middleware takes.
export { repeatFailureMiddleware } from "../middlewares/repeat-failure.js";
// The native Ollama transport's test drives the same history rebuild the chat
// lane uses, so the mapping is checked on what the transport really receives.
export { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
export type { CanonicalMessage } from "../contract-types.js";
// An agent's activity test (agents/activity.test.ts) writes an op's messages
// as a run would have, then reads them back as steps.
export { appendOpMessage } from "../store.js";
// The test of who holds a chat (session/slot-holders.test.ts) has a turn read
// its queue as a running one does.
export { drainInjectsIntoTurn } from "../turn-loop/inject-drain.js";
// The peer who-asked and loop-gate tests (mcp-serve/peer-who-asked.test.ts,
// tool-execution/peer-loop-gate.test.ts) make an agent run's op the way the
// agent runner makes it, to read who started it.
export { agentRunLineage, createAgentOperation } from "../agent-runner/run.js";
// The watch feed's test (mcp-serve/watch-feed.test.ts) hands it one event
// twice, as the relay from a worker process may.
export { recordRunEvent } from "../run-observer.js";
// The cached-tokens test over every provider (providers/provider-cached-usage.test.ts)
// runs a Gemini turn on a canned reply, to read the counts it records.
export { GeminiNativeAdapter } from "../adapters/gemini-native.js";
// The unattended lanes' test (server/unattended-lanes.test.ts) starts a harness
// check and a step of an app build as their own callers do, up to the model.
export { configureWorkerOpRuntime } from "../worker-op-runtime.js";
export { defaultProviderAdapterFactory } from "../adapters/app-build-provider-factory.js";
// A project's instructions (context/project-instructions-section.test.ts) belong in
// the part of a local model's prompt that stays cached.
export { localPromptSplit } from "../chat-runner/local-prompt-split.js";
