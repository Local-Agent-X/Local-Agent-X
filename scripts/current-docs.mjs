// The docs that describe the code AS IT IS — what an agent or a reviewer reads
// before acting. Both doc checks run over this one list: check-docs-consistency
// (known-stale claim families) and check-doc-paths (every path named must
// exist). Historical records (docs/history/, docs/adr/, campaign logs, PRDs)
// are not here on purpose: they describe the past.
//
// Add a doc here when it becomes something an agent is pointed at; remove it
// when it moves to docs/history/.
export const currentDocs = [
  // Rules and maps
  "AGENTS.md",
  "src/AGENTS.md",
  "config/AGENTS.md",
  "packages/arikernel/AGENTS.md",
  "ARCHITECTURE.md",
  "README.md",
  "SECURITY.md",
  "THREAT-MODEL.md",
  // What the product agent reads every turn
  "config/agent-rules.md",
  "config/system-prompt.md",
  // Current reference docs
  "docs/CREDITS.md",
  "docs/agent-capabilities.md",
  "docs/app-chat-security.md",
  "docs/clients-and-devices.md",
  "docs/ari-kernel.md",
  "docs/benchmarks/README.md",
  "docs/benchmarks/ari-security.md",
  "docs/hardware-and-no-gpu.md",
  "docs/hosting.md",
  "docs/known-issues.md",
  "docs/learned-protocols.md",
  "docs/linux.md",
  "docs/local-model-with-a-stronger-reviewer.md",
  "docs/mcp-consuming-servers.md",
  "docs/mcp-serving.md",
  "docs/provider-auth.md",
  "docs/release-qualification.md",
  "docs/runbooks/canonical-loop-rollback.md",
  "docs/self-edit-hardening.md",
  "docs/shell-egress-network-layer-design.md",
  // Live plans and proposals (not records: they are still being acted on)
  "docs/PRODUCTION-MASTERPLAN.md",
  "docs/proposals/shell-sandbox-reuse-plan.md",
  "docs/proposals/worker-parity.md",
  "docs/proposals/taint-scoped-to-data-flow.md",
  "docs/proposals/egress-consolidation.md",
  "docs/proposals/security-modes.md",
  "docs/proposals/harness-worker-kinds.md",
  "docs/harness/README.md",
  "docs/harness/LOCAL_MODEL_HARNESS_BRIEF.md",
  "docs/harness/MODEL_AUTO_ADAPT_BRIEF.md",
  // Eval harness guides
  "eval/capability-grounding/README.md",
  "eval/compaction-fidelity/README.md",
  "eval/dedup-live/README.md",
  "eval/grok-coding-parity/README.md",
  "eval/hybrid-build/README.md",
  "eval/instruction-compliance/README.md",
  "eval/op-outcomes/README.md",
  "eval/sweep-completeness/README.md",
  "eval/tau2-bench/README.md",
  "eval/terminal-bench/README.md",
  // Module guides (≤25 lines each; also read by self_edit and background workers)
  "src/canonical-loop/README.md",
  "src/app-scaffold/AGENTS.md",
  "src/ari-kernel/AGENTS.md",
  "src/browser/AGENTS.md",
  "src/context/AGENTS.md",
  "src/desktop-contract/AGENTS.md",
  "src/memory/AGENTS.md",
  "src/ops/AGENTS.md",
  "src/providers/AGENTS.md",
  "src/security/AGENTS.md",
  "src/tool-execution/AGENTS.md",
  "src/tool-policy/AGENTS.md",
  "src/tools/AGENTS.md",
];
