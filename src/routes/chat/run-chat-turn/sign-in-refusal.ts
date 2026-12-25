import type { ChannelKind, PreparedAgentRequest } from "../../../agent-request/types.js";
import { PROVIDERS } from "../../../providers/registry.js";
import { PROVIDER_IDS, type ProviderId } from "../../../providers/provider-ids.js";

/** Display name for a provider id in user-facing turn errors. The registry is
 *  the single source of truth for provider metadata, so the name in the error
 *  is the name the Settings picker shows — no second copy to drift, and no raw
 *  ids ("gemini isn't authenticated") reaching a chat bubble. `prepared.provider`
 *  is a plain string on the wire, so an unrecognized id degrades to itself. */
const providerLabel = (id: string): string =>
  ((PROVIDER_IDS as readonly string[]).includes(id) ? PROVIDERS[id as ProviderId].label : id);

/** Where to go to fix a credential, phrased for where the user actually is.
 *  The web chat IS the app, so Settings → Providers is one click away; this
 *  same turn path serves the Telegram/WhatsApp bridges
 *  (src/server/inbound-channel-runner.ts), whose users are on a phone and
 *  cannot reach that screen from the message they're reading. The POLICY is
 *  identical on every channel — an answer from a model the user didn't pick is
 *  no better over Telegram — only the remedy differs. */
const reconnectHint = (channel: ChannelKind, label: string): string =>
  (channel === "web"
    ? `Reconnect ${label} in Settings → Providers, then resend.`
    : `Reconnect ${label} on the computer running Local Agent X (Settings → Providers), then resend.`);

/** Why a prepared turn may not run for want of a sign-in, in the words the user
 *  is shown; null when its provider is the one asked for and has a credential. */
export function signInRefusal(
  prepared: Pick<PreparedAgentRequest, "provider" | "apiKey" | "providerSwitch">,
  channel: ChannelKind,
): string | null {
  // A reroute off an EXPLICITLY selected provider is a lie the client cannot
  // detect on its own: the fallback chain hands back a WORKING key for a
  // DIFFERENT provider, so the isn't-authenticated gate below — which reads
  // the POST-reroute provider — passes, and the turn runs on a model the
  // composer never showed (the live incident: chip on grok-4.5, turn on
  // claude-opus-5). On this interactive path that fails the turn instead:
  // the user picked the provider, so a dead credential is theirs to fix, not
  // ours to paper over. This is only safe because the resolver no longer
  // reports a switch on the sync `hasCredential()` probe's word alone — it
  // re-asks resolveCredential about the requested provider first, so a
  // `credential-unavailable` switch means genuinely unusable, not merely
  // undetectable (see agent-request/resolve-provider.ts). Background/internal
  // callers (cron, workers, classifiers) never come through here and keep
  // rerouting with the resolver's warn line; the messaging bridges DO come
  // through here and get the same policy with a remedy they can reach
  // (reconnectHint). A `local-only` switch is NOT a failure — the user
  // configured strict local mode, so its reroute is the requested behavior
  // and only needs announcing (the orchestrator's `turn_provider`).
  const providerSwitch = prepared.providerSwitch;
  if (providerSwitch?.reason === "credential-unavailable") {
    const requested = providerLabel(providerSwitch.from);
    return (
      `${requested} isn't authenticated — the sign-in has expired or been revoked. ` +
      `This turn was NOT rerouted to ${providerLabel(providerSwitch.to)}. ` +
      `${reconnectHint(channel, requested)} (Or pick another provider.)`
    );
  }

  if (!prepared.apiKey) {
    const active = providerLabel(prepared.provider);
    return `${active} isn't authenticated — the sign-in has expired or been revoked. ${reconnectHint(channel, active)}`;
  }
  return null;
}
