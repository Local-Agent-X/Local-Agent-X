/**
 * Work that waits because the provider it was chosen to run on is not connected. It is never
 * moved to another provider, so the user is told once per disconnection, in the inbox, and
 * whoever holds the work starts it when the provider is connected again
 * (server/background-jobs/waiting-work-job.ts asks every minute). Kept on disk: a restart
 * neither repeats the notice nor forgets what is owed.
 */
import { join } from "node:path";
import { postToInbox, resolveInboxWhere } from "../inbox/index.js";
import { signInLostNoticeIsOpen } from "../inbox/producers.js";
import { getSetting } from "../settings.js";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";
import type { ProviderId } from "./provider-ids.js";
import { PROVIDERS } from "./registry.js";

interface Told {
  at: string;
  /** What waited: a held job, which knows when it no longer does, or anything else. */
  by: "job" | "side work";
  /** The provider selected in the app then; "" when none was. */
  chosen: string;
}

interface Waiting extends Record<string, unknown> {
  /** The providers the user was told work waits for. */
  told: Partial<Record<ProviderId, Told>>;
  /** Chat id → the message whose turn the profile pass could not be asked about (memory/held-turns.ts). */
  turnsOwed: Record<string, string>;
  /** Imported conversations whose facts were not extracted. */
  importedFactsOwed: boolean;
}

const store = () => createJsonStore<Waiting>(join(getLaxDir(), "waiting-work.json"), { defaults: () => ({ told: {}, turnsOwed: {}, importedFactsOwed: false }) });
const keyOf = (provider: ProviderId): string => `work-waits:${provider}:`;

/** Tell the user, unless they were told since it was last connected; the notice that its
 *  sign-in was lost has told them too. */
export function tellWorkWaits(id: string, by: Told["by"] = "side work"): void {
  if (!Object.hasOwn(PROVIDERS, id)) return;
  const provider = id as ProviderId;
  const before = store().load().told[provider];
  if (before) {
    if (by === "job" && before.by !== by) store().mutate((draft) => { draft.told[provider] = { ...before, by }; });
    return;
  }
  const at = new Date().toISOString();
  const { label } = PROVIDERS[provider];
  const isTold = signInLostNoticeIsOpen(provider) || postToInbox({
    kind: "notice", needsYou: true, key: keyOf(provider) + at,
    title: `${label} isn't connected, so its work is waiting`,
    body: `Nothing was moved to another AI. Chat titles, summaries and what the app learns from your chats wait, and so does a scheduled job that runs on ${label}.\n\n` +
      "Connect it in Settings → AI & Models, or pick another provider.",
  }) !== null;
  if (isTold) store().mutate((draft) => { draft.told[provider] = { at, by, chosen: getSetting<string>("provider") || "" }; });
}

export const providersWaitedFor = (): Array<Told & { id: ProviderId }> =>
  Object.entries(store().load().told).map(([id, told]) => ({ id: id as ProviderId, ...told }));

/** What was said about `provider` is over. */
export function workWaitsNoMore(provider: ProviderId): void {
  resolveInboxWhere((item) => item.key?.startsWith(keyOf(provider)) === true);
  store().mutate((draft) => { delete draft.told[provider]; });
}

export const turnsOwed = (): Array<[sessionId: string, messageId: string]> => Object.entries(store().load().turnsOwed);

/** The chat's last turn waits; null: none of its turns does. */
export function noteTurnOwed(sessionId: string, messageId: string | null): void {
  if ((store().load().turnsOwed[sessionId] ?? null) === messageId) return;
  store().mutate(({ turnsOwed: owed }) => { if (messageId === null) delete owed[sessionId]; else owed[sessionId] = messageId; });
}

export const importedFactsAreOwed = (): boolean => store().load().importedFactsOwed;

export function setImportedFactsOwed(isOwed: boolean): void {
  if (isOwed === importedFactsAreOwed()) return;
  store().mutate((draft) => { draft.importedFactsOwed = isOwed; });
}
