/**
 * The user's default image engine (Settings → Media): the engine an image
 * call uses when the chat model has no image backend of its own. Read by
 * resolveMediaProvider (shared.ts); kept apart from it so the boot-time
 * migration loads nothing but the settings file.
 *
 * A run can carry its own engine: a scheduled job's `imageEngine`
 * (cron-service-types.ts) is set on the run's session by the cron runner and
 * cleared when the run ends, the way its autonomy profile is
 * (autonomy/profile-store.ts setSessionProfile). The image tools read it
 * through the session stamped on their call, never from a global.
 */
import { loadSettings, saveSettings } from "../../settings.js";
import { IMAGE_ENGINES } from "../../settings-schema.controls.js";
import { declareProcessLocalState } from "../../session/process-local-state.js";

export type ImageEngine = (typeof IMAGE_ENGINES)[number];

export const isImageEngine = (v: unknown): v is ImageEngine => (IMAGE_ENGINES as readonly unknown[]).includes(v);

const sessionEngines = new Map<string, ImageEngine>();
declareProcessLocalState("image engine", (sessionId) => sessionEngines.has(sessionId));

/** Pin a run's image engine to its session for the run's lifetime. */
export function setSessionImageEngine(sessionId: string, engine: ImageEngine): void {
  sessionEngines.set(sessionId, engine);
}

export function clearSessionImageEngine(sessionId: string): void {
  sessionEngines.delete(sessionId);
}

/** The engine pinned to a run's session, if the run carries one. */
export function sessionImageEngine(sessionId: string | undefined): ImageEngine | undefined {
  return sessionId ? sessionEngines.get(sessionId) : undefined;
}

/** The saved default image engine; Grok when none is saved. */
export function imageEngineSetting(): ImageEngine {
  const v = loadSettings().imageEngine;
  return isImageEngine(v) ? v : "grok";
}

/**
 * One-time move off `preferGrokForMedia`, the boolean that held this choice
 * before it was a two-engine pick: true or absent was Grok, and false was the
 * user turning Grok off, so it becomes ChatGPT. The old key is removed, and a
 * stored `imageEngine` that is not an engine is dropped. Returns true when it
 * rewrote settings.json.
 */
export function migrateImageEngineSetting(): boolean {
  const { preferGrokForMedia, ...rest } = loadSettings();
  const hadOldKey = preferGrokForMedia !== undefined;
  const invalidEngine = rest.imageEngine !== undefined && !isImageEngine(rest.imageEngine);
  if (!hadOldKey && !invalidEngine) return false;
  if (invalidEngine) delete rest.imageEngine;
  if (hadOldKey && rest.imageEngine === undefined) rest.imageEngine = preferGrokForMedia === false ? "chatgpt" : "grok";
  saveSettings(rest);
  return true;
}
