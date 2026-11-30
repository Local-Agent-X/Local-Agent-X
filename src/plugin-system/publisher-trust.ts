import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";

export type TrustLevel = "unsigned" | "hash-verified" | "signed";

export interface TrustedPublisher {
  name: string;
  publicKey?: string;
  publicKeys?: Record<string, string>;
}

export interface TrustedPublishersFile {
  [publisherId: string]: TrustedPublisher;
}

/**
 * What the operator withdrew trust from, kept in trusted-publishers.json under
 * the reserved `"revoked"` key (which is therefore never a publisher id):
 * `keyIds` as `"<publisher>:<keyId>"` (a named key from `publicKeys`), or
 * `"<publisher>:*"` for every key of that publisher, the legacy single
 * `publicKey` (which has no key id to name) included; and `entryHashes` as
 * the sha256 of a plugin entry file. A revoked key verifies nothing, and a
 * revoked plugin is refused even when signed or granted.
 */
export interface PublisherRevocations {
  keyIds: Set<string>;
  entryHashes: Set<string>;
}

export type PublisherSignatureVerdict =
  | { status: "valid"; publisher: TrustedPublisher; keyId: string | null }
  | { status: "unknown-publisher" }
  | { status: "unknown-key"; publisher: TrustedPublisher }
  | { status: "revoked-key"; publisher: TrustedPublisher; keyId: string }
  | { status: "invalid"; publisher: TrustedPublisher; keyId: string | null };

const trustedPublishersPath = (): string => join(getLaxDir(), "trusted-publishers.json");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const REVOKED_FIELD = "revoked";

function readTrustFile(): Record<string, unknown> {
  if (!existsSync(trustedPublishersPath())) return {};
  const parsed: unknown = JSON.parse(readFileSync(trustedPublishersPath(), "utf-8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("trusted-publishers.json is not an object");
  return parsed as Record<string, unknown>;
}

export function readTrustedPublishers(): TrustedPublishersFile {
  try {
    const { [REVOKED_FIELD]: _revoked, ...publishers } = readTrustFile();
    return publishers as TrustedPublishersFile;
  } catch {
    return {};
  }
}

/**
 * The revocation list. Unlike the publisher map, an unreadable file or a
 * malformed `revoked` block throws: a list nobody can read must not let a
 * revoked plugin through.
 */
export function readRevocations(): PublisherRevocations {
  let revoked: unknown;
  try { revoked = readTrustFile()[REVOKED_FIELD] ?? {}; }
  catch { throw new Error("Plugin revocation list is unreadable (trusted-publishers.json)"); }
  if (!revoked || typeof revoked !== "object" || Array.isArray(revoked)) {
    throw new Error("Plugin revocation list is unreadable (revoked must be an object)");
  }
  const list = (field: "keyIds" | "entryHashes"): string[] => {
    const value = (revoked as Record<string, unknown>)[field] ?? [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new Error(`Plugin revocation list is unreadable (revoked.${field} must be a list of strings)`);
    }
    return value as string[];
  };
  return { keyIds: new Set(list("keyIds")), entryHashes: new Set(list("entryHashes").map((hash) => hash.toLowerCase())) };
}

/** How a revocation names every key of a publisher, the legacy unnamed one included. */
const ALL_KEYS = "*";

/**
 * Whether the key `keyId` of `publisherId` (null: the legacy single
 * `publicKey`) is revoked, by name or by `"<publisher>:*"`. An unreadable
 * revocation list counts every key as revoked.
 */
function isKeyRevoked(publisherId: string, keyId: string | null): boolean {
  try {
    const { keyIds } = readRevocations();
    return keyIds.has(`${publisherId}:${ALL_KEYS}`) || (keyId !== null && keyIds.has(`${publisherId}:${keyId}`));
  } catch { return true; }
}

function verifyEd25519(data: Buffer, signatureHex: string, publicKeyHex: string): boolean {
  try {
    const signature = Buffer.from(signatureHex, "hex");
    const rawKey = Buffer.from(publicKeyHex, "hex");
    if (rawKey.length !== 32) return false;
    const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, rawKey]);
    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
    return cryptoVerify(null, data, keyObject, signature);
  } catch {
    return false;
  }
}

export function verifyPublisherSignature(
  publisherId: string,
  data: Buffer,
  signatureHex: string,
  keyId?: string,
): PublisherSignatureVerdict {
  const publisher = readTrustedPublishers()[publisherId];
  if (!publisher) return { status: "unknown-publisher" };

  let publicKey: string | undefined;
  let resolvedKeyId: string | null = null;
  if (keyId) {
    publicKey = publisher.publicKeys?.[keyId];
    resolvedKeyId = keyId;
    if (!publicKey) return { status: "unknown-key", publisher };
  } else if (publisher.publicKey) {
    publicKey = publisher.publicKey;
  } else {
    const keys = Object.entries(publisher.publicKeys ?? {});
    if (keys.length !== 1) return { status: "unknown-key", publisher };
    [resolvedKeyId, publicKey] = keys[0];
  }
  if (isKeyRevoked(publisherId, resolvedKeyId)) return { status: "revoked-key", publisher, keyId: resolvedKeyId ?? ALL_KEYS };

  return verifyEd25519(data, signatureHex, publicKey)
    ? { status: "valid", publisher, keyId: resolvedKeyId }
    : { status: "invalid", publisher, keyId: resolvedKeyId };
}
