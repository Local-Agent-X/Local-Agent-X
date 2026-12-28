/**
 * The ways a save to memory may go on without a card, each with the stamp that
 * records why: what the owner typed this turn, the model's own reasoning on a
 * clean session, a personal agent that read only sites its user trusts it to
 * learn from, its own notes, or a fact saved as untrusted. This module only
 * says which way fits; the approval phase stamps the save once that shortcut
 * settles every reason standing on it (standing-asks.ts `clears`).
 */
import {
  cleanTurnForModelSelfSave,
  isFactDbPromotion,
  stampApprovedMemoryPromotion,
  stampCleanModelPromotion,
  stampTaintedModelPromotion,
  stampTrustedSitePromotion,
  stampAgentOwnNotesPromotion,
  stampTrustedUserPromotion,
  trustedCurrentUserEvidence,
  type MemoryPromotionRequest,
} from "../memory/promotion-gate.js";
import { externalSourcesOf, hasExternalIngestion } from "../data-lineage/external.js";
import { boundAgentNotesFree, boundAgentOf, boundAgentReadOnlyTrusted } from "../session/agent-binding.js";
import { agentNotesChatGrant } from "../memory/agent-note-chat-grant.js";
import { AGENT_NOTES_TARGET } from "../memory/agent-notes.js";
import { sessionExposed } from "./injection-exposure.js";
import { ownerTyped } from "./unnamed-delete-gate.js";
import type { ToolCallContext } from "./context.js";
import type { ShortcutName } from "./standing-asks.js";

export interface SaveShortcut {
  name: ShortcutName;
  stamp: () => void;
}

/** The way this save may go on without a card, or null when it asks. */
export function memorySaveShortcut(ctx: ToolCallContext, promotion: MemoryPromotionRequest): SaveShortcut | null {
  const prior = ctx.priorMessages as unknown[] | undefined;
  const session = ctx.sessionId || "default";
  const sessionClean = !hasExternalIngestion(session);
  // Session-level external-ingestion taint (data-lineage/external.ts)
  // downgrades "trusted current-user evidence" to risky: once this session
  // has seen off-box content (web/browser/MCP/email), a user-looking span may
  // itself be laundered injection, so this silent path is off — the promotion
  // falls through to interactive approval (and therefore hard-blocks in
  // unattended runs, same as any risky promotion).
  const trustedEvidence = sessionClean ? trustedCurrentUserEvidence(promotion, ownerTyped(ctx, "turn")) : null;
  if (trustedEvidence) return { name: "owner-typed-save", stamp: () => stampTrustedUserPromotion(ctx.args, promotion, trustedEvidence) };
  // Clean-session model self-save: on a session that never ingested external
  // (untrusted off-box) content — and whose current turn carries no
  // external-untrusted marker anywhere, tool results included — the model may
  // promote its own reasoning without a human click, there being nothing
  // laundered to guard against. Memory prompts therefore only appear once a
  // session has touched off-box content (web/browser/MCP/email); that
  // session-level taint OR a turn-level untrusted marker falls the promotion
  // through to interactive approval, same as any risky one.
  if (sessionClean && cleanTurnForModelSelfSave(prior)) {
    return { name: "clean-session-save", stamp: () => stampCleanModelPromotion(ctx.args, promotion) };
  }
  // A personal agent whose session read only sites its user trusts it to learn
  // from (agents/personal-trusted-sites.ts) saves without a card. Any other
  // outside read in the session, or none named, falls through to the rules after.
  if (!sessionClean && boundAgentReadOnlyTrusted(ctx.sessionId, externalSourcesOf(session))) {
    return { name: "trusted-site-save", stamp: () => stampTrustedSitePromotion(ctx.args, promotion) };
  }
  // A personal agent keeps its own notes without asking, in its chat and in
  // its scheduled runs, unless the user turned that off for it
  // (agents/types.ts notesAskFirst). Only its own notes, and never after its
  // session read a planted-looking instruction: that save asks.
  if (promotion.target === AGENT_NOTES_TARGET && boundAgentNotesFree(ctx.sessionId) && !sessionExposed(session)) {
    return { name: "own-notes-save", stamp: () => stampAgentOwnNotesPromotion(ctx.args, promotion) };
  }
  // A personal agent's notes ask once per chat (memory/agent-note-chat-grant.ts):
  // the user's yes to one covers the agent's later notes in this chat.
  const chatGrant = ctx.sessionId ? agentNotesChatGrant(ctx.sessionId, promotion.target) : undefined;
  if (chatGrant && boundAgentOf(ctx.sessionId)) {
    return { name: "chat-notes-yes", stamp: () => stampApprovedMemoryPromotion(ctx.args, promotion, chatGrant) };
  }
  // Tainted (or taint-marked-turn) FACT-DB promotion: proceeds without a
  // human click — in chat and unattended runs alike — stamped with the
  // `:tainted-external` provenance the sink persists and recall renders as
  // untrusted (fact-provenance-label.ts). No approval is needed because no
  // trust is being promoted: the saved fact stays exactly as untrusted as
  // the external content it may paraphrase. Non-fact targets (profile files,
  // project briefs, daily log) cannot carry per-item provenance, so they
  // fall through to interactive approval as before.
  if (isFactDbPromotion(promotion)) return { name: "tainted-fact-save", stamp: () => stampTaintedModelPromotion(ctx.args, promotion) };
  return null;
}
