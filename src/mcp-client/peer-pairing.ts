// Pairing this machine with another Agent X, the calling side. The owner opens
// a pairing window on the other machine, then gives its name or address here
// (Settings, owner-only). This side commits to a nonce, hears the other's,
// reveals its own (peer-pairing-exchange.ts), and shows the code both screens
// share (mcp-serve/pairing-code.ts). Only after this machine's owner confirms
// that the codes match does it ask for the token, which the other machine
// hands out once its owner clicked Allow there. Then:
//   - the token goes into the vault under a name the app keeps for itself
//     (peerTokenSecretName, an app-held name: no tool or route that takes a
//     name the model chose can read, send or write it), never into mcp.json
//     and never into a log or an answer. The name is derived from the entry's
//     name and the certificate pin together, so the token is found only for an
//     entry naming that pin (pairedPeerToken): an entry of the same name with
//     another pin is never sent it;
//   - the MCP entry is written through the config owner (MCPManager.addServer)
//     with `peer` and the certificate pin (`tlsPin`), which the transport
//     reaches the machine with, sending the token only over a connection
//     showing that pin (remote-transport-base.ts, canonicalFetch's
//     pinnedOrigin).
// The machine's address may change (a new DHCP lease): the owner gives the
// new one in Settings (movePairedMachine), and the pin still proves it is the
// same machine, so nothing is paired again. A new certificate is a new pin:
// that machine is paired again.
// Forgetting the machine removes both. Attempts are held in memory: at most
// MAX_UNDER_WAY at once and one per entry name, so a second start under a name
// never overwrites the first one's entry.
import { createHash, randomBytes } from "node:crypto";
import { getSecretsStoreSingleton } from "../secrets.js";
import { createLogger } from "../logger.js";
import { pairingCode, pairingCommitment, PAIRING_NONCE_BYTES, isPairingNonce } from "../mcp-serve/pairing-code.js";
import { parseRemoteMcpServer } from "./remote-config.js";
import { isMcpServerName, type MCPRemoteTransportKind, type MCPServerConfig } from "./types.js";
import { forgetPinnedOrigin } from "../tools/web-egress-pinned-origin.js";
import { CertificateChanged, PairingRefused, postPairMessage, resolvePairTarget, type PairTarget } from "./peer-pairing-exchange.js";

const logger = createLogger("mcp-client.peer-pairing");

/** How long an attempt has, from its start, for both owners to answer. */
export const PEER_PAIRING_DEADLINE_MS = 3 * 60_000;
const CLAIM_EVERY_MS = 1_500;
/** A token as sent: one header-safe word, no longer than the serving side accepts. */
const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;
/** Attempts under way at once; past it a new one is refused until one ends. */
const MAX_UNDER_WAY = 4;
/** Finished attempts kept so Settings can show how they ended; the oldest go first. */
const MAX_FINISHED_KEPT = 4;
/** The words for a token the other machine handed out after this machine's owner cancelled. */
const CANCELLED_AFTER_ALLOW =
  "Cancelled on this machine after the other machine's owner allowed it. The other machine now lists this one as a caller with no key; remove it there.";

/** The vault name the token for entry `serverName`, paired with the certificate `pin`, is kept under: app-held (secrets.ts APP_HELD_SECRET_SHAPES). */
export function peerTokenSecretName(serverName: string, pin: string): string {
  return `LAX_PEER_${createHash("sha256").update(`${serverName}\n${pin.toUpperCase()}`, "utf-8").digest("hex").slice(0, 16).toUpperCase()}`;
}

/**
 * The token the machine paired as `serverName` with certificate `pin` issued
 * this one, or undefined: the transport's only way to it, which sends it only
 * over a connection showing that pin.
 */
export function pairedPeerToken(serverName: string, pin: string): string | undefined {
  return getSecretsStoreSingleton()?.appHeldVault().get(peerTokenSecretName(serverName, pin));
}

/** What pairing needs of the MCP config owner (MCPManager). */
export interface PeerEntryStore {
  getServers(): Array<{ name: string; kind: string; disabled?: boolean; transport?: MCPRemoteTransportKind; peer?: { tlsPin: string } }>;
  addServer(name: string, config: MCPServerConfig): void;
  removeServer(name: string): void;
  reload(): Promise<unknown>;
}

export type PeerPairingState = "confirm" | "waiting" | "paired" | "failed";

/** An attempt as Settings shows it. Never a nonce, the attempt id or the token. */
export interface PeerPairingView { id: string; serverName: string; url: string; pin: string; code: string; state: PeerPairingState; error?: string; deadline: number }

interface Attempt extends PeerPairingView { target: PairTarget; attempt: string }

const attempts = new Map<string, Attempt>();
/** Entry names whose attempt is between its start and its first answer. */
const starting = new Set<string>();

function view(a: Attempt): PeerPairingView {
  const { target: _t, attempt: _a, ...shown } = a;
  return shown;
}

/** Whether `a` is still under way: waiting for this machine's owner, or claiming. */
function underWay(a: Attempt): boolean {
  return a.state === "confirm" || a.state === "waiting";
}

/** Ends attempts whose owner never confirmed in time, and drops the oldest finished ones past the keep. */
function tidy(): void {
  const now = Date.now();
  for (const a of attempts.values()) if (a.state === "confirm" && now >= a.deadline) Object.assign(a, { state: "failed", error: "Nobody confirmed the code in time." });
  const finished = [...attempts.values()].filter((a) => !underWay(a));
  for (const a of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_KEPT))) attempts.delete(a.id);
}

/** Every attempt this process holds, newest last. */
export function peerPairings(): PeerPairingView[] {
  tidy();
  return [...attempts.values()].map(view);
}

/** Why an attempt under `serverName` cannot start now, or null. */
function startRefusal(serverName: string, store: PeerEntryStore): { status: number; error: string } | null {
  if (!isMcpServerName(serverName)) return { status: 400, error: "Name the other machine with 1-64 letters, digits, _ or -" };
  if (store.getServers().some((s) => s.name === serverName)) return { status: 409, error: `A server named "${serverName}" already exists` };
  tidy();
  const open = [...attempts.values()].filter(underWay);
  if (starting.has(serverName) || open.some((a) => a.serverName === serverName)) return { status: 409, error: `A pairing under the name "${serverName}" is already under way` };
  if (open.length + starting.size >= MAX_UNDER_WAY) return { status: 429, error: "Too many pairings are under way; finish or cancel one first" };
  return null;
}

export interface StartPeerPairing { address: string; serverName: string; myName: string }

/**
 * Commit and reveal with the machine at `address`; the code to compare, or
 * why it could not start (the other machine has no window open, it is not on
 * the home network, the name is taken).
 */
export async function startPeerPairing(input: StartPeerPairing, store: PeerEntryStore): Promise<{ pairing: PeerPairingView } | { status: number; error: string }> {
  const refused = startRefusal(input.serverName, store);
  if (refused) return refused;
  starting.add(input.serverName);
  try {
    const target = await resolvePairTarget(input.address);
    const nonce = randomBytes(PAIRING_NONCE_BYTES).toString("base64url");
    const committed = await postPairMessage(target, { step: "commit", commitment: pairingCommitment(nonce), name: input.myName });
    if (committed.status === 404) return { status: 409, error: "That machine has no pairing window open. Open one in its Settings, then try again within two minutes." };
    const { attempt, nonce: served } = committed.body;
    if (committed.status !== 200 || typeof attempt !== "string" || !isPairingNonce(served)) return { status: 502, error: "That machine did not answer as an Agent X pairing" };
    const revealed = await postPairMessage(target, { step: "reveal", attempt, nonce }, committed.pin);
    if (revealed.status !== 200) return { status: 502, error: "The pairing failed. Open a new pairing window on the other machine and try again." };
    const a: Attempt = {
      id: randomBytes(12).toString("base64url"), serverName: input.serverName, url: target.url, pin: committed.pin,
      code: pairingCode(nonce, served, committed.pin), state: "confirm", deadline: Date.now() + PEER_PAIRING_DEADLINE_MS, target, attempt,
    };
    attempts.set(a.id, a);
    return { pairing: view(a) };
  } catch (e) {
    if (e instanceof PairingRefused) return { status: 409, error: e.message };
    throw e;
  } finally {
    starting.delete(input.serverName);
  }
}

/** Keeps the token, then writes the entry, so an entry never names a token that was not kept. */
async function keepPairing(a: Attempt, token: string, store: PeerEntryStore): Promise<void> {
  const vault = getSecretsStoreSingleton()?.appHeldVault();
  if (!vault) throw new Error("The vault is not open");
  const parsed = parseRemoteMcpServer({ url: a.url, peer: true, tlsPin: a.pin }, "operator");
  if ("error" in parsed) throw new Error(parsed.error);
  vault.set(peerTokenSecretName(a.serverName, a.pin), token, { service: `Agent X paired as ${a.serverName}` });
  store.addServer(a.serverName, parsed.config);
  await store.reload();
}

/** One claim; the next state, or null to ask again (or, once cancelled, to keep the cancel). */
async function claimOnce(a: Attempt, store: PeerEntryStore): Promise<{ state: "paired" } | { state: "failed"; error: string } | null> {
  let reply;
  try {
    reply = await postPairMessage(a.target, { step: "claim", attempt: a.attempt }, a.pin);
  } catch (e) {
    if (e instanceof CertificateChanged && a.state === "waiting") return { state: "failed", error: e.message };
    return null;
  }
  // Cancelled while the claim was out: nothing is kept, and a token handed out anyway is dropped here.
  if (a.state !== "waiting") return reply.body.status === "allowed" ? { state: "failed", error: CANCELLED_AFTER_ALLOW } : null;
  if (reply.status === 404) return { state: "failed", error: "The pairing window on the other machine closed. Start again from a new one." };
  const status = reply.body.status;
  if (status === "denied") return { state: "failed", error: "The other machine's owner declined." };
  if (status !== "allowed") return null;
  const token = reply.body.token;
  if (typeof token !== "string" || !TOKEN_RE.test(token)) return { state: "failed", error: "The other machine did not send a usable key" };
  await keepPairing(a, token, store);
  return { state: "paired" };
}

/**
 * This machine's owner says the codes match: ask the other machine for the
 * token until its owner answers or the attempt runs out. `settled` is told
 * once it is paired or failed.
 */
export function confirmPeerPairing(id: string, store: PeerEntryStore, settled: (pairing: PeerPairingView) => void, claimEveryMs = CLAIM_EVERY_MS): PeerPairingView | null {
  const a = attempts.get(id);
  if (!a || a.state !== "confirm" || Date.now() >= a.deadline) return null;
  a.state = "waiting";
  void (async () => {
    while (a.state === "waiting") {
      if (Date.now() >= a.deadline) { Object.assign(a, { state: "failed", error: "The other machine's owner did not answer in time." }); break; }
      const next = await claimOnce(a, store).catch((e: Error) => ({ state: "failed" as const, error: `Paired, but this machine could not keep it: ${e.message}` }));
      if (next) { Object.assign(a, next); break; }
      await new Promise((r) => setTimeout(r, claimEveryMs));
    }
    if (a.state === "failed") logger.info(`[peer-pairing] pairing with ${a.serverName} did not finish: ${a.error}`);
    settled(view(a));
  })();
  return view(a);
}

/** Stops an attempt this machine started. False when there was none still open. */
export function cancelPeerPairing(id: string): boolean {
  const a = attempts.get(id);
  if (!a || (a.state !== "confirm" && a.state !== "waiting")) return false;
  Object.assign(a, { state: "failed", error: "Cancelled on this machine." });
  return true;
}

/**
 * Forgets a paired machine on this side: its entry and its token go. The
 * other machine keeps listing this one until its owner removes it there, but
 * no token for it is left here. False when `serverName` is no paired machine.
 */
export async function forgetPairedMachine(serverName: string, store: PeerEntryStore): Promise<boolean> {
  const pin = pairedRow(serverName, store)?.peer?.tlsPin;
  if (!pin) return false;
  store.removeServer(serverName);
  forgetPeerToken(serverName, pin);
  await store.reload();
  return true;
}

/** Drops the token kept for entry `serverName` paired with `pin`, if any (the entry was removed another way), and closes the connections kept to that machine. */
export function forgetPeerToken(serverName: string, pin: string): void {
  getSecretsStoreSingleton()?.appHeldVault().delete(peerTokenSecretName(serverName, pin));
  forgetPinnedOrigin(pin);
}

function pairedRow(serverName: string, store: PeerEntryStore): ReturnType<PeerEntryStore["getServers"]>[number] | undefined {
  return store.getServers().find((s) => s.name === serverName && s.kind === "remote" && s.peer);
}

/**
 * The paired machine `serverName` is now at `address` (its owner typed it in
 * Settings, as at pairing: this computer or the home network only). Its pin
 * and its token stay: the pin still proves it is that machine, and a machine
 * at the new address showing another certificate is refused before anything
 * is sent to it, with words that say to pair again. Its entry is rewritten
 * with the new address and reconnected, keeping what the owner set on it:
 * turned off stays off, and its transport stays.
 */
export async function movePairedMachine(serverName: string, address: string, store: PeerEntryStore): Promise<{ url: string } | { status: number; error: string }> {
  const row = pairedRow(serverName, store);
  const pin = row?.peer?.tlsPin;
  if (!row || !pin) return { status: 404, error: `No paired Agent X is named "${serverName}"` };
  let target: PairTarget;
  try {
    target = await resolvePairTarget(address);
  } catch (e) {
    if (e instanceof PairingRefused) return { status: 400, error: e.message };
    throw e;
  }
  const parsed = parseRemoteMcpServer({ url: target.url, peer: true, tlsPin: pin, ...(row.transport ? { transport: row.transport } : {}) }, "operator");
  if ("error" in parsed) return { status: 400, error: parsed.error };
  store.addServer(serverName, { ...parsed.config, disabled: row.disabled === true });
  await store.reload();
  return { url: parsed.config.url };
}
