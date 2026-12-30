// The desktop server's singleton wiring for the agentxos account feature: one
// AgentxosAccountManager (real deps) + the broker-presence ACTIVATION glue. Lazily
// constructed — nothing here loads until /api/account/* is hit or activation runs at
// startup, so the feature stays off the boot graph (matching the broker-transport
// "dark until used" posture). This is the ONE place the manager's deps are assembled
// from the real adapters (api client, identity, storage, QR, clock).
//
// ACTIVATION: the desktop dials the broker once it is signed in + paired. Until
// then this is inert. The presence supervisor handles reconnects;
// stopBrokerPresence tears it down.

import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { AgentxosApiClient, DEFAULT_ACCOUNT_API_URL } from "../vendor/index.js";
import { AgentxosAccountManager } from "./account-manager.js";
import { getOrCreateDeviceIdentity, rawPublicKey, signWithIdentity } from "./identity.js";
import { createSignalAuthenticator, type SignalAuthenticator } from "../signal-auth.js";
import { loadAccountState, saveAccountState, updateAccountState, clearAccountState, type AccountState } from "./storage.js";
import { renderQrDataUrl } from "./qr-render.js";
import { transportMode } from "../config.js";
import { startBrokerPresence, type BrokerPresence } from "../broker-presence.js";
import { startBrokerVoicePresence } from "../broker-voice-presence.js";
import { startSessionRenewal, type SessionRenewal } from "./session-renewal.js";
import { createLogger } from "../../logger.js";
import { isLocalOnlyMode } from "../../local-only-policy.js";

const logger = createLogger("broker-transport.account");

/** Default production broker (overridable via LAX_BROKER_URL). */
const DEFAULT_BROKER_URL = "wss://broker.agentxos.ai";

let manager: AgentxosAccountManager | null = null;
let presence: BrokerPresence | null = null;
/** The phone id the running presence was started for — a re-pair that adopts a
 *  DIFFERENT phone must restart presence, or we'd keep dialing the old target. */
let presencePhoneId: string | null = null;
/** A SECOND presence in the voice rendezvous (channel=voice), so the phone can start a
 *  voice session on demand without touching the screen/chat peer. */
let voicePresence: BrokerPresence | null = null;
/** Renews the session token while presence runs, so the desktop never signs itself out. */
let renewal: SessionRenewal | null = null;

function accountApiUrl(): string {
  return process.env.LAX_ACCOUNT_API_URL?.trim() || DEFAULT_ACCOUNT_API_URL;
}
function brokerWsUrl(): string {
  return process.env.LAX_BROKER_URL?.trim() || DEFAULT_BROKER_URL;
}

/** The desktop's single account manager, built from the real adapters on first use. */
export function getAccountManager(): AgentxosAccountManager {
  if (isLocalOnlyMode()) throw new Error("Account access is blocked by strict local-only mode.");
  if (manager) return manager;
  manager = new AgentxosAccountManager({
    api: new AgentxosApiClient(accountApiUrl()),
    identity: getOrCreateDeviceIdentity,
    deviceLabel: hostname() || "Desktop",
    loadState: loadAccountState,
    saveState: saveAccountState,
    updateState: updateAccountState,
    clearState: clearAccountState,
    renderQr: renderQrDataUrl,
    rawPublicKey: () => rawPublicKey(getOrCreateDeviceIdentity()),
    newPairingSecret: () => randomBytes(32).toString("base64url"),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    // When a pairing is established, activate broker presence immediately (no restart).
    onPaired: (state) => maybeStartBrokerPresence(state),
    onUnpaired: stopBrokerPresence,
  });
  return manager;
}

/**
 * Start the desktop's broker presence IF eligible — signed in AND paired.
 * Idempotent (won't double-start). Called at server startup (for an
 * already-paired install) and from the manager's onPaired hook (right after pairing).
 */
export function maybeStartBrokerPresence(state: AccountState | null = loadAccountState()): void {
  if (isLocalOnlyMode()) return;
  if (transportMode() !== "broker") return; // broker is the only transport
  if (!state || !state.pairedPhoneId) return; // need a session + a pairing
  if (presence) {
    if (presencePhoneId === state.pairedPhoneId) return; // already running for this phone
    stopBrokerPresence(); // re-pair adopted a DIFFERENT phone — re-target the rendezvous
  }
  logger.info(`[broker-transport] activating desktop presence (device ${state.deviceId} ↔ phone ${state.pairedPhoneId})`);
  const config = {
    brokerWsUrl: brokerWsUrl(),
    deviceId: state.deviceId,
    pairedPhoneId: state.pairedPhoneId,
    // Read the token fresh each (re)dial so a re-login is picked up.
    getToken: () => loadAccountState()?.sessionToken ?? "",
    onAuthError: handleBrokerAuthError,
    signalAuth: productionSignalAuth(),
  };
  presence = startBrokerPresence(config);
  presencePhoneId = state.pairedPhoneId;
  // A second presence for the on-demand voice room (channel=voice). Same gating + token.
  voicePresence = startBrokerVoicePresence(config);
  const api = new AgentxosApiClient(accountApiUrl());
  renewal = startSessionRenewal({
    loadState: loadAccountState,
    updateState: updateAccountState,
    refresh: (token, deviceId) => api.refreshSession(token, deviceId),
    now: () => Date.now(),
    onRefused: handleBrokerAuthError,
    log: (message) => logger.warn(message),
  });
}

/** Device-key signaling over this desktop's own identity and account file. A refused
 *  answer goes on the account page, the same place a refused session does. */
function productionSignalAuth(): SignalAuthenticator {
  const identity = getOrCreateDeviceIdentity();
  return createSignalAuthenticator({
    loadState: loadAccountState,
    updateState: updateAccountState,
    sign: (message) => signWithIdentity(identity, message),
    onRefused: (message) => {
      try {
        getAccountManager().flagSessionInvalid(message);
      } catch {
        // Strict local-only mode refuses the manager; presence can't run there anyway.
      }
    },
  });
}

/** A presence dialer hit a terminal broker auth refusal: stop BOTH presences and put
 *  actionable copy on the account page (which otherwise says "Connected" off local
 *  state while the token is dead — the "paired but phone can't reach the desktop"
 *  trap). A later sign-in re-arms presence via the manager's onPaired reconcile. */
function handleBrokerAuthError(code: string): void {
  logger.warn(`[broker-transport] broker refused this desktop's session (${code}) — presence stopped until re-login`);
  stopBrokerPresence();
  const message =
    code === "unauthorized"
      ? "Your agentxos session expired. Sign out, then sign in again to reconnect your phone."
      : code === "not_paired"
        ? "This desktop's pairing was revoked. Show a pairing QR and scan it with your phone."
        : `Your agentxos access is inactive (${code}). Check your account, then sign in again.`;
  try {
    getAccountManager().flagSessionInvalid(message);
  } catch {
    // Strict local-only mode refuses the manager; presence can't run there anyway.
  }
}

/** Stop broker presence (shutdown / sign-out). Idempotent. */
export function stopBrokerPresence(): void {
  presence?.stop();
  presence = null;
  presencePhoneId = null;
  voicePresence?.stop();
  voicePresence = null;
  renewal?.stop();
  renewal = null;
}
