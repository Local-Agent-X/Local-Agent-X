/**
 * Old screenshots of a screen leave the model's view once a newer one exists.
 *
 * A screenshot is the screen as it was when it was taken: once a newer one of
 * the same screen exists, the older one shows a state that is gone, and it is
 * still read on every step. When it goes depends on what changing an earlier
 * row costs on the model's provider:
 *
 *  - "at-once": a local runtime, Ollama's cloud, a custom endpoint. Re-reading
 *    costs only time, and pictures are the slowest thing a local model reads
 *    (~20 s a step on ones it no longer needed, 2026-12-17). The row that
 *    changes is always the previous screenshot, so the runtime's own cache
 *    holds up to there and only the last step is read again.
 *  - "batched": a provider that charges for what changed (registry.ts
 *    chargesForRereads). Dropping one every step pays full price or 1.25x for
 *    everything after it to save a tenth of ~1,500 tokens. They wait, and go
 *    together when they are at least half of what must then be read again
 *    (pruneBatchPays, the tool-output prune's own rule): from about eleven.
 *  - "with-rewrites": a Claude model that reads its earlier thinking only
 *    behind the exact rows it was written after. Even a paying batch would
 *    cost it everything it worked out so far, so old pictures go only when the
 *    history is rewritten for another reason: a prune batch, a new summary, a
 *    view cut to fit. Keeping them costs about what batches would: these
 *    models read what is cached at 0.025x to 0.1x.
 *
 * Both waiting kinds also go when they reach half of what the provider takes
 * in one request (image-repair/limits.ts): past the whole, it refuses the
 * request, and repairing that would change an early row on every step.
 *
 * One replaced within the step that took it was never sent, and never is.
 *
 * When they go is worked out from the rows alone, so a step's request repeats
 * the last one between batches, and a restart sends the same bytes. Only the
 * drops that ride a rewrite are remembered, per op and in memory, like the
 * rewrites themselves (prune-tool-rounds.ts, compact-summary-cache.ts).
 *
 * "Same screen" is the kind the policy row's `screenshot` fact names, and the
 * one the tool says it showed (ToolResult._image.screen): two monitors or two
 * phones never replace each other, and a part of a screen seen up close never
 * replaces the whole of it.
 *
 * The row keeps its text and gets a line saying its picture was replaced, so
 * the model knows a screenshot was there. Per-turn view only; op_messages
 * keep every image.
 */
import type { Op } from "../../ops/types.js";
import type { CanonicalMessage } from "../contract-types.js";
import { anthropicBindsThinkingToHistory } from "../../anthropic-models.js";
import { pruneBatchPays } from "../../context-manager/compaction-policy.js";
import { PROVIDERS } from "../../providers/registry.js";
import { screenshotOf } from "../../tool-registry.js";
import { IMAGE_LIMITS, imageWireForBaseURL, type WireImageLimits } from "../adapters/image-repair/limits.js";
import { extractToolResultText, toolResultImages } from "./content-extract.js";
import { rowsTokens } from "./prune-tool-rounds.js";
import { TOKENS_PER_PICTURE } from "./row-pictures.js";
import { providerRunning } from "./unreachable-provider.js";

export const SUPERSEDED_SCREENSHOT_NOTE = "[Screenshot left out: a newer one of this screen comes later.]";

export interface ScreenshotDropRule {
  when: "at-once" | "batched" | "with-rewrites";
  /** Old pictures waiting to go never pass these. */
  most: { pictures: number; bytes: number };
}

/** When this op's old screenshots leave the view. An op that names no provider
 *  is taken to be on one that charges: its pictures only stay longer. */
export function screenshotDropRule(op: Op, model: string | undefined): ScreenshotDropRule {
  const provider = providerRunning(op);
  const meta = provider ? PROVIDERS[provider] : null;
  const wire = meta?.transport === "anthropic" ? "anthropic"
    : imageWireForBaseURL(typeof meta?.baseURL === "string" ? meta.baseURL : undefined);
  const limits: WireImageLimits = IMAGE_LIMITS[wire];
  const most = { pictures: (limits.maxCount ?? Infinity) / 2, bytes: (limits.maxTotalBytes ?? Infinity) / 2 };
  if (meta && !meta.capabilities.chargesForRereads) return { when: "at-once", most };
  const bound = meta?.transport === "anthropic" && model !== undefined && anthropicBindsThinkingToHistory(model);
  return { when: bound ? "with-rewrites" : "batched", most };
}

export interface ScreenshotsLeftOut {
  /** Rows whose picture is not sent. */
  leftOut: ReadonlySet<string>;
  /** Rows whose picture is old and still sent. */
  waiting: ReadonlySet<string>;
}

type ToolCallRef = { id?: unknown; name?: unknown };

function callNames(messages: CanonicalMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant" || !m.content || typeof m.content !== "object") continue;
    const calls = (m.content as { toolCalls?: unknown }).toolCalls;
    if (!Array.isArray(calls)) continue;
    for (const c of calls as ToolCallRef[]) if (typeof c.id === "string" && typeof c.name === "string") names.set(c.id, c.name);
  }
  return names;
}

interface OldScreenshot {
  at: number;
  id: string;
  /** The assistant row whose call took it. */
  step: number;
  /** The row of the newer one. */
  replacedAt: number;
  /** Replaced within the step that took it, so no request ever carried it. */
  neverSent: boolean;
  pictures: number;
  bytes: number;
}

/** Every screenshot a later one of the same screen replaced, oldest first. */
function replacedScreenshots(messages: CanonicalMessage[]): OldScreenshot[] {
  const names = callNames(messages);
  const old: OldScreenshot[] = [];
  /** Per screen, those no newer one replaced yet. */
  const current = new Map<string, OldScreenshot[]>();
  let step = -1;
  messages.forEach((m, at) => {
    if (m.role === "assistant") step = at;
    const pictures = m.role === "tool_result" ? toolResultImages(m.content) : [];
    if (pictures.length === 0) return;
    const { toolCallId, metadata } = m.content as { toolCallId?: unknown; metadata?: { screen?: { id?: unknown; part?: unknown } } };
    const kind = screenshotOf(names.get(String(toolCallId ?? "")) ?? "");
    if (!kind) return;
    const screen = `${kind}|${String(metadata?.screen?.id ?? "")}`;
    const held = current.get(screen) ?? [];
    const shot = { at, id: m.messageId, step, replacedAt: Infinity, neverSent: false, pictures: pictures.length, bytes: pictures.reduce((n, p) => n + p.b64.length, 0) };
    if (metadata?.screen?.part === true) {
      current.set(screen, [...held, shot]);
      return;
    }
    for (const s of held) old.push({ ...s, replacedAt: at, neverSent: s.step === step });
    current.set(screen, [shot]);
  });
  return old.sort((a, b) => a.at - b.at);
}

const MAX_TRACKED_OPS = 500;
/** opId → the last row there was when the op's history was last rewritten. */
const rewrittenThrough = new Map<string, string>();

/** The op's view was rewritten this step (a prune batch, a new summary, a cut):
 *  every screenshot that is old by now goes with it, for good. */
export function dropWithRewrite(opId: string, messages: CanonicalMessage[]): void {
  const last = messages.at(-1);
  if (!last) return;
  rewrittenThrough.delete(opId);
  rewrittenThrough.set(opId, last.messageId);
  if (rewrittenThrough.size > MAX_TRACKED_OPS) rewrittenThrough.delete(rewrittenThrough.keys().next().value as string);
}

/** Whether the old screenshots `waiting` go now, in the request made of the rows before `end`. */
function due(rule: ScreenshotDropRule, messages: CanonicalMessage[], waiting: OldScreenshot[], leftOut: ReadonlySet<string>, end: number): boolean {
  if (rule.when === "at-once") return true;
  const pictures = waiting.reduce((n, s) => n + s.pictures, 0);
  if (pictures >= rule.most.pictures || waiting.reduce((n, s) => n + s.bytes, 0) >= rule.most.bytes) return true;
  const reclaim = pictures * TOKENS_PER_PICTURE;
  // The floor first: it needs no reading of the rows.
  return rule.when === "batched" && pruneBatchPays(reclaim, 0) && pruneBatchPays(reclaim, rowsTokens(messages, waiting[0].at, leftOut, end));
}

/** Which of the op's screenshots this step's request leaves out. `messages` are
 *  the op's rows as stored: every request so far ended where an assistant row
 *  now stands, so each is asked in turn what it left out. */
export function screenshotsLeftOut(messages: CanonicalMessage[], rule: ScreenshotDropRule, opId: string): ScreenshotsLeftOut {
  const old = replacedScreenshots(messages);
  const leftOut = new Set<string>();
  if (old.length === 0) return { leftOut, waiting: leftOut };
  const pinnedId = rewrittenThrough.get(opId);
  const rewrittenAt = pinnedId === undefined ? -1 : messages.findIndex((m) => m.messageId === pinnedId);
  for (const s of old) if (s.neverSent || s.replacedAt <= rewrittenAt) leftOut.add(s.id);
  const waitingBefore = (end: number) => old.filter((s) => s.replacedAt < end && !leftOut.has(s.id));
  for (let end = Math.max(1, rewrittenAt); end <= messages.length; end++) {
    if (end < messages.length && messages[end].role !== "assistant") continue;
    const waiting = waitingBefore(end);
    if (waiting.length > 0 && due(rule, messages, waiting, leftOut, end)) for (const s of waiting) leftOut.add(s.id);
  }
  const ids = (shots: OldScreenshot[]) => new Set(shots.map((s) => s.id));
  return { leftOut: ids(old.filter((s) => leftOut.has(s.id))), waiting: ids(waitingBefore(messages.length)) };
}

/** Names what is left out, for the view's shape (compact-history.ts); "" for nothing. */
export function leftOutKey(leftOut: ReadonlySet<string>): string {
  return leftOut.size === 0 ? "" : `${leftOut.size}:${[...leftOut].at(-1)}`;
}

function withoutPicture(m: CanonicalMessage): CanonicalMessage {
  const { text: _text, result: _result, ...rest } = m.content as Record<string, unknown>;
  const text = extractToolResultText(m.content);
  return { ...m, content: { ...rest, result: text ? `${text}\n${SUPERSEDED_SCREENSHOT_NOTE}` : SUPERSEDED_SCREENSHOT_NOTE } };
}

/** The view without the pictures `leftOut` names. A row that no longer holds
 *  one (stubbed, cut) stays as it is. The same array when none does. */
export function withoutScreenshots(view: CanonicalMessage[], leftOut: ReadonlySet<string>): CanonicalMessage[] {
  const drops = (m: CanonicalMessage) => leftOut.has(m.messageId) && toolResultImages(m.content).length > 0;
  return view.some(drops) ? view.map((m) => (drops(m) ? withoutPicture(m) : m)) : view;
}

/** Test-only: forget every op's rewrites, as a restart does. */
export function _resetScreenshotPins(): void {
  rewrittenThrough.clear();
}
