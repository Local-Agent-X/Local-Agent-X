/**
 * Data Lineage Tracker
 *
 * Tracks the flow of data through tool calls within a session.
 * When data is read from a sensitive source, it gets a taint label.
 * If that tainted data flows into an egress channel (http, browser),
 * the call is blocked — even if the data was transformed (base64, chunked, etc).
 *
 * Unlike regex-based detection, this tracks by CALL SEQUENCE:
 *   read(sensitive_file) → bash(any_transform) → http_request = BLOCKED
 *
 * The key insight: any data that entered the LLM context from a sensitive
 * source is tainted for the rest of the run. The LLM can't "un-see" it.
 *
 * This module is a re-export barrel. The implementation lives in:
 *  - fingerprint.ts    — privacy-preserving content fingerprints
 *  - payload-overlap.ts — the stateless overlap / unknowable / clean verdict
 *  - taint.ts          — the stateful per-session taint registry
 *  - paths.ts          — stateless sensitive-path & secret detection
 *  - secret-values.ts  — mask secret values in output + register them as known secrets
 */

export type { TaintSource } from "./fingerprint.js";

export {
  recordSensitiveRead,
  retractProvisionalTaint,
  checkEgressTaint,
  findTaintInPayload,
  subscribeTaintChanges,
  checkEgressTaintWithPayload,
  setForwardedSessionTaint,
  clearSessionTaint,
  continueTaint,
  oldestArrivingRead,
  recordTextOfRunningRead,
  settleProvisionalTaint,
  getKernelTaintSources,
  propagateTaint,
  getTaintSummary,
} from "./taint.js";

export { findTaintInEntries, adjudicatePayload } from "./payload-overlap.js";
export type { PayloadVerdict, OverlapEvidence } from "./payload-overlap.js";

export {
  _setDeclassifyAuditTrail,
  declassifySession,
  declassifyTaintSource,
} from "./declassify.js";
export type { DeclassifyOptions, DeclassifyResult } from "./declassify.js";

export {
  isSensitivePath,
  isSensitiveAttachmentPath,
  detectSecretsInOutput,
} from "./paths.js";

export { credentialFilesNamed, filesReadByCommand, sensitivePathsReadByCommand, isPlacedPath } from "./command-reads.js";
export type { CommandRead } from "./command-reads.js";
export type { CommandStage } from "./command-pipelines.js";

export {
  isSecretEndpointUrl,
  maskSecretValues,
  maskHeldValues,
  withholdSecretValues,
  secretsMaskedNote,
} from "./secret-values.js";
export type { MaskOptions, MaskedSecrets } from "./secret-values.js";
