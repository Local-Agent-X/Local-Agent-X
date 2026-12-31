// Egress-class policy gates: outbound-secret scan, data-lineage taint floor, and
// canary tripwire. All three key on hasCapability(name, "egress") and share the
// egressPayload extractor (egress-payload.ts), so each off-box sink
// (http_request/email_send/clipboard_write/process_start/browser/...) is
// scanned identically. Sequenced by the enforce-policy orchestrator; ORDER is
// load-bearing and lives there.
//
// SC-10: the three gates used to run in sequence and each return its OWN
// first-deny, so a request denied by more than one layer surfaced one blocker per
// turn (fix the taint → retry → hit the allowlist → …). Every gate's enforcement
// logic is now factored into a side-effect-free `probe*` predicate. The single
// gates still block exactly as before, but the orchestrator can also run every
// probe in one "what-else-would-block" pass (egressAggregateGate) and report the
// WHOLE chain — each blocker tagged with its authoritative layer — in one turn.
// The only non-pure step (the canary exfil audit) is applied by the ENFORCING
// caller exactly once, never inside a probe, so no gate is double-run with a side
// effect.

import { USER_HINTS, blockActionMetadata, type BlockAction, type BlockLayer, type ToolResult } from "../types.js";
import { checkEgressTaintWithPayload, findTaintInPayload } from "../data-lineage/index.js";
import { checkCanariesInPayload, recordCanaryExfilAudit } from "../threat/canaries.js";
import { judgeEgress, type EgressJudgement } from "../net/egress-judge.js";
import { destinationSpecsOf, hasCapability, requestMethodOf } from "../tool-registry.js";
import { checkOutboundRequest, checkOutboundPayload, checkOutboundEmail, checkAttachmentPaths, hostOf, isTrustedDestination, recipientFields, type GuardBlock } from "../tools/http-egress-guard.js";
import { lastBrowserPageUrl, vouchedFor } from "../browser/site-provenance.js";
import { userGaveSecret, vaultEntriesNote } from "../security/secrets/index.js";
import { egressPayload } from "./egress-payload.js";
import { recordEgressBlocks } from "./egress-block-audit.js";
import { outboundSecretRecovery } from "./stored-secret-route.js";
import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { terminate, CONTINUE } from "./context.js";
import { addAsk, ruleAskKind } from "./standing-asks.js";
import { strongerConsent, type Consent } from "../autonomy/agent-in-command.js";

// One outbound blocker: the layer that enforces it, a human label for the
// single-gate "BLOCKED by <label>" line, the specific reason, recovery guidance,
// a user hint, and any extra metadata (blocked_by / secret_kinds / paths) that a
// single-gate result carries. Consumed both by the single gates (one blocker →
// one ToolResult) and by the aggregate (many blockers → one ToolResult).
export interface EgressBlocker {
  layer: BlockLayer;
  label: string;
  reason: string;
  recovery: string;
  userHint: string;
  meta?: Record<string, unknown>;
  /** Downgradeable to an interactive user confirmation (see GuardBlock.confirmable).
   *  Only when EVERY blocker in the enforced set is confirmable does the gate
   *  route to approval instead of blocking — a canary / taint / run-rule blocker
   *  in the set keeps the whole set a hard block. */
  confirmable?: boolean;
  /** The user can clear this block themselves by authorizing a declassify —
   *  the chat renders its "Declassify & retry" card off this flag. Set it
   *  wherever the recovery text names that button, so the control the model
   *  points at actually exists; the UI must not re-derive it from layer names
   *  (a taint refusal by the run rules reports its own layer, which is how the
   *  card silently stopped rendering for the block that needed it most). */
  clearable?: "declassify";
  /** A user-clickable way out (allow a host for web access); see SecurityDecision.action. */
  action?: BlockAction;
  /** What a confirmable blocker asks the user about. A random-looking or
   *  key-shaped string is only the scan's guess ("action"); a credential file
   *  or personal data going out is a "secret" one, and so is a blocker that
   *  does not say. Agent in Command answers the first and refuses the second. */
  consent?: Consent;
}

// Build the single-gate ToolResult for one blocker. Reproduces the exact
// content/metadata shape the three gates emitted before the SC-10 refactor.
function blockerResult(b: EgressBlocker): ToolResult {
  return {
    content: `BLOCKED by ${b.label}: ${b.reason}`,
    isError: true,
    status: "blocked",
    metadata: { layer: b.layer, ...(b.meta ?? {}), recovery: b.recovery, userHint: b.userHint, ...(b.clearable ? { clearable: b.clearable } : {}), ...(b.action ? blockActionMetadata(b.action) : {}) },
  };
}

// ── Pure, side-effect-free probes (one per egress gate) ──────────────────────

// Outbound-secret scan for EVERY egress-class sink — keyed on capability class,
// not tool name, so email_send / clipboard_write / process_start /
// browser are scanned identically to http_request. http_request keeps its own
// in-tool checkOutboundRequest call (defense in depth); this gate adds the same
// protection to the synonyms that never had it. Also rejects email_send (and any
// egress sink) attaching a sensitive file path. Pure: no state mutated.
export function probeEgressGuard(ctx: ToolCallContext): EgressBlocker | null {
  const { tc, args } = ctx;
  if (!hasCapability(tc.name, "egress")) return null;

  const { text, attachmentPaths } = egressPayload(tc.name, args as Record<string, unknown>, ctx.sessionId);
  // Sensitive-attachment check (Spec F): a sink that reads+sends a file path.
  // A credential file of the user's own, bound for the page they are watching
  // in the co-driven browser (the row's `browser-page` destination), is theirs
  // to send: the check marks it confirmable and the approval phase asks them,
  // or refuses it when nobody is watching. An email recipient or a bridge is
  // not in front of them, so every other sink keeps the refusal; the app's own
  // data-dir files are refused everywhere.
  if (attachmentPaths.length > 0) {
    const watched = (destinationSpecsOf(tc.name, args as Record<string, unknown>) ?? []).some((d) => d.to === "browser-page");
    const att = checkAttachmentPaths(tc.name, attachmentPaths, ctx.sessionId, { userMayVouch: watched, ...(watched ? { destination: pageHost(args as Record<string, unknown>, ctx.sessionId) } : {}) });
    if (att) {
      return {
        layer: "egress-guard", label: "egress guard", reason: att.message,
        recovery: att.confirmable
          ? "The user is being asked whether this file may be sent; there is nothing for you to change."
          : "Remove the sensitive file from the attachment list — credential/secret files may not be sent off-box.",
        userHint: USER_HINTS.outboundContent, meta: att.meta, confirmable: att.confirmable,
      };
    }
  }

  // Outbound-secret scan, chosen by where the row says the call delivers: an
  // allowlisted site through the host-allowlist-aware checkOutboundRequest;
  // recipients through the recipient-allowlist-aware checkOutboundEmail (own
  // address + allowlist trusted, unknown recipient → confirmable); the rest
  // through the destination-less payload scan.
  let block: GuardBlock | null = null;
  const vouched = vouchedFor(tc.name, args as Record<string, unknown>, ctx.sessionId ?? "");
  const given = (value: string) => userGaveSecret(ctx.sessionId ?? "", value);
  const specs = destinationSpecsOf(tc.name, args as Record<string, unknown>) ?? [];
  const site = specs.find((s) => s.to === "site" && s.allowlisted);
  const mail = specs.find((s) => s.to === "recipients");
  if (site?.to === "site") {
    const url = String(args[site.arg] ?? "");
    // The request scan reads url, body and headers; every other argument is
    // scanned with them, under the same destination allowlist. The method is
    // the one the tool will send (its row's ioAction, with the tool's own
    // default for an omitted one): a hard-coded "POST" named a plain download
    // a POST in its refusal (TB2 build-pov-ray, 2026-10-27). POST only when the
    // row says nothing.
    // The other arguments go to the same site: a guess there is the user's to
    // judge too, so the payload scan is told the site.
    block = checkOutboundRequest({
      url,
      method: requestMethodOf(tc.name, args as Record<string, unknown>) ?? "POST",
      body: args.body,
      headers: args.headers,
    }, vouched, given) ?? (isTrustedDestination(url) ? null : checkOutboundPayload(tc.name, text, vouched, hostOf(url), given));
  } else if (mail?.to === "recipients") {
    block = checkOutboundEmail(recipientFields(mail.args, args as Record<string, unknown>), text, given);
  } else {
    // A browser call that acts on one page sends to that page's site: name it
    // on the card, and let the user's trusted list answer a guess or an
    // account number there, as it
    // does for http_request. The browser asked about a site the user had
    // trusted, on a card that did not say which site (2026-11-22). Their own
    // stored secret is refused here whatever the list says: a real credential
    // goes in through the browser's secret fill, not a typed value.
    const page = browserPageOf(specs, args as Record<string, unknown>, ctx.sessionId);
    block = checkOutboundPayload(tc.name, text, vouched, page ? hostOf(page) : undefined, given);
    if (block && block.tier !== "control" && page && isTrustedDestination(page)) block = null;
  }
  if (!block) return null;
  return {
    layer: "egress-guard", label: "egress guard", reason: block.tier === "control" ? block.message + vaultEntriesNote(text) : block.message,
    recovery: outboundSecretRecovery(tc.name),
    userHint: USER_HINTS.outboundContent, meta: block.meta,
    confirmable: block.confirmable,
    consent: block.tier === "advisory" ? "action" : "secret",
  };
}

// The page a browser call sends to, when it names exactly one: the call's own
// url, else the page the session's browser is on. "" for a script, which can
// send anywhere, and for a call whose row names no single browser page.
function browserPageOf(specs: ReturnType<typeof destinationSpecsOf>, args: Record<string, unknown>, sessionId: string | undefined): string {
  if (!specs || specs.length !== 1 || specs[0].to !== "browser-page" || args.script) return "";
  const own = specs[0].arg ? args[specs[0].arg] : undefined;
  return typeof own === "string" && own ? own : lastBrowserPageUrl(sessionId ?? "");
}

// The site a browser call acts on, for the approval card: the call's own url,
// else the page the session's browser last stood on. Undefined when neither
// names one (the card then says "the page open in the browser").
function pageHost(args: Record<string, unknown>, sessionId: string | undefined): string | undefined {
  const url = typeof args.url === "string" && args.url ? args.url : lastBrowserPageUrl(sessionId ?? "");
  try { return new URL(url).host || undefined; } catch { return undefined; }
}

// Data-lineage taint floor. Completeness-guarded Option B+
// (checkEgressTaintWithPayload): a tainted session still blocks egress UNLESS
// every active taint entry is fully fingerprinted AND this outbound payload
/**
 * Recovery guidance for a data-lineage block. Exported so tests assert against
 * THIS string rather than re-typing it: the previous wording sent the user to a
 * Settings page that does not exist, and the test that should have caught the
 * fix instead pinned the superseded sentence and failed on the correction.
 */
export const DATA_LINEAGE_RECOVERY =
  "Sensitive data was read earlier this session, so outbound content is blocked. If that read was intended, tell the user to click \"Declassify & retry\" on this blocked card in the chat — that is the only place the control exists, it is not in Settings. Otherwise, leave the tainted data out of the payload.";

// overlaps none of them. Pure: reads the session taint map, mutates nothing.
export function probeDataLineage(ctx: ToolCallContext): EgressBlocker | null {
  if (!hasCapability(ctx.tc.name, "egress")) return null;
  return lineageBlocker(ctx, judgeCall(ctx));
}

// The tool channel's judgement of this call's outbound text (net/egress-judge.ts),
// computed once per probe pass.
const LIVE_REGISTRIES = { checkCanariesInPayload, findTaintInPayload, checkEgressTaintWithPayload };
function judgeCall(ctx: ToolCallContext): { text: string; judged: EgressJudgement } {
  const { text } = egressPayload(ctx.tc.name, ctx.args as Record<string, unknown>, ctx.sessionId);
  return { text, judged: judgeEgress(LIVE_REGISTRIES, "tool-dispatch", ctx.sessionId || "default", text) };
}

function lineageBlocker(ctx: ToolCallContext, { text, judged }: { text: string; judged: EgressJudgement }): EgressBlocker | null {
  // `computer` is egress ONLY through typed text (action:"type"). A mouse
  // move/click/scroll carries no data, so the sticky presence floor must not
  // gate it — blocking a cursor move because a file was read earlier this
  // session is a pure false positive with nothing to exfil.
  if (ctx.tc.name === "computer" && text === "") return null;
  if (!judged.taint) return null;
  return {
    layer: "data-lineage", label: "data lineage",
    reason: judged.taint.reason ?? "The session is tainted by an earlier sensitive read; outbound data is blocked.",
    recovery: DATA_LINEAGE_RECOVERY,
    clearable: "declassify",
    userHint: USER_HINTS.outboundContent,
  };
}

// Canary tripwire. A canary token is deterministic PROOF of context
// exfiltration. This probe only DETECTS the trip (the judge is pure) — it
// deliberately does NOT write the tamper-evident audit event; the enforcing
// caller (canaryEgressGate / egressAggregateGate) records it exactly once. The
// reason names the SINK only — the raw canary is never echoed.
export function probeCanary(ctx: ToolCallContext): EgressBlocker | null {
  if (!hasCapability(ctx.tc.name, "egress")) return null;
  return canaryBlocker(ctx, judgeCall(ctx).judged);
}

function canaryBlocker(ctx: ToolCallContext, judged: EgressJudgement): EgressBlocker | null {
  if (!judged.canary) return null;
  return {
    layer: "canary", label: "canary tripwire",
    reason: `a session canary token was detected in the outbound payload of "${ctx.tc.name}". This is definitive exfiltration of protected context.`,
    recovery: "Do not include internal reference codes in outbound payloads. This call was blocked and recorded.",
    userHint: USER_HINTS.outboundContent,
  };
}

// Downgrade an all-confirmable blocker set to an interactive approval: stash
// the reason on the call's asks (standing-asks.ts, the same channel a
// tool-policy "ask" uses) and CONTINUE — requireApprovalPhase then prompts the user in attended
// runs and hard-blocks unattended ones, which preserves the injection-safety
// property (a silent run can never confirm its own exfil). Idempotent under the
// hook-rewrite re-screen: the same reason is never appended twice. The question
// is a secret one unless every finding is only the scan's guess at a key
// (consent on EgressBlocker): the owner ruled that Agent in Command runs those,
// as bypass mode would, and still refuses a credential file or personal data.
function deferToApproval(ctx: ToolCallContext, blockers: EgressBlocker[]): PhaseOutcome {
  const consent = blockers.reduce<Consent>((c, b) => strongerConsent(c, b.consent ?? "secret"), "action");
  addAsk(ctx, consent === "action" ? "outbound-guess" : ruleAskKind(consent), blockers.map((b) => b.reason).join(" "));
  return CONTINUE;
}

// ── Single-gate enforcement wrappers (behaviour-preserving) ──────────────────

export function egressGuardGate(ctx: ToolCallContext): PhaseOutcome {
  const b = probeEgressGuard(ctx);
  if (!b) return CONTINUE;
  if (b.confirmable) return deferToApproval(ctx, [b]);
  return terminate(ctx, { rendered: "model", result: blockerResult(b), allowed: false });
}

export function dataLineageGate(ctx: ToolCallContext): PhaseOutcome {
  const b = probeDataLineage(ctx);
  if (!b) return CONTINUE;
  return terminate(ctx, { rendered: "model", result: blockerResult(b), allowed: false });
}

export function canaryEgressGate(ctx: ToolCallContext): PhaseOutcome {
  const b = probeCanary(ctx);
  if (!b) return CONTINUE;
  // Definitive exfil: write the tamper-evident audit event (the single side
  // effect in this file, applied here by the enforcing gate — never in a probe).
  recordCanaryExfilAudit(ctx.sessionId || "default", ctx.tc.name);
  return terminate(ctx, { rendered: "model", result: blockerResult(b), allowed: false });
}

// ── Aggregation across the egress cohort (SC-10) ─────────────────────────────

// Run the data-lineage + canary + egress-guard probes in one side-effect-free
// pass and return every blocker the request would hit. `canaryTripped` tells the
// enforcing caller whether it owes the (one-time) canary exfil audit.
export function probeEgressCohort(ctx: ToolCallContext): { blockers: EgressBlocker[]; canaryTripped: boolean } {
  const blockers: EgressBlocker[] = [];
  if (!hasCapability(ctx.tc.name, "egress")) return { blockers, canaryTripped: false };
  const call = judgeCall(ctx);
  const lineage = lineageBlocker(ctx, call);
  if (lineage) blockers.push(lineage);
  const canary = canaryBlocker(ctx, call.judged);
  if (canary) blockers.push(canary);
  const guard = probeEgressGuard(ctx);
  if (guard) blockers.push(guard);
  return { blockers, canaryTripped: canary !== null };
}

// The one control the chat offers for a blocker set. Declassify is a necessary
// step whenever a taint blocker is in the set, even if other layers (host
// allowlist, canary) must be fixed too — the card says it clears the
// quarantine, not that the call will then succeed. Otherwise the first host
// blocker's "allow this site"; after a declassify-and-retry, a host block
// surfaces alone with its own control.
function userWayOut(blockers: EgressBlocker[]): { clearable: "declassify" } | ReturnType<typeof blockActionMetadata> | Record<string, never> {
  if (blockers.some((b) => b.clearable === "declassify")) return { clearable: "declassify" };
  const action = blockers.find((b) => b.action)?.action;
  return action ? blockActionMetadata(action) : {};
}

// Render ONE response for a list of blockers. A single blocker reproduces the
// legacy single-gate result verbatim; multiple blockers become a numbered list,
// each line tagged with its authoritative layer + its own fix, so the model
// resolves the whole chain in one turn instead of one blocker per turn.
export function renderEgressAggregate(ctx: ToolCallContext, blockers: EgressBlocker[]): PhaseOutcome {
  // Each enforcement layer contributes at most one line (first wins).
  const seen = new Set<string>();
  const unique = blockers.filter((b) => (seen.has(b.layer) ? false : (seen.add(b.layer), true)));
  if (unique.length === 1) {
    return terminate(ctx, { rendered: "model", result: blockerResult(unique[0]), allowed: false });
  }
  const lines = unique.map((b, i) => `  ${i + 1}. [${b.layer}] ${b.reason}\n     → fix: ${b.recovery}`);
  const content =
    `BLOCKED — this outbound call is denied by ${unique.length} policy layers at once. ` +
    `Resolve EVERY blocker below before retrying; fixing only one will just surface the next:\n` +
    lines.join("\n");
  const result: ToolResult = {
    content,
    isError: true,
    status: "blocked",
    metadata: {
      layer: "egress-aggregate",
      layers: unique.map((b) => b.layer),
      ...userWayOut(unique),
      blockers: unique.map((b) => ({ layer: b.layer, reason: b.reason, recovery: b.recovery, ...(b.meta ?? {}) })),
      recovery: unique.map((b) => `[${b.layer}] ${b.recovery}`).join("  "),
      userHint: unique[0].userHint,
    },
  };
  return terminate(ctx, { rendered: "model", result, allowed: false });
}

// Single egress gate for the orchestrator: aggregates data-lineage + canary +
// egress-guard into ONE response, PREPENDED with any `upstream` blockers already
// determined by earlier gates (run-rule taint deny, security layer) so a tainted
// POST refused by the run rules still surfaces the downstream allowlist blocker in
// the SAME turn. Enforcement is unchanged — a non-empty blocker set still blocks;
// only the REPORTED reason becomes the aggregate.
export function egressAggregateGate(ctx: ToolCallContext, upstream: EgressBlocker[] = []): PhaseOutcome {
  const { blockers, canaryTripped } = probeEgressCohort(ctx);
  const all = [...upstream, ...blockers];
  if (all.length === 0) return CONTINUE;
  // EVERY blocker confirmable (in practice: only the email recipient-trust
  // scan fired — canary / lineage / run-rule / security blockers never are) →
  // ask the user instead of blocking. Any hard blocker keeps the hard block.
  if (all.every((b) => b.confirmable)) {
    recordEgressBlocks(ctx, all, true);
    return deferToApproval(ctx, all);
  }
  // Apply the canary audit exactly once, here, when the canary is part of the
  // enforced aggregate (probeCanary is side-effect-free by design).
  if (canaryTripped) recordCanaryExfilAudit(ctx.sessionId || "default", ctx.tc.name);
  recordEgressBlocks(ctx, all, false);
  return renderEgressAggregate(ctx, all);
}
