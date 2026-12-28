/** Binds one personal agent's chat and run for a gate test, in a data folder of its own. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolRisk } from "../../autonomy/risk.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource } from "../../session/agent-binding.js";

export const AGENT_CHAT = "chat-steve-unread";
export const AGENT_RUN = "agent-run-steve-unread";

/** `allowed` may be changed between calls: what the user set the agent free for, and whether it is trusted on every site. */
export function bindTestAgent(allowed: { freed: ToolRisk[]; trusted: boolean }): () => void {
  const before = process.env.LAX_DATA_DIR;
  const dir = mkdtempSync(join(tmpdir(), "lax-unread-gate-"));
  process.env.LAX_DATA_DIR = dir;
  const bindings = createAgentBindingStore(join(dir, "bindings.json"));
  bindings.set(AGENT_CHAT, "tpl-steve");
  bindings.setRun(AGENT_RUN, "tpl-steve", "job-0000aaaa");
  _setAgentBindingsForTest(bindings);
  setBoundAgentSource({
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
    freedoms: () => ({ risks: allowed.freed, firstContact: false, privateToPublic: false }), browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => allowed.trusted,
  });
  return () => {
    _setAgentBindingsForTest(null);
    setBoundAgentSource(null);
    if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
    rmSync(dir, { recursive: true, force: true });
  };
}
