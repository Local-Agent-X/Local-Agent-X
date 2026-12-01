// Webhooks into a desktop: a third party (a form, a shop, an automation service)
// POSTs to the broker's public /hooks/<hook id>, and the broker hands the call to
// the desktop that registered that id, over the desktop's broker socket. The
// desktop starts whatever waits on the hook (a personal agent's job) and answers
// with a status; the caller sees only that status.
//
// A hook id is the unguessable part of the address, made by the desktop (128
// random bits). The desktop registers the ids it has whenever it connects and
// whenever they change; the broker keeps them per pairing, and an id already held
// by another pairing is never taken over.

/** A hook id: "hook-" and 32 lowercase hex digits. */
export const HOOK_ID_PATTERN = /^hook-[a-f0-9]{32}$/;
/** The most a hook's body may carry. */
export const HOOK_MAX_BODY_BYTES = 64 * 1024;
/** The most hook ids one pairing may register. */
export const HOOK_MAX_PER_PAIRING = 64;
/** How long the broker waits for the desktop's answer before giving up (504). */
export const HOOK_ANSWER_TIMEOUT_MS = 10_000;
/** Public path: POST <broker>/hooks/<hook id>. */
export const HOOK_PATH_PREFIX = "/hooks/";

export function isHookId(v: unknown): v is string {
  return typeof v === "string" && HOOK_ID_PATTERN.test(v);
}

/** desktop → broker: the hook ids this desktop answers, replacing the last list. */
export type HooksRegisterFrame = { type: "hooks"; ids: string[] };
/** desktop → broker: the answer to one call. */
export type HookResultFrame = { type: "hook-result"; id: string; status: number };
/** broker → desktop: one call to a hook. `id` pairs it with its answer. */
export type HookCallFrame = { type: "hook"; id: string; hookId: string; body: string; contentType: string };

/** The statuses a desktop may answer with; anything else reads as 502. */
export const HOOK_RESULT_STATUSES = [202, 404, 413, 429, 503] as const;

function asRecord(raw: unknown): Record<string, unknown> | null {
  return typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : null;
}

export function parseHooksRegisterFrame(raw: unknown): HooksRegisterFrame | null {
  const r = asRecord(raw);
  if (!r || r.type !== "hooks" || !Array.isArray(r.ids)) return null;
  if (r.ids.length > HOOK_MAX_PER_PAIRING || !r.ids.every(isHookId)) return null;
  return { type: "hooks", ids: [...new Set(r.ids as string[])] };
}

export function parseHookResultFrame(raw: unknown): HookResultFrame | null {
  const r = asRecord(raw);
  if (!r || r.type !== "hook-result" || typeof r.id !== "string" || r.id.length > 64) return null;
  const status = (HOOK_RESULT_STATUSES as readonly unknown[]).includes(r.status) ? (r.status as number) : 502;
  return { type: "hook-result", id: r.id, status };
}

export function parseHookCallFrame(raw: unknown): HookCallFrame | null {
  const r = asRecord(raw);
  if (!r || r.type !== "hook" || typeof r.id !== "string" || !isHookId(r.hookId)) return null;
  if (typeof r.body !== "string" || r.body.length > HOOK_MAX_BODY_BYTES || typeof r.contentType !== "string") return null;
  return { type: "hook", id: r.id, hookId: r.hookId, body: r.body, contentType: r.contentType.slice(0, 100) };
}
