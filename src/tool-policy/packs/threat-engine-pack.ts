/**
 * Threat-engine pack — pre-tool-call checks only. Extracts the
 * RESTRICTED_EXTERNAL_TOOLS gate that was previously inlined in
 * pre-dispatch.ts. Post-tool-call analysis (recordAndAnalyze + trust-ledger
 * learning) stays in src/threat/tool-chain.ts — that's a separate concern,
 * not a rule.
 *
 * Restriction semantics (2026-07-23 rework):
 *   - Restriction itself is evidence-gated in ThreatScorer.isRestricted().
 *   - When all the evidence names external sinks (exfiltration has a target
 *     URL), only calls that go to those registrable domains, or that can't say
 *     which site they go to, ask the owner — the rest of the internet stays
 *     reachable. Where a call goes is send-destinations' answer, the open
 *     browser page included.
 *   - When any of the evidence has no attributable sink (canary trip,
 *     credentials in output), all external calls ask — we don't know where a
 *     leak would go.
 *   - A call that can only reach the owner does not ask, whatever the evidence:
 *     the gate says so of it (private-content-destinations.ts reachesOnlyOwner)
 *     and still refuses one that carries private text, a secret or a marker.
 *     Not told, the pack asks.
 *   - tool-execution/restricted-call-gate.ts asks this pack, before the card and
 *     again right before the call runs.
 *   - The deny message states the actual evidence and recovery path. It must
 *     NEVER read as a network failure — the old "I can't reach that URL" hint
 *     sent a live session into a connectivity-debugging flail (2026-07-23).
 */
import { externalSinkDomain, type RestrictionEvidence, type ThreatEngine } from "../../threat/threat-engine.js";
import { CAPABILITY_CLASS_MEMBERS, hasCapability } from "../../tool-registry.js";
import { USER_HINTS } from "../../types.js";
import type { PolicyCall, PolicyEvalCtx, PackDecision, RulePack, RulePackRule } from "../evaluator.js";
import { selfPort } from "../../security/layer/loopback-grant.js";
import type { PrivateGateDeps } from "../../tool-execution/private-content-destinations.js";
import type { Destination } from "../../tool-execution/send-destinations.js";

const PACK_ID = "threat-engine";
const PACK_PRIORITY = 30;

// The restriction covers the whole egress capability class — every tool that
// can carry data off the machine (http_request, web_fetch, browser and its
// sub-actions, the messaging senders, image generation, …) — read from the
// registry so a new egress tool is restricted the day it is registered. The
// hand-written {http_request, web_fetch, browser} set this replaces let a
// restricted session keep sending through email_send / telegram_send.
const RULE_REASON =
  "Session security restriction active (deterministic evidence recorded). Calls to implicated sinks, and calls whose destination is unknown, ask the owner; every external call asks when any of the evidence has no attributable sink. A call that can only reach the owner does not ask.";

function isOwnAppBrowserCall(args: Record<string, unknown>): boolean {
  const urlArg = String(args.url || "");
  const appPort = selfPort();
  return new RegExp(`^https?://(127\\.0\\.0\\.1|localhost):${appPort}`, "i").test(urlArg);
}

/** Can a restriction cover this call at all? Every egress-class call, except
 *  the browser opening this app's own pages. The one rule for both the pack
 *  below and the flip-turn post-execution deny (tool-execution/withheld-result.ts). */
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
export function buildDenyReason(evidence: RestrictionEvidence): string {
  const types = evidence.types.length > 0 ? evidence.types.join(", ") : "confirmed breach";
  const sinkPart = evidence.sinks.length > 0
    ? ` implicating external sink(s): ${evidence.sinks.join(", ")};`
    : "";
  return (
    `Security restriction: this session recorded ${types} evidence;${sinkPart} ` +
    `this call had already run when the restriction began, so what it sent may have arrived; only its result is withheld. This is NOT a network failure. ` +
    `Recovery: the user is asked on a card for each outside call the restriction covers.`
  );
}

/** The card's question for one outside call while the session is restricted:
 *  what was recorded, and what approving does. */
export function restrictedCallQuestion(tool: string, evidence: RestrictionEvidence): string {
  const types = evidence.types.length > 0 ? evidence.types.join(", ") : "a confirmed breach";
  const sinks = evidence.sinks.length > 0 ? ` involving ${evidence.sinks.join(", ")}` : "";
  const ending = evidence.types.includes("canary_tripped")
    ? "The restriction stays until you end it with /approve."
    : "The restriction also decays on its own with quiet time, or you can end it with /approve.";
  return `Security restriction: the threat monitor recorded ${types}${sinks} earlier in this chat, so this ${tool} call waits for you. ` +
    `It has not run; this is NOT a network failure. Approve to run this one call and give the agent its result, or deny it. ` +
    `Private text, passwords and leaked markers found in a call are refused even after a yes. ${ending}`;
}

/** The site a call goes to, as the engine records one: null for anything else. */
const siteDomain = (d: Destination): string | null => (d.kind === "site" ? externalSinkDomain(d.url) : null);

export interface RestrictedCallFacts extends PrivateGateDeps {
  /** The call can reach nobody but the owner. Absent: not known, so it asks. */
  onlyToOwner?: boolean;
}

export function makeThreatEnginePack(threatEngine: ThreatEngine | undefined, deps: RestrictedCallFacts = {}): RulePack {
  return {
    id: PACK_ID,
    priority: PACK_PRIORITY,
    rules: describeRules(),
    async evaluate(call: PolicyCall, ctx: PolicyEvalCtx): Promise<PackDecision> {
      if (!threatEngine) return { allowed: true };
      if (!threatEngine.isRestricted()) return { allowed: true };
      if (!restrictedCall(call.name, call.args)) return { allowed: true };
      if (deps.onlyToOwner) return { allowed: true };

      const evidence = threatEngine.getRestrictionEvidence();

      if (evidence.sinks.length > 0 && !evidence.unattributed) {
        // Every place the call goes to, the open browser page included. One that is
        // unknown, or is not a site, counts as implicated.
        const { destinationsOf } = await import("../../tool-execution/private-content-destinations.js");
        const domains = (await destinationsOf({ tc: call, args: call.args, sessionId: ctx.sessionId }, deps)).map(siteDomain);
        if (domains.length > 0 && domains.every((d) => d !== null && !evidence.sinks.includes(d))) {
          return { allowed: true };
        }
      }
      // No site, or some evidence that names none: every external call.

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
