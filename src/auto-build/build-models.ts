/**
 * The boss and worker models a project's builds run on (worker-parity.md,
 * chunk 16: hybrid build mode).
 *
 *   boss    the build's judgments: the advisor, chunk review, scenario
 *           judge and step planner (judgment-provider-scope.ts)
 *   worker  the chunk workers that write the code (chunk-runner.ts)
 *
 * Picked at build start and kept with the project until the owner changes
 * it; read again at every chunk and every judgment, so a change applies
 * from the next one. With none picked a build runs as before: workers on
 * the chat's model, judgments on the default. The file is the engine's
 * own (engine-state-files.ts): out of the project's commits and of sync,
 * since a local model is this machine's.
 */
import { getRuntimeForModel } from "../local-runtimes/cache.js";
import { secondSlotAdvice } from "../local-runtimes/second-slot-advice.js";
import type { ToolResult } from "../types.js";
import { blocked } from "../tools/result-helpers.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentModelPin } from "../agents/types.js";
import { modelPinFromArg } from "../agents/spawn-model.js";
import { isCloudModelTarget, isPrivateSession } from "../session/private-session.js";
import { unavailableProviderMessage } from "../providers/provider-ids.js";
import { loadSettings } from "../settings.js";
import type { JudgmentProvider } from "../classifiers/judgment-provider-scope.js";

export const BUILD_MODELS_FILE = ".lax-build-models.json";

export interface BuildModels {
  boss?: AgentModelPin;
  worker?: AgentModelPin;
  /** The cloud worker a chunk goes to once a local worker failed it twice:
   *  only when the owner set one for the project (owner, 2026-12-14: off by
   *  default). */
  handoff?: AgentModelPin;
}

/** Kept even when its provider is one LAX no longer has: dropped here, the
 *  role would run on another provider without a word (unavailableBuildModel). */
const isPin = (v: unknown): v is AgentModelPin =>
  !!v && typeof v === "object" && typeof (v as AgentModelPin).provider === "string" && typeof (v as AgentModelPin).model === "string";

/** The project's saved choice; empty when none was picked or the file is unreadable. */
export function readBuildModels(projectDir: string): BuildModels {
  const file = join(projectDir, BUILD_MODELS_FILE);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return {
      ...(isPin(raw.boss) ? { boss: raw.boss } : {}),
      ...(isPin(raw.worker) ? { worker: raw.worker } : {}),
      ...(isPin(raw.handoff) ? { handoff: raw.handoff } : {}),
    };
  } catch {
    return {};
  }
}

export function saveBuildModels(projectDir: string, models: BuildModels): void {
  writeFileSync(join(projectDir, BUILD_MODELS_FILE), JSON.stringify(models, null, 2) + "\n", "utf8");
}

/** The choice a build starts with: what the caller named (`provider/model`)
 *  over what the project kept. An error names a bad argument. */
export function buildModelsFromArgs(projectDir: string, bossRaw: unknown, workerRaw: unknown, handoffRaw?: unknown): { models: BuildModels; changed: boolean } | { error: string } {
  const boss = modelPinFromArg(bossRaw);
  const worker = modelPinFromArg(workerRaw);
  const handoffOff = typeof handoffRaw === "string" && handoffRaw.trim().toLowerCase() === "off";
  const handoff = handoffOff ? undefined : modelPinFromArg(handoffRaw);
  for (const [name, r] of [["boss_model", boss], ["worker_model", worker], ["handoff_model", handoff]] as const) {
    if (r && "error" in r) return { error: `${name}: ${r.error}` };
  }
  if (handoff && "pin" in handoff && !isCloud(handoff.pin)) {
    return { error: "handoff_model: name a cloud model; the hand-off is for a chunk a local worker could not do" };
  }
  const { handoff: keptHandoff, ...kept } = readBuildModels(projectDir);
  const models: BuildModels = {
    ...kept,
    ...(keptHandoff && !handoffOff ? { handoff: keptHandoff } : {}),
    ...(boss && "pin" in boss ? { boss: boss.pin } : {}),
    ...(worker && "pin" in worker ? { worker: worker.pin } : {}),
    ...(handoff && "pin" in handoff ? { handoff: handoff.pin } : {}),
  };
  return { models, changed: !!(boss || worker || handoff || (handoffOff && keptHandoff)) };
}

/** The model a chunk's worker runs on: the project's worker, or, once a local
 *  worker has failed the chunk twice, the cloud worker the owner set for that.
 *  Null hand-off when the worker is not a model on this machine. */
export function workerModelFor(projectDir: string, failedAttempts = 0): AgentModelPin | undefined {
  const m = readBuildModels(projectDir);
  return handsOff(m, failedAttempts) ? m.handoff : m.worker;
}

export function handsOff(m: BuildModels, failedAttempts: number): boolean {
  return !!m.handoff && !!m.worker && !isCloud(m.worker) && failedAttempts >= 2;
}

/** A "custom" endpoint is local only when its address is on this machine. */
const isCloud = (pin: AgentModelPin | undefined): boolean => !!pin && isCloudModelTarget({
  provider: pin.provider, model: pin.model,
  ...(pin.provider === "custom" ? { baseUrl: String(loadSettings().customBaseUrl || "") || undefined } : {}),
});

/** A private chat's build never sends to a cloud model: named here, before it starts. */
export function privateBuildRefusal(sessionId: string | undefined, models: BuildModels): string | null {
  if (!isPrivateSession(sessionId)) return null;
  const cloud = (["boss", "worker", "handoff"] as const).filter((role) => isCloud(models[role]));
  if (!cloud.length) return null;
  const named = cloud.map((r) => (r === "handoff" ? "hand-off worker (or turn it off)" : r));
  return `This chat is private, so its build cannot run on a cloud model: pick a model on this machine for the ${named.join(" and the ")}.`;
}

/** Why a kept choice cannot run: its provider is not one LAX has. Null when all can. */
function unavailableBuildModel(models: BuildModels): string | null {
  for (const role of ["boss", "worker", "handoff"] as const) {
    const why = unavailableProviderMessage(models[role]?.provider);
    if (why) return `This project's ${role} model is ${models[role]!.provider}/${models[role]!.model}. ${why}`;
  }
  return null;
}

/** What a cloud boss of local workers sees, said at build start. */
export function hybridNotice(models: BuildModels): string {
  if (!isCloud(models.boss) || !models.worker || isCloud(models.worker)) return "";
  return `Hybrid build: the workers run on ${models.worker.model} on this machine, and the boss, ${models.boss!.model}, `
    + "judges their work in the cloud. The boss sees the spec, the plan, each worker's report, the code they change (chunk review) "
    + "and screenshots of the app (scenario judge)."
    + (models.handoff ? ` A chunk a local worker fails twice goes to ${models.handoff.model} in the cloud.` : "");
}

/** The boss, as the judgment scope wants it; undefined when none was picked.
 *  A local boss needs no credential; a cloud one is resolved per judgment. */
export async function bossJudgmentProvider(projectDir: string): Promise<JudgmentProvider | undefined> {
  const boss = readBuildModels(projectDir).boss;
  if (!boss) return undefined;
  if (boss.provider === "local") return { provider: boss.provider, apiKey: "ollama", model: boss.model };
  const { resolveCredential } = await import("../auth/resolve.js");
  const r = await resolveCredential(boss.provider).catch(() => null);
  return { provider: boss.provider, apiKey: r?.credential || "", model: boss.model };
}

/** The models a starting build runs on: the call's choice, kept with the
 *  project when it changed, else the project's own. Refused when the choice
 *  does not parse or a private chat's build would call a cloud model. */
export function settleBuildModels(
  projectDir: string, sessionId: string, bossRaw: unknown, workerRaw: unknown, handoffRaw?: unknown,
): { models: BuildModels } | { refused: ToolResult } {
  const chosen = buildModelsFromArgs(projectDir, bossRaw, workerRaw, handoffRaw);
  if ("error" in chosen) return { refused: { content: chosen.error, isError: true } };
  const refusal = privateBuildRefusal(sessionId, chosen.models);
  if (refusal) {
    return { refused: blocked(refusal, { layer: "app-build", recovery: "Ask the user to pick a model on this machine for the build, then run it with that as boss_model and worker_model." }) };
  }
  const unavailable = unavailableBuildModel(chosen.models);
  if (unavailable) {
    return { refused: blocked(unavailable, { layer: "app-build", recovery: "Ask the user which model to use instead, then run the build again with it as boss_model, worker_model or handoff_model (handoff_model also takes `off`)." }) };
  }
  if (chosen.changed) saveBuildModels(projectDir, chosen.models);
  return { models: chosen.models };
}

// A chunk built in a worktree spawns its worker there, and a worktree carries
// none of the engine's own files (worktree-local-files.ts): the build's own
// project is kept in scope around its loop, so the choice is always read from
// the project, never from a worktree.
const buildScope = new AsyncLocalStorage<string>();

export function runInBuildOf<T>(projectDir: string, fn: () => T): T {
  return buildScope.run(projectDir, fn);
}

/** The project whose build this is, else `fallback` (a run outside a build). */
export function buildProjectDir(fallback: string): string {
  return buildScope.getStore() ?? fallback;
}

/** Why the build should pause: a cloud boss that a one-line request also
 *  gets no answer from is down, not wrong. Null when it answered (the failed
 *  judgment stays on record as not run) or when the boss is local, whose
 *  failures the build's own checks report. */
export async function bossUnreachable(projectDir: string): Promise<string | null> {
  const boss = readBuildModels(projectDir).boss;
  if (!boss || !isCloud(boss)) return null;
  const unavailable = unavailableBuildModel({ boss });
  if (unavailable) return unavailable;
  const ctx = await bossJudgmentProvider(projectDir);
  const { classifyWithLLM } = await import("../classifiers/classify-with-llm.js");
  const answer = await classifyWithLLM<string>({
    category: "build-boss-check", role: "review", providerOverride: ctx!,
    systemPrompt: "Reply with the single word OK.", userPrompt: "OK?", timeoutMs: 30_000,
    parse: (r) => r.trim() || null,
  });
  if (answer !== null) return null;
  return `The boss model, ${boss.model}, could not be reached, so the build paused rather than go on without its judgments. Resume it when the provider is back.`;
}

/** What the build's first message adds: what a cloud boss of local workers
 *  sees, and, once, the one setting that would give the owner's chat a GPU
 *  slot of its own beside the build's local model (second-slot-advice.ts). */
export async function buildStartNotes(models: BuildModels): Promise<string | null> {
  const notes: string[] = [];
  const hybrid = hybridNotice(models);
  if (hybrid) notes.push(hybrid);
  const local = [models.worker, models.boss].find((m) => m && !isCloud(m));
  const rt = local ? getRuntimeForModel(local.model) : null;
  const advice = rt && local ? await secondSlotAdvice(rt, local.model) : null;
  if (advice) notes.push(advice);
  return notes.length ? notes.join("\n") : null;
}
