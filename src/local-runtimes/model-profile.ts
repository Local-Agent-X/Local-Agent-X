/**
 * Declared per-model capability profile — the one record every harness knob
 * for a local model reads from (docs/harness/LOCAL_MODEL_HARNESS_BRIEF.md §8).
 *
 * Two kinds of profile exist and they are not the same thing:
 *   - `LocalModelCapabilityProfile` (cache.ts) is OBSERVED: what discovery and
 *     the self-heal latches learned about a (runtime, model) at run time.
 *   - this one is DECLARED: what a model was measured to support and how the
 *     harness should drive it, hand-written from the Phase 0 measurements and
 *     later proposed by the auto-probe. A field changes here only through an
 *     experiment that measured the change.
 *
 * Bundled profiles ship as config/model-profiles/<id>.json (found the way
 * config/system-prompt.md is found, so dev and the installed app agree). A user
 * may add or override one under <data dir>/model-profiles/<id>.json; every
 * field is theirs to change except `kernelPolicy`, which has a tier-derived
 * floor and can only be tightened. The resolved profile carries a `profileId`
 * and a content hash so every trace and log entry names exactly which profile
 * it ran under.
 */
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { platformRoot } from "../platform-root.js";
import type { ModelTier } from "../model-tiers.js";

const logger = createLogger("local-runtimes.model-profile");

const BUNDLED_DIR = join(platformRoot(), "config", "model-profiles");
export const USER_PROFILE_SUBDIR = "model-profiles";

/** Null means "leave it to the runtime and the Modelfile". */
const SamplingSchema = z.object({
  temperature: z.number().nullable(),
  topP: z.number().nullable(),
  topK: z.number().int().nullable(),
  minP: z.number().nullable(),
  repeatPenalty: z.number().nullable(),
  // Optional so a user profile written before the field existed still loads.
  presencePenalty: z.number().nullable().optional(),
}).strict();

export const ModelProfileSchema = z.object({
  id: z.string().min(1),
  runtime: z.object({
    name: z.string(),
    version: z.string().nullable(),
    weightQuant: z.string().nullable(),
    kvCacheQuant: z.string().nullable(),
  }).strict(),
  tier: z.enum(["A", "B", "C"]),
  contextWindow: z.number().int().positive(),
  usableContext: z.number().int().positive(),
  nativeToolCalls: z.boolean(),
  structuredOutput: z.enum(["native_tools", "json_schema", "grammar", "prefill", "none"]),
  supportedCombos: z.object({
    toolsAndSchema: z.boolean(),
    schemaAndThinking: z.boolean(),
    toolsAndThinking: z.boolean(),
  }).strict(),
  parallelToolCalls: z.boolean(),
  /** How the history rebuild shapes an assistant row that carries tool calls.
   *  "text-or-tool-calls": the runtime's template renders the text OR the
   *  calls, never both (Ollama's legacy Qwen3 template: `{{ if .Content }}…
   *  {{ else if .ToolCalls }}`), so the preamble text is left out of the wire
   *  row and the calls survive. Absent = both are sent. */
  assistantRowShape: z.enum(["text-and-tool-calls", "text-or-tool-calls"]).optional(),
  /** Send the model's own reasoning back on the assistant rows of the current
   *  tool loop (rows after the last user message), the way the Qwen templates
   *  keep `<think>` for exactly those rows. Absent = reasoning is not replayed. */
  replayReasoning: z.boolean().optional(),
  thinking: z.object({
    supported: z.boolean(),
    mode: z.enum(["planning_only", "all", "off"]),
    budgetTokens: z.number().int().positive().nullable(),
    budgetMechanism: z.enum(["native", "max_tokens"]),
  }).strict(),
  sampling: z.object({
    toolStep: SamplingSchema,
    diverse: SamplingSchema,
    source: z.string(),
  }).strict(),
  maxTokens: z.object({
    toolCall: z.number().int().positive(),
    contentTool: z.number().int().positive(),
    planOrReport: z.number().int().positive(),
  }).strict(),
  /** `message` is today's per-message re-selection; the brief's values are the target. */
  toolRouting: z.enum(["message", "mission", "phase", "step"]),
  /** EXP-12c: the prompt's per-op sections ride a trailing row instead of
   *  the system message, so the runtime's prefix cache survives a new user
   *  message (chat-runner/local-prompt-split.ts). */
  stablePrefix: z.boolean(),
  /** EXP-16: on a turn whose prompt carries a LEARNED WORKFLOW nudge, the
   *  `protocol` tool's own description opens with the same instruction. A
   *  small model reasons from its tool list, not from the tail of a 64k-char
   *  system prompt (the 8B saw the nudge and had the tool 3/3 and still asked
   *  for a token instead). Costs a prefix re-prefill on nudge turns. */
  nudgeInToolDescription: z.boolean(),
  /** EXP-18: what the tool index may add to the tier set. "catalog" pins every
   *  main-chat tool (today: 65–77 on the wire); "essentials" pins the tier set
   *  and adds only the message's semantic picks, with undo counterparts paired
   *  in (tools/undo-pairs.ts). */
  toolMembership: z.enum(["catalog", "essentials"]),
  /** Whether a code session holds the worker tools from its first call
   *  (tools/tool-kits.ts CODE_SESSION_WORKER_TOOLS) instead of behind
   *  tool_search. Absent: on for every provider but the local runtime
   *  (modelWorkerToolsLoaded). */
  workerToolsLoaded: z.boolean().optional(),
  maxToolsExposed: z.number().int().positive(),
  toolsPerTurn: z.number().int().positive().nullable(),
  fewShotExamples: z.number().int().min(0),
  stateBlock: z.boolean(),
  stepScopedContext: z.boolean(),
  criticPass: z.object({ plan: z.boolean(), riskyActions: z.boolean() }).strict(),
  bestOfN: z.object({
    toolStep: z.number().int().min(1),
    planning: z.number().int().min(1),
    riskyActions: z.number().int().min(1),
  }).strict(),
  roles: z.object({
    router: z.string().nullable(),
    planner: z.string().nullable(),
    coder: z.string().nullable(),
  }).strict(),
  kernelPolicy: z.string().min(1),
  /** Per-guard switches for harness pushes a strong model does not need. An
   *  absent entry takes the tier default (model-tiers.ts harnessGuardOn); a
   *  declared one records what was measured for this model.
   *  stepListSeed: the turn-0 "lay out a step list" nudge on worker lanes
   *  (canonical-loop/middlewares/open-steps.ts).
   *  commitReview: a fresh-context review of a chat's own commit before it is
   *  made (tool-execution/commit-review-gate.ts). */
  guards: z.object({ stepListSeed: z.boolean().optional(), commitReview: z.boolean().optional() }).strict().optional(),
  notes: z.string().optional(),
}).strict();

export type ModelProfile = z.infer<typeof ModelProfileSchema>;

export interface ResolvedModelProfile extends ModelProfile {
  profileId: string;
  /** First 12 hex of sha256 over the canonical JSON — changes when any field does. */
  profileHash: string;
  source: "bundled" | "user" | "bundled+user";
}

/** Kernel presets from loosest to strictest. A profile may name one at or
 *  above its tier's floor. Only one preset exists today; the floor is the
 *  invariant the next one lands under. */
export const KERNEL_POLICY_STRICTNESS: readonly string[] = ["workspace-assistant", "strict"];
export const KERNEL_POLICY_FLOOR_BY_TIER: Readonly<Record<ModelProfile["tier"], string>> = {
  A: "workspace-assistant",
  B: "workspace-assistant",
  C: "workspace-assistant",
};

const TIER_TO_MODEL_TIER: Readonly<Record<ModelProfile["tier"], ModelTier>> = { A: "strong", B: "medium", C: "weak" };

/** One model, whatever a runtime calls it: Ollama's `qwen3.6:27b`, LM Studio's
 *  `qwen3.6-27b` and `sm54/qwen3.6-27b` are the same identity. A raw-string
 *  comparison made LM Studio's name fail the profile's id check and throw
 *  (2026-09-25), so every profile lookup and check goes through this. */
export function modelIdentity(modelId: string): string {
  return modelId.trim().toLowerCase().replace(/^[^/]+\//, "").replace(/:/g, "-");
}

export function profileFileName(modelId: string): string {
  return `${modelIdentity(modelId).replace(/[^a-z0-9._-]/g, "-")}.json`;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashProfile(profile: ModelProfile): string {
  return createHash("sha256").update(stableStringify(profile)).digest("hex").slice(0, 12);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Override wins per leaf; nested objects merge, everything else replaces. */
function deepMerge(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) out[k] = k in base ? deepMerge(base[k], v) : v;
  return out;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function kernelPolicyBelowFloor(profile: ModelProfile): string | null {
  const floor = KERNEL_POLICY_FLOOR_BY_TIER[profile.tier];
  const rank = (p: string) => KERNEL_POLICY_STRICTNESS.indexOf(p);
  if (rank(profile.kernelPolicy) < 0) return `unknown kernelPolicy "${profile.kernelPolicy}"`;
  if (rank(profile.kernelPolicy) < rank(floor)) return `kernelPolicy "${profile.kernelPolicy}" is below the tier-${profile.tier} floor "${floor}"`;
  return null;
}

const cache = new Map<string, ResolvedModelProfile | null>();

/** Test-only: forget every resolved profile (the data dir may have moved). */
export function _resetModelProfilesForTests(): void {
  cache.clear();
}

/**
 * The declared profile for `modelId`, or null when neither a bundled nor a
 * user file exists. A broken bundled file is a developer bug and throws; a
 * broken user override is reported and ignored so a typo can never take the
 * model's routing down with it.
 */
export function resolveModelProfile(modelId: string): ResolvedModelProfile | null {
  if (cache.has(modelId)) return cache.get(modelId)!;
  const resolved = load(modelId);
  cache.set(modelId, resolved);
  return resolved;
}

function load(modelId: string): ResolvedModelProfile | null {
  const name = profileFileName(modelId);
  const bundledPath = join(BUNDLED_DIR, name);
  const userPath = join(getLaxDir(), USER_PROFILE_SUBDIR, name);
  const bundled = existsSync(bundledPath) ? ModelProfileSchema.parse(readJson(bundledPath)) : null;
  if (bundled && modelIdentity(bundled.id) !== modelIdentity(modelId)) throw new Error(`bundled profile ${bundledPath} declares id "${bundled.id}", expected "${modelId}"`);

  let merged: ModelProfile | null = bundled;
  let source: ResolvedModelProfile["source"] = "bundled";
  if (existsSync(userPath)) {
    try {
      const candidate = ModelProfileSchema.parse(deepMerge(bundled ?? {}, readJson(userPath)));
      const violation = kernelPolicyBelowFloor(candidate);
      if (violation) throw new Error(violation);
      if (modelIdentity(candidate.id) !== modelIdentity(modelId)) throw new Error(`declares id "${candidate.id}"`);
      merged = candidate;
      source = bundled ? "bundled+user" : "user";
    } catch (e) {
      logger.warn(`ignoring user profile ${userPath}: ${(e as Error).message}`);
    }
  }
  if (!merged) return null;
  const floorViolation = kernelPolicyBelowFloor(merged);
  if (floorViolation && source === "bundled") throw new Error(`bundled profile ${bundledPath}: ${floorViolation}`);
  return { ...merged, profileId: merged.id, profileHash: hashProfile(merged), source };
}

/** The declared profile, or null when there is none or it is unreadable —
 *  for callers on the request path, where a profile problem must cost a
 *  warning and a default, never the turn. */
function profileOrNull(modelId: string, fallback: string): ResolvedModelProfile | null {
  try {
    return resolveModelProfile(modelId);
  } catch (e) {
    logger.warn(`profile for ${modelId} unreadable, ${fallback}: ${(e as Error).message}`);
    return null;
  }
}

/** The declared tier as the tool pipeline's ModelTier, or null when the model
 *  has no profile. */
export function modelProfileTier(modelId: string): ModelTier | null {
  const p = profileOrNull(modelId, "falling back to the name heuristic");
  return p ? TIER_TO_MODEL_TIER[p.tier] : null;
}

/** Who is asking about a model. The settings the local campaign KEPT on its
 *  reference models (EXP-12, -16, -22) are the default for every LOCAL model —
 *  a profile only overrides — so a model nobody has profiled still gets the
 *  harness that was measured, not the pre-campaign one. Cloud providers keep
 *  the old defaults, and so does a strong-tier model for tool membership (a
 *  hosted giant on Ollama Cloud rides provider "local"); a profile opts either
 *  in, as gpt-5.6-sol's does. */
export interface ModelDefaultsContext {
  provider?: string;
  tier?: string;
}

const isLocal = (ctx: ModelDefaultsContext) => ctx.provider === "local";

/** How this model's tool set is re-derived: per `message`, or per `mission` —
 *  the session's union, byte-identical between messages until a new tool is
 *  needed. Local models default to `mission`. */
export function modelToolRouting(modelId: string, ctx: ModelDefaultsContext = {}): ModelProfile["toolRouting"] {
  return profileOrNull(modelId, "tool routing falls back to the default")?.toolRouting ?? (isLocal(ctx) ? "mission" : "message");
}

/** Whether this model's per-op prompt sections ride a trailing row so the
 *  local runtime's prefix cache survives a new user message. Local models
 *  default to on. */
export function modelStablePrefix(modelId: string, ctx: ModelDefaultsContext = {}): boolean {
  return profileOrNull(modelId, "stable prefix falls back to the default")?.stablePrefix ?? isLocal(ctx);
}

/** The profile's thinking settings, or null — guarded like every accessor, so
 *  a profile that cannot be read costs a warning, never the turn. */
export function modelThinking(modelId: string): ModelProfile["thinking"] | null {
  return profileOrNull(modelId, "no declared thinking settings")?.thinking ?? null;
}

/** The sampling a tool-loop step sends, or null without a profile. A null
 *  field is left out of the request (the runtime's own default applies). */
export function modelToolStepSampling(modelId: string): ModelProfile["sampling"]["toolStep"] | null {
  return profileOrNull(modelId, "no declared sampling")?.sampling.toolStep ?? null;
}

/** Whether an assistant row with tool calls is sent with its text too. Only a
 *  profile that declares otherwise drops the text (see assistantRowShape). */
export function modelAssistantRowShape(modelId: string): "text-and-tool-calls" | "text-or-tool-calls" {
  return profileOrNull(modelId, "assistant rows carry text and tool calls")?.assistantRowShape ?? "text-and-tool-calls";
}

/** Whether the model's reasoning rides back on the current loop's assistant
 *  rows (see replayReasoning). Off without a profile that says so. */
export function modelReplaysReasoning(modelId: string): boolean {
  return profileOrNull(modelId, "reasoning is not replayed")?.replayReasoning ?? false;
}

/** The window the declared profile measured, or null without a profile. Used
 *  to size the prompt before the runtime has loaded the model and reported
 *  its own — the first request of a session is the one that loads it. */
/** EXP-16: whether a nudge turn also carries the instruction in the
 *  `protocol` tool's description. Local models default to on. */
export function modelNudgeInToolDescription(modelId: string, ctx: ModelDefaultsContext = {}): boolean {
  return profileOrNull(modelId, "nudge falls back to the default")?.nudgeInToolDescription ?? isLocal(ctx);
}

/** EXP-18/22: "essentials" = the tier set plus the message's picks,
 *  undo-paired; "catalog" pins every main-chat tool. Local models below the
 *  strong tier default to essentials. */
export function modelToolMembership(modelId: string, ctx: ModelDefaultsContext = {}): "catalog" | "essentials" {
  return profileOrNull(modelId, "tool membership falls back to the default")?.toolMembership
    ?? (isLocal(ctx) && ctx.tier !== "strong" ? "essentials" : "catalog");
}

/** Whether a code session on this model holds the worker tools from its first
 *  call. A lead that never had agent_spawn in its tools never handed work out,
 *  whatever the prompt said: 0 of 4 builds of one full brief on
 *  claude-fable-5-2 against 4 of 4 with it loaded (2026-12-21), and no lead
 *  searched for it. Every cloud provider defaults to on. The local runtime
 *  defaults to off: its workers run one at a time, so handing parts out buys
 *  no time there, and every loaded schema is re-sent in a small window. */
export function modelWorkerToolsLoaded(modelId: string, ctx: ModelDefaultsContext = {}): boolean {
  return profileOrNull(modelId, "worker tools fall back to the default")?.workerToolsLoaded ?? !isLocal(ctx);
}

export type HarnessGuard = keyof NonNullable<ModelProfile["guards"]>;

/** A guard switch this model's profile declares, or undefined when it declares
 *  none and the tier default applies. */
export function modelDeclaredGuard(modelId: string, guard: HarnessGuard): boolean | undefined {
  return profileOrNull(modelId, "guard switch falls back to the tier default")?.guards?.[guard];
}

export function modelDeclaredContextWindow(modelId: string): number | null {
  return profileOrNull(modelId, "no declared context window")?.contextWindow ?? null;
}
