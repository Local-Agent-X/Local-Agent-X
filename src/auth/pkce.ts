/**
 * PKCE (RFC 7636), S256 only: the proof every authorization-code sign-in
 * sends so a stolen code is useless without the verifier this process holds.
 * The OpenAI, xAI and Anthropic sign-ins use it; a new OAuth sign-in imports
 * it rather than writing its own.
 */
import { createHash, randomBytes } from "node:crypto";

export interface PkcePair {
  /** Kept in memory until the token exchange; never sent to /authorize. */
  verifier: string;
  /** Sent to /authorize with `code_challenge_method=S256`. */
  challenge: string;
}

/** The S256 challenge for a verifier: base64url(sha256(verifier)), unpadded. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** A fresh verifier (32 random bytes, 43 base64url characters) and its challenge. */
export function generatePkce(): PkcePair {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: pkceChallenge(verifier) };
}
