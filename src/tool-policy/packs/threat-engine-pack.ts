/**
 * Threat-engine pack — pre-tool-call checks only. Extracts the
 * RESTRICTED_EXTERNAL_TOOLS gate that was previously inlined in
 * pre-dispatch.ts. Post-tool-call analysis (recordAndAnalyze + trust-ledger
 * learning) stays in src/threat/tool-chain.ts — that's a separate concern,
 * not a rule.
 *
 * Restriction semantics (2026-07-23 rework):
 *   - Restriction itself is evidence-gated in ThreatScorer.isRestricted().
 *   - When the evidence names external sinks (exfiltration has a target URL),
 *     only calls targeting those registrable domains are denied — the rest of
 *     the internet stays reachable.
 *   - When the evidence has no attributable sink (canary trip, credentials in
 *     output), all external calls are denied as before — we don't know where
 *     a leak would go.
 *   - The deny message states the actual evidence and recovery path. It must
 *     NEVER read as a network failure — the old "I can't reach that URL" hint
 *     sent a live session into a connectivity-debugging flail (2026-07-23).
 */
import { externalSinkDomain, type ThreatEngine } from "../../threat/threat-engine.js";
import { CAPABILITY_CLASS_MEMBERS, hasCapability } from "../../tool-registry.js";
import { USER_HINTS } from "../../types.js";
import type { PolicyCall, PolicyEvalCtx, PackDecision, RulePack, RulePackRule } from "../evaluator.js";
import { selfPort } from "../../security/layer/loopback-grant.js";

const PACK_ID = "threat-engine";
const PACK_PRIORITY = 30;

// The restriction covers the whole egress capability class — every tool that
// can carry data off the machine (http_request, web_fetch, browser and its
// sub-actions, the messaging senders, image generation, …) — read from the
// registry so a new egress tool is restricted the day it is registered. The
// hand-written {http_request, web_fetch, browser} set this replaces let a
// restricted session keep sending through email_send / telegram_send.
const RULE_REASON =
  "Session security restriction active (deterministic evidence recorded). External calls to implicated sinks denied; all external calls denied when the evidence has no attributable sink.";

function isOwnAppBrowserCall(args: Record<string, unknown>): boolean {
  const urlArg = String(args.url || "");
  const appPort = selfPort();
  return new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${appPort}`, "i").test(urlArg);
}

/** Does a restricted session refuse this call? Every egress-class call, except
 *  the browser opening this app's own pages. The one rule for both the
 *  pre-dispatch pack below and the flip-turn post-execution deny
 *  (tool-execution/audit-tool-call.ts). */
export function restrictedCall(name: string, args: Record<string, unknown>): boolean {
  if (!hasCapability(name, "egress")) return false;
  return !(name === "browser" && isOwnAppBrowserCall(args));
}

function describeRules(): RulePackRule[] {
  return CAPABILITY_CLASS_MEMBERS.egress.map((tool) => ({
    id: `threat.restricted.${tool}`,
    kind: "threat",
    match: { tool, when: "session-restricted" },
    decision: "deny",
    reason: RULE_REASON,
  }));
}

/** The truthful deny reason: names the evidence, denies the network-failure
 *  reading explicitly, and states both recovery paths. This is the ONE source
 *  of truth for the restriction message — both the pre-dispatch pack (below) and
 *  the flip-turn post-execution deny (audit-tool-call.ts) render from here so the
 *  two paths can never drift. */
export function buildDenyReason(evidence: { types: string[]; sinks: string[] }): string {
  const types = evidence.types.length > 0 ? evidence.types.join(", ") : "confirmed breach";
  const sinkPart = evidence.sinks.length > 0
    ? ` implicating external sink(s): ${evidence.sinks.join(", ")};`
    : "";
  return (
    `Security restriction: this session recorded ${types} evidence;${sinkPart} ` +
    `this call had already run when the restriction began, so what it sent may have arrived; only its result is withheld. This is NOT a network failure. ` +
    `Recovery: the user is asked on a card for each outside call, or the restriction decays on its own with quiet turns/time.`
  );
}

/** The card's question for one outside call while the session is restricted:
 *  what was recorded, and what approving does. */
export function restrictedCallQuestion(tool: string, evidence: { types: string[]; sinks: string[] }): string {
  const types = evidence.types.length > 0 ? evidence.types.join(", ") : "a confirmed breach";
  const sinks = evidence.sinks.length > 0 ? ` involving ${evidence.sinks.join(", ")}` : "";
  return `Security restriction: the threat monitor recorded ${types}${sinks} earlier in this chat, so outside calls wait for you. ` +
    `Nothing has been sent; this is NOT a network failure. Approve to let this ${tool} call go out, or deny it; ` +
    `the restriction also decays on its own with quiet turns/time.`;
}

export function makeThreatEnginePack(threatEngine: ThreatEngine | undefined): RulePack {
  return {
    id: PACK_ID,
    priority: PACK_PRIORITY,
    rules: describeRules(),
    evaluate(call: PolicyCall, _ctx: PolicyEvalCtx): PackDecision {
      if (!threatEngine) return { allowed: true };
      if (!threatEngine.isRestricted()) return { allowed: true };
      if (!restrictedCall(call.name, call.args)) return { allowed: true };

      const evidence = threatEngine.getRestrictionEvidence();

      // Sink-scoped restriction: evidence named its destination(s), so only
      // calls targeting an implicated registrable domain are denied.
      if (evidence.sinks.length > 0) {
        const urlArg = call.args.url;
        const hasUrl = typeof urlArg === "string" && urlArg.length > 0;
        if (!hasUrl && call.name === "browser") {
          // Non-navigation browser action (snapshot/click/…) operating on the
          // CURRENT page. This pack cannot see the current page URL — but
          // navigation TO an implicated sink is denied above, so the current
          // page cannot have been reached through this gate. Allow.
          return { allowed: true };
        }
        // Same domain derivation as the engine's sink recording — must not drift.
        const targetDomain = hasUrl ? externalSinkDomain(String(urlArg)) : null;
        if (targetDomain !== null && !evidence.sinks.includes(targetDomain)) {
          return { allowed: true };
        }
        // Implicated domain, or an unresolvable target on a URL-carrying
        // call (http_request/web_fetch always carry one) → deny below.
      }
      // Empty sink set: pure canary/credential evidence with no attributable
      // destination → conservative deny of all external calls.

      // The owner's call, on a card (a button on the desktop and the phone),
      // never a typed command: approving runs this one call. It asks about a
      // secret, so Agent in Command refuses it rather than answering yes.
      return {
        allowed: false,
        disposition: "approval-required",
        ruleId: `threat.restricted.${call.name}`,
        reason: restrictedCallQuestion(call.name, evidence),
        userHint: USER_HINTS.threatRestricted,
        consent: "secret",
      };
    },
  };
}
