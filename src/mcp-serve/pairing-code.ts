// The short code both screens show when two Agent X machines pair, and the
// commitment the calling machine sends first. One derivation for both sides:
// this machine's (pairing.ts) and the caller's (mcp-client/peer-pairing.ts).
//
// Commit, then reveal: the caller sends the hash of its nonce, this machine
// answers with its own nonce, then the caller reveals its nonce. Neither side
// can choose its nonce after seeing the other's, so someone in the middle,
// running one exchange with each side, gets the same code on both screens
// only by a one-in-a-million guess, and a pairing window takes one attempt.
// The code also covers this machine's certificate pin as the caller saw it:
// a swapped certificate gives the two screens different codes.
import { createHash, timingSafeEqual } from "node:crypto";

/** Random bytes in each side's nonce. */
export const PAIRING_NONCE_BYTES = 32;
/** A nonce as sent: base64url of PAIRING_NONCE_BYTES bytes, no padding. */
const NONCE_RE = /^[A-Za-z0-9_-]{43}$/;
/** A commitment as sent: SHA-256 hex. */
const COMMITMENT_RE = /^[0-9a-f]{64}$/;

export function isPairingNonce(value: unknown): value is string {
  return typeof value === "string" && NONCE_RE.test(value);
}

export function isPairingCommitment(value: unknown): value is string {
  return typeof value === "string" && COMMITMENT_RE.test(value);
}

/** What the caller sends first: the hash of its nonce, under a label of its own so it is no other hash. */
export function pairingCommitment(nonce: string): string {
  return createHash("sha256").update(`lax-pair-commit-v1\n${nonce}`, "utf-8").digest("hex");
}

/** Whether a revealed nonce is the one the commitment was made to. */
export function commitmentMatches(commitment: string, nonce: string): boolean {
  if (!isPairingCommitment(commitment) || !isPairingNonce(nonce)) return false;
  return timingSafeEqual(Buffer.from(commitment, "hex"), Buffer.from(pairingCommitment(nonce), "hex"));
}

/**
 * The six digits both screens show ("123 456"), from the caller's nonce, this
 * machine's nonce and this machine's certificate pin (the SHA-256 fingerprint
 * a TLS socket reports as `fingerprint256`; compared in upper case).
 */
export function pairingCode(callerNonce: string, servedNonce: string, pin: string): string {
  const digest = createHash("sha256").update(`lax-pair-code-v1\n${callerNonce}\n${servedNonce}\n${pin.toUpperCase()}`, "utf-8").digest();
  const digits = (digest.readBigUInt64BE(0) % 1_000_000n).toString().padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}
