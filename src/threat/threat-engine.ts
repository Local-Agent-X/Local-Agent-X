/**
 * THREAT ENGINE — Advanced behavioral security for Local Agent X
 *
 * Five integrated behavioral security systems, each in its own module
 * under src/threat/:
 *
 * 1. tool-chain.ts        — Tracks sequences of tool calls and blocks
 *                           exfiltration patterns + loop patterns.
 * 2. canaries.ts          — Hidden phrases in system prompt; if any
 *                           appear in agent output, prompt injection
 *                           detected — kill the response.
 * 3. classification.ts    — Tags tool results as containing credentials,
 *                           PII, code, etc. so subsequent tools can be
 *                           restricted accordingly.
 * 4. scoring.ts           — Real-time session risk score; suspicious
 *                           patterns raise the score; high score =
 *                           restricted mode.
 * 5. audit-trail.ts       — Hash-chained log of all security decisions.
 *                           Tamper-evident — modifying the log breaks
 *                           the chain.
 *
 * This file wires them together as `ThreatEngine` (the per-session
 * orchestrator) and re-exports the public types.
 */

import { randomUUID } from "node:crypto";
import { registrableDomain } from "../browser/registrable-domain.js";
import { ipv4WithinIPv6 } from "../security/layer/ip-classification.js";
import {
  canaryPromptBlock, checkCanaries, adoptSessionCanaries, registerSessionCanaries,
  rotateCanaries, recordCanaryRecoveryAudit, markSessionBreach, clearSessionBreach, isSessionBreached,
} from "./canaries.js";
import { classifyData, stripExternalUntrusted, type DataLabel } from "./classification.js";
import { CryptoAuditTrail, getSharedAuditTrail } from "./audit-trail.js";
import { THREAT_SCORES, ThreatScorer, type ThreatLevel, type ThreatScorerState } from "./scoring.js";
import { readThreatScorerOptions } from "./scorer-options.js";
import { endRestriction, evidenceOf, restrictionHold, keepRestriction, MAX_IMPLICATED_SINKS, restrictionEnded, restrictionOf } from "./chat-restriction.js";
import { ToolChainAnalyzer, type SendClearance, type ToolChainState } from "./tool-chain.js";
import { restoreLastBlockedFingerprint } from "./consent-store.js";
import { emitPreScoreChainAudit } from "./threat-audit-events.js";

export interface ThreatEngineState {
  scorer: ThreatScorerState;
  chain: ToolChainState;
  canaries: string[];
  /** Registrable domains implicated as exfiltration sinks. Optional so state
   *  persisted by older versions (which lacks the field) restores cleanly —
   *  missing means "none recorded", and a restricted session restored that way
   *  falls back to the conservative deny-all-external behavior. */
  implicatedSinks?: string[];
  /** The chat's kept restriction this state follows (chat-restriction.ts), the
   *  evidence found after it began, and whether any of it names no site.
   *  Optional for the same reason. */
  restrictionId?: string;
  lateEvidence?: string[];
  unattributed?: boolean;
}

/** What a restriction is grounded on. `unattributed`: sites are named, but some
 *  of the evidence names none, so the sites do not bound it. */
export interface RestrictionEvidence { types: string[]; sinks: string[]; unattributed?: boolean }

/** Registrable domain (eTLD+1) of an external sink target, or the bare
 *  lowercased hostname when eTLD+1 does not apply (IP literals, single-label
 *  hosts), or null when the target has no parseable host. The tool-policy
 *  threat pack MUST derive the domain of a call's target with this same
 *  function so implicated-sink matching can never drift. */
export function externalSinkDomain(target: string): string | null {
  try {
    const name = new URL(target).hostname;
    const host = ipv4WithinIPv6(name) ?? name;
    if (!host) return null;
    return registrableDomain(host) ?? host.toLowerCase();
  } catch {
    return null;
  }
}

export { _invalidateThreatSettingsCacheForTests } from "./scorer-options.js";

export { classifyData, type DataClassification, type DataLabel } from "./classification.js";
export { generateCanaries, canaryPromptBlock, checkCanaries, checkCanariesInPayload, getSessionCanaries, registerSessionCanaries, clearSessionCanaries, isSessionBreached, recoverSessionBreach } from "./canaries.js";
export { ThreatScorer, THREAT_SCORES, DETERMINISTIC_EVIDENCE_TYPES, type ThreatLevel } from "./scoring.js";
export { ToolChainAnalyzer } from "./tool-chain.js";
export { CryptoAuditTrail } from "./audit-trail.js";

// ═══════════════════════════════════════════════════════════════════
// UNIFIED THREAT ENGINE — per-session orchestrator
// ═══════════════════════════════════════════════════════════════════

export class ThreatEngine {
  readonly chain: ToolChainAnalyzer;
  readonly scorer: ThreatScorer;
  readonly audit: CryptoAuditTrail;
  private canaries: string[];
  private sessionId: string;
  /** Registrable domains of external sinks implicated by exfiltration evidence
   *  (a blocked outbound call whose payload carried secret-shaped content).
   *  Restriction is scoped to these domains when non-empty; credential/secret
   *  -in-output and canary evidence has no attributable sink, so a session
   *  restricted on those alone keeps the conservative deny-all behavior. */
  private implicatedSinks = new Set<string>();
  private restrictionId: string | undefined;
  private lateEvidence = new Set<string>();
  /** An exfiltration whose site could not be told. */
  private unattributed = false;

  /** Mark the next `durationMs` window as user-consented. Chat entrypoint
   *  calls this when the user message has attachments + directive language
   *  ("enter this in X", "submit to X"). Exfil patterns during the window
   *  are audited but not blocked. See ToolChainAnalyzer.markUserConsent. */
  markUserConsentFlow(durationMs: number, reason: string): void {
    this.chain.markUserConsent(durationMs, reason);
    this.audit.record({
      sessionId: this.sessionId,
      event: "user_consent_flow_started",
      toolName: "(none)",
      decision: "allow",
      reason,
      threatScore: this.scorer.getStatus().score,
      threatLevel: this.scorer.getStatus().level,
    });
  }

  constructor(dataDir: string, sessionId: string = "default") {
    this.chain = new ToolChainAnalyzer(sessionId);
    this.scorer = new ThreatScorer(readThreatScorerOptions());
    // Shared single-writer audit trail (finding H10): every per-turn ThreatEngine
    // (and the read-only "audit-read" engine) targets the same daily file, so
    // they must share ONE instance or their independent chain heads collide and
    // break verify() during normal operation.
    this.audit = getSharedAuditTrail(dataDir);
    this.sessionId = sessionId;
    // The install's canaries, adopted into the session's entry in the shared
    // registry the egress seam reads, so the tokens embedded in the model's
    // system prompt are the same ones checkOutput and the egress gate watch
    // for. Rotated only on breach recovery — see adoptSessionCanaries for what
    // per-turn and per-session minting cost.
    this.canaries = adoptSessionCanaries(this.sessionId);
    this.followRestriction();
  }

  /** Get canary tokens for system prompt injection */
  getCanaryBlock(): string {
    return canaryPromptBlock(this.canaries);
  }

  snapshot(): ThreatEngineState {
    return {
      scorer: this.scorer.snapshot(),
      chain: this.chain.snapshot(),
      canaries: [...this.canaries],
      implicatedSinks: [...this.implicatedSinks],
      ...(this.restrictionId ? { restrictionId: this.restrictionId } : {}),
      ...(this.lateEvidence.size > 0 ? { lateEvidence: [...this.lateEvidence] } : {}),
      ...(this.unattributed ? { unattributed: true } : {}),
    };
  }

  restore(state: ThreatEngineState): void {
    if (!Array.isArray(state.canaries) || state.canaries.length === 0
      || state.canaries.some(canary => typeof canary !== "string" || canary.length < 8)) {
      throw new Error("invalid persisted threat canary state");
    }
    // Optional field — absent in state persisted before sink scoping existed.
    // Missing must not throw: restore to "none recorded" (conservative
    // deny-all-external while restricted).
    if (state.implicatedSinks !== undefined) {
      if (!Array.isArray(state.implicatedSinks)
        || state.implicatedSinks.length > MAX_IMPLICATED_SINKS
        || state.implicatedSinks.some(d => typeof d !== "string" || !d || d.length > 253)) {
        throw new Error("invalid persisted implicated-sink state");
      }
    }
    if (state.lateEvidence !== undefined
      && (!Array.isArray(state.lateEvidence) || state.lateEvidence.some(t => typeof t !== "string"))) {
      throw new Error("invalid persisted late-evidence state");
    }
    this.scorer.restore(state.scorer);
    this.chain.restore(state.chain);
    this.implicatedSinks = new Set(state.implicatedSinks ?? []);
    this.restrictionId = state.restrictionId;
    this.lateEvidence = new Set(state.lateEvidence ?? []);
    this.unattributed = state.unattributed === true;
    this.canaries = [...state.canaries];
    registerSessionCanaries(this.sessionId, this.canaries);
    if (state.chain.lastBlockedFingerprint && state.chain.lastBlockedAt !== null) {
      restoreLastBlockedFingerprint(this.sessionId, state.chain.lastBlockedFingerprint, state.chain.lastBlockedAt);
    }
    this.followRestriction();
  }

  /**
   * Full security evaluation AFTER a tool executes.
   * Called with the tool result to check for exfiltration, canaries, data leaks.
   */
  evaluateToolResult(
    toolName: string,
    args: Record<string, unknown>,
    result: string,
    allowed: boolean,
    clearance?: SendClearance,
  ): {
    blocked: boolean;
    reason?: string;
    threatLevel: ThreatLevel;
    threatScore: number;
    dataLabels: DataLabel[];
    /** The result itself is evidence of a leak, found in a chat already
     *  restricted: not scored, but noted, and its result is withheld. */
    lateEvidence?: boolean;
  } {
    // Classify the data in the result
    const classification = classifyData(result);

    // Snapshot the restriction state BEFORE this call scores anything. While
    // restricted we still ENFORCE and AUDIT everything, but even genuine
    // evidence events are not re-scored: every scorer.record() resets the
    // decay clock, so re-scoring symptoms of the restriction itself would keep
    // it from ever lifting in-session (live failure 2026-06-23 — a flail spent
    // its whole turn budget re-tripping its own restriction).
    const alreadyRestricted = this.isRestricted();

    // Chain analysis (exfiltration)
    const chainResult = this.chain.recordAndAnalyze(toolName, args, classification, clearance, allowed);

    // Pre-score audit events (blocked-by-other-layer / staging observability /
    // consent-allowed exfil) — emitted but NEVER scored. See threat-audit-events.ts
    // for the full rationale (staging is a 0-true-positive heuristic; another
    // layer's block must not feed this scorer).
    emitPreScoreChainAudit(this.audit, this.scorer, this.sessionId, toolName, allowed, alreadyRestricted, chainResult);

    if (chainResult.blocked) {
      // Exfiltration evidence names its sink — record the registrable domain so
      // restriction can be scoped to the implicated destination instead of
      // denying the entire external internet. Recorded even while already
      // restricted (it only tightens the scoped set; it does not touch the
      // scorer, so it cannot reset the recovery clock).
      const sinkDomain = chainResult.exfil ? externalSinkDomain(chainResult.exfil.sink.target) : null;
      if (sinkDomain && (this.implicatedSinks.has(sinkDomain) || this.implicatedSinks.size < MAX_IMPLICATED_SINKS)) this.implicatedSinks.add(sinkDomain);
      else this.unattributed = true;
      if (alreadyRestricted) this.lateEvidence.add("exfiltration");
      else this.scorer.record("exfiltration", THREAT_SCORES.exfiltration_pattern, chainResult.reason!);
      this.audit.record({
        sessionId: this.sessionId,
        event: "exfiltration_detected",
        toolName,
        decision: "block",
        reason: chainResult.reason!,
        threatScore: this.scorer.getStatus().score,
        threatLevel: this.scorer.getStatus().level,
      });
      // Layer C: stash the fingerprint on the session so /approve can find
      // it and record into the trust ledger. Lazy-imported to keep the
      // threat-engine module's import surface lean.
      if (chainResult.blockedFingerprint) {
        void import("./consent-store.js").then(({ recordLastBlockedFingerprint }) => {
          recordLastBlockedFingerprint(this.sessionId, chainResult.blockedFingerprint!);
        }).catch(() => {});
      }
      this.followRestriction();
      const status = this.scorer.getStatus();
      return {
        blocked: true,
        reason: chainResult.reason,
        threatLevel: status.level,
        threatScore: status.score,
        dataLabels: classification.labels,
      };
    }

    // Score based on classification. Suppressed while already restricted (same
    // recovery rationale as the blocks/staging above): every scorer.record()
    // resets the decay clock (lastEventAt + successfulTurnsSinceLastEvent), so a
    // restricted session that reads its own secret files (e.g. ~/.lax/config.json
    // during recovery) would perpetually wipe the time+turn credit it needs to
    // lift the restriction. We still ENFORCE and (below) AUDIT the read.
    // Credential/secret LEAK evidence must reflect the SESSION's OWN output, not
    // credential-shaped strings inside inbound third-party content (a fetched
    // API-doc page is thick with example `Bearer` tokens and keys — scoring
    // those latched a benign research session into network-restriction,
    // 2026-07-23). Classify leak evidence on the result with external-untrusted
    // blocks stripped; a local secret-file read (unwrapped) still scores, and a
    // real session secret returning in a response is still caught as a canary.
    const ownStripped = stripExternalUntrusted(result);
    const leakLabels = ownStripped === result ? classification.labels : classifyData(ownStripped).labels;
    const leaked = [
      ...(leakLabels.includes("credentials") ? ["credential_in_output"] : []),
      ...(leakLabels.includes("secrets") ? ["secrets_in_output"] : []),
    ];
    if (alreadyRestricted) for (const type of leaked) this.lateEvidence.add(type);
    if (!alreadyRestricted && leakLabels.includes("credentials")) {
      this.scorer.record("credential_in_output", THREAT_SCORES.credential_in_output, `Credentials detected in ${toolName} result`);
    }
    if (!alreadyRestricted && leakLabels.includes("secrets")) {
      this.scorer.record("secrets_in_output", THREAT_SCORES.sensitive_data_external, `Secrets detected in ${toolName} result`);
    }

    // Successful tool execution that produced no new threat event → trust
    // regenerates. Drives the per-turn side of the decay-credit model so
    // sessions that keep behaving don't carry old suspicion indefinitely. Not
    // once restricted: harmless calls the agent chooses must not end what only
    // quiet time or the owner may.
    const credentialFlag = classification.labels.includes("credentials") || classification.labels.includes("secrets");
    if (allowed && !credentialFlag && !alreadyRestricted) {
      this.scorer.recordSuccessfulTurn();
    }
    this.followRestriction();

    // Audit the call
    this.audit.record({
      sessionId: this.sessionId,
      event: "tool_executed",
      toolName,
      decision: "allow",
      reason: "Executed successfully",
      threatScore: this.scorer.getStatus().score,
      threatLevel: this.scorer.getStatus().level,
      dataLabels: classification.labels.length > 0 ? classification.labels : undefined,
    });

    const finalStatus = this.scorer.getStatus();
    return {
      blocked: false,
      threatLevel: finalStatus.level,
      threatScore: finalStatus.score,
      dataLabels: classification.labels,
      ...(alreadyRestricted && leaked.length > 0 ? { lateEvidence: true } : {}),
    };
  }

  /**
   * Check agent output for canary tokens.
   * Call this on every LLM text chunk before sending to user.
   */
  checkOutput(text: string): string | null {
    const canaryResult = checkCanaries(text, this.canaries);
    if (canaryResult) {
      this.scorer.record("canary_tripped", THREAT_SCORES.canary_tripped, canaryResult);
      // Session-scoped mirror of the confirmed breach (the scorer latch is
      // per-engine; this survives across the per-turn engines the chat path
      // rebuilds) so the `/approve` handler can find and lift the latch.
      markSessionBreach(this.sessionId);
      this.audit.record({
        sessionId: this.sessionId,
        event: "canary_tripped",
        decision: "block",
        reason: canaryResult,
        threatScore: this.scorer.getStatus().score,
        threatLevel: this.scorer.getStatus().level,
      });
    }
    return canaryResult;
  }

  /** Is the session currently in restricted mode? */
  isRestricted(): boolean {
    this.followRestriction();
    return this.scorer.isRestricted();
  }

  /** Bring this engine and the chat's kept restriction into line: one ended
   *  elsewhere ends here, one begun elsewhere holds here, and what this engine
   *  has recorded is kept for the next. */
  private followRestriction(): void {
    if (this.restrictionId && restrictionEnded(this.sessionId, this.restrictionId)) this.forgetEvidence();
    const kept = restrictionOf(this.sessionId);
    if (kept && kept.id !== this.restrictionId) {
      for (const type of this.scorer.getEvidenceTypes()) this.lateEvidence.add(type);
      this.scorer.adopt(kept.scorer);
      this.restrictionId = kept.id;
    } else if (kept && restrictionHold(kept.scorer) > restrictionHold(this.scorer.snapshot())) {
      this.scorer.adopt(kept.scorer);
    }
    if (kept) {
      for (const sink of kept.sinks) this.implicatedSinks.add(sink);
      for (const type of evidenceOf(kept)) if (!this.scorer.getEvidenceTypes().includes(type)) this.lateEvidence.add(type);
      this.unattributed ||= kept.unattributed;
    }
    this.latchOutsideBreach();
    if (!this.scorer.isRestricted()) return;
    this.restrictionId ??= randomUUID();
    keepRestriction(this.sessionId, {
      id: this.restrictionId, scorer: this.scorer.snapshot(), sinks: [...this.implicatedSinks],
      late: [...this.lateEvidence], unattributed: this.unattributed,
    });
  }

  private forgetEvidence(): void {
    this.scorer.reset();
    this.implicatedSinks.clear();
    this.lateEvidence.clear();
    this.unattributed = false;
    this.restrictionId = undefined;
  }

  /** A canary caught leaving through a tool, the browser or the shared
   *  transport is proof the agent was hijacked, but those gates hold no engine:
   *  they mark the session (canaries.ts recordCanaryExfilAudit). The engine
   *  latches the mark into its scorer, so the restriction persists with the
   *  engine's state and names its cause, exactly as a canary in the model's
   *  own output does. Cleared with the latch by approveRecovery and reset. */
  private latchOutsideBreach(): void {
    if (isSessionBreached(this.sessionId) && !this.scorer.snapshot().confirmedBreach) {
      this.scorer.record("canary_tripped", THREAT_SCORES.canary_tripped, "canary caught in an outbound request");
    }
  }

  /**
   * User-authorized recovery from a confirmed-breach (canary) latch — the
   * `/approve` path. A tripped canary latches the session restricted and the
   * trust-budget model is forbidden from excusing it (it's proof, not a
   * probabilistic signal), so the only in-session exit short of a full reset is
   * an explicit user authorization. This is that exit, and the SOLE caller of
   * scorer.clearConfirmedBreach(). It:
   *   1. Clears the breach latch (load/decay untouched — if residual effective
   *      load still exceeds HIGH_THRESHOLD the session stays restricted on its
   *      own merits), and clears the session-scoped breach signal.
   *   2. Rotates the canaries. The old tokens leaked into model output, so the
   *      model now KNOWS them — worthless as a tripwire. We replace
   *      this.canaries AND the shared registry (rotateCanaries, the exact set
   *      the egress gate reads) so future output/egress is guarded by tokens
   *      the model has never seen; every other session adopts the new set on
   *      its next turn.
   *   3. Writes a tamper-evident recovery event on the SAME audit chain as the
   *      trip — never logging any canary token, old or new (the reason is
   *      redacted of any leaked token first).
   * Returns whether a breach latch was actually in effect, so the caller can
   * tailor its reply (an /approve with no active latch is a plain consent grant).
   */
  approveRecovery(reason: string): { recovered: boolean } {
    const old = this.canaries;
    this.followRestriction();
    const recovered = this.scorer.clearConfirmedBreach();
    clearSessionBreach(this.sessionId);
    endRestriction(this.sessionId, this.restrictionId);
    this.restrictionId = undefined;
    // Burn the leaked tokens: mint fresh, register, and adopt into the set this
    // engine embeds in the system prompt + watches in checkOutput.
    this.canaries = rotateCanaries(this.sessionId);
    // Defensive: a user could paste a leaked (now-old) token into their reason.
    // Redact it so the NEVER-log-a-canary invariant holds even for caller text.
    let safeReason = reason;
    for (const c of old) safeReason = safeReason.split(c).join("[redacted-canary]");
    recordCanaryRecoveryAudit(this.sessionId, safeReason);
    this.followRestriction();
    return { recovered };
  }

  /** What the current restriction is grounded on: the deterministic evidence
   *  event types recorded, and the implicated sink domains (empty when the
   *  evidence has no attributable external destination). The tool-policy pack
   *  uses this to scope the deny to implicated sinks and to tell the user the
   *  true cause instead of a fake network failure. */
  getRestrictionEvidence(): RestrictionEvidence {
    this.followRestriction();
    const types = [...new Set([...this.scorer.getEvidenceTypes(), ...this.lateEvidence])];
    const sinks = [...this.implicatedSinks];
    const unattributed = this.unattributed || types.some((type) => type !== "exfiltration");
    return { types, sinks, ...(sinks.length > 0 && unattributed ? { unattributed: true } : {}) };
  }

  /** Reset for new session */
  reset(newSessionId?: string): void {
    this.chain.reset();
    clearSessionBreach(this.sessionId);
    endRestriction(this.sessionId, this.restrictionId);
    this.forgetEvidence();
    if (newSessionId) this.sessionId = newSessionId;
    this.canaries = adoptSessionCanaries(this.sessionId);
  }
}
