// Barrel for the SecurityLayer decision core (policy evaluation: file access,
// shell, network, config, audit). Exports only what external callers actually
// import — surveyed 2026-07-11. Files inside src/security/ may deep-import.
export type { CallContext, FileAccessMode, InlineEvalPolicy } from "./types.js";
export { CONTEXT_RESTRICTED_TOOLS, WORKER_CONTEXTS, WORKTREE_REQUIRED_TOOLS } from "./types.js";
export { SecurityLayer } from "./layer-core.js";
export {
	evaluateFileAccess,
	confineToDir,
	matchesSensitivePath,
	realpathDeep,
	isSanctionedWorkRootEnvFile,
} from "./file-access.js";
export { readValidatedFile, writeValidatedFile, openValidatedRead, FileAccessDeniedError } from "./validated-io.js";
export {
	evaluateEgressForUrl,
	strictWebAccessRefusedHost,
	currentEgressAllowlist,
	resolveAndPinHost,
	matchEgressList,
	evaluateWebFetch,
	pageEgressPolicyUrl,
} from "./network-policy.js";
export {
	loadFileAccessMode,
	loadFileAccessModeAtLeast,
	ollamaPortFromUrl,
} from "./security-config.js";
export { dataEgressGuardStatus, loadDataEgressGuard, setDataEgressGuard } from "./data-egress-guard.js";
export { allowLocalServicePort } from "./loopback-grant.js";
export { evaluateShellCommand, detectObfuscation } from "./shell-policy.js";
export { commandedShellFor } from "./commanded-shell-turn.js";
export type { CommandedShell } from "./commanded-shell.js";
export { evaluateShellCommandAndPaths } from "./shell-path-guard.js";
export { isLocalPath } from "./local-path.js";
export { isAppAtRestSecretUnderLax, isAppPrivateData, isInLaxDataDir } from "./lax-control-files.js";
export { registerTrackedShellSessions } from "./kernel-class-policy.js";
export { shellCommandWritesFiles } from "./shell-write-detector.js";
export { classifySensitivePath } from "./sensitive-paths.js";
export { runSecurityAudit, printAuditReport } from "./security-audit.js";
