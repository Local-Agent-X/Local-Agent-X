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
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";
import type { ProviderId } from "./provider-ids.js";
import { PROVIDERS } from "./registry.js";

interface Waiting extends Record<string, unknown> {
  /** Provider id → when the user was told its work waits. */
  told: Partial<Record<ProviderId, string>>;
  /** Imported conversations whose facts were not extracted. */
  importedFactsOwed: boolean;
}

const store = () => createJsonStore<Waiting>(join(getLaxDir(), "waiting-work.json"), { defaults: () => ({ told: {}, importedFactsOwed: false }) });
const keyOf = (provider: ProviderId): string => `work-waits:${provider}:`;

/** Tell the user, unless they were told since it was last connected; the notice that its
 *  sign-in was lost has told them too. */
export function tellWorkWaits(id: string): void {
  if (!Object.hasOwn(PROVIDERS, id)) return;
  const provider = id as ProviderId;
  if (store().load().told[provider]) return;
  const at = new Date().toISOString();
  const { label } = PROVIDERS[provider];
  const isTold = signInLostNoticeIsOpen(provider) || postToInbox({
    kind: "notice", needsYou: true, key: keyOf(provider) + at,
    title: `${label} isn't connected, so its work is waiting`,
    body: `Nothing was moved to another AI. Chat titles, summaries and what the app learns from your chats wait, and so does a scheduled job that runs on ${label}: it runs once when ${label} is connected again.\n\n` +
      "Connect it in Settings → Account, or pick another provider.",
  }) !== null;
  if (isTold) store().mutate((draft) => { draft.told[provider] = at; });
}

/** The providers the user was told about. */
export const providersWaitedFor = (): ProviderId[] => Object.keys(store().load().told) as ProviderId[];

/** `provider` is connected again: what was said about it is over. */
export function workWaitsNoMore(provider: ProviderId): void {
  resolveInboxWhere((item) => item.key?.startsWith(keyOf(provider)) === true);
  store().mutate((draft) => { delete draft.told[provider]; });
}

export const importedFactsAreOwed = (): boolean => store().load().importedFactsOwed;

export function setImportedFactsOwed(isOwed: boolean): void {
  if (isOwed === importedFactsAreOwed()) return;
  store().mutate((draft) => { draft.importedFactsOwed = isOwed; });
}
