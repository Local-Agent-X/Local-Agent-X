// This machine's identity to the other machines it serves over the home
// network: a self-signed certificate and its private key, made once with
// node:crypto and kept in `<lax data dir>/tls/`, which never syncs
// (sync/constants.ts) and no agent file tool writes (security/layer/
// lax-data-catalog.ts, "blocked"). The key file is refused to every agent read
// too: its name is enrolled with the app's own at-rest secrets
// (security/secrets/known-secrets.ts APP_AT_REST_SECRET_BASENAMES), and it is
// never logged or sent anywhere.
//
// Trust is the pin, not a certificate authority: the other machine checks
// that the SHA-256 of the certificate it is shown is the one it paired with.
// So the certificate is long-lived, names no host (a DHCP address change
// needs nothing), and is back-dated two days, so a caller whose clock runs a
// day behind still finds it inside its validity window.
//
// No dependency makes certificates, so the little DER it takes is encoded
// here: an X.509 v1 certificate (no extensions), ECDSA P-256 with SHA-256.
import { createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";

/** The key file's name; enrolled in APP_AT_REST_SECRET_BASENAMES, which refuses it to every agent read and write. */
export const SERVE_KEY_BASENAME = "mcp-serve-key.pem";
const SERVE_CERT_BASENAME = "mcp-serve-cert.pem";
/** The name the certificate carries. Nothing checks it: the pin is the trust. */
const SUBJECT = "Local Agent X";
const DAY_MS = 86_400_000;
/** How far back the validity window starts, for a caller whose clock is behind. */
export const SERVE_CERT_BACKDATE_MS = 2 * DAY_MS;
const VALID_YEARS = 20;
/** A kept certificate this close to its end is made again (the pin changes, so peers pair again). */
const RENEW_BEFORE_MS = 30 * DAY_MS;

export interface ServeCertificate {
  /** PKCS#8 PEM. Handed to the TLS server only; never logged or sent. */
  key: string;
  /** The certificate, PEM. */
  cert: string;
  /** SHA-256 of the certificate's DER, as colon-separated hex: what pairing shows and a caller compares. */
  pin: string;
}

// ── DER ──

function der(tag: number, body: Buffer): Buffer {
  const n = body.length;
  const length = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : n < 0x10000 ? Buffer.from([0x82, n >> 8, n & 0xff]) : null;
  if (!length) throw new Error("DER value too long");
  return Buffer.concat([Buffer.from([tag]), length, body]);
}

const sequence = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts));

function objectId(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const bytes = [40 * a + b];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let v = arc >>> 7; v > 0; v >>>= 7) groups.unshift((v & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

/** UTCTime through 2049, GeneralizedTime after, to the second (RFC 5280 4.1.2.5). */
function time(at: Date): Buffer {
  const iso = at.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z";
  const year = at.getUTCFullYear();
  return year >= 1950 && year < 2050 ? der(0x17, Buffer.from(iso.slice(2), "ascii")) : der(0x18, Buffer.from(iso, "ascii"));
}

/** A positive serial of 16 random bytes, minimally encoded. */
function serial(): Buffer {
  const bytes = randomBytes(16);
  bytes[0] = (bytes[0] & 0x3f) | 0x40;
  return der(0x02, bytes);
}

const ECDSA_WITH_SHA256 = sequence(objectId("1.2.840.10045.4.3.2"));
const NAME = sequence(der(0x31, sequence(objectId("2.5.4.3"), der(0x0c, Buffer.from(SUBJECT, "utf-8")))));

// ── The certificate ──

function pemOf(label: string, body: Buffer): string {
  return `-----BEGIN ${label}-----\n${body.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

/** The SHA-256 pin of a certificate (PEM or DER), in the form a TLS socket reports it (`fingerprint256`). */
export function certificatePin(cert: string | Buffer): string {
  return new X509Certificate(cert).fingerprint256;
}

/** A new key and self-signed certificate, valid from `now` less the back-date for VALID_YEARS. */
export function makeServeCertificate(now: number = Date.now()): ServeCertificate {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const notBefore = new Date(now - SERVE_CERT_BACKDATE_MS);
  const notAfter = new Date(notBefore);
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + VALID_YEARS);
  const tbs = sequence(serial(), ECDSA_WITH_SHA256, NAME, sequence(time(notBefore), time(notAfter)), NAME, publicKey.export({ type: "spki", format: "der" }));
  const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const certDer = sequence(tbs, ECDSA_WITH_SHA256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }) as string, cert: pemOf("CERTIFICATE", certDer), pin: certificatePin(certDer) };
}

/** The kept pair, when both files parse, the key is the certificate's, and it is not near its end. */
function keptCertificate(keyPath: string, certPath: string, now: number): ServeCertificate | null {
  if (!existsSync(keyPath) || !existsSync(certPath)) return null;
  try {
    const key = readFileSync(keyPath, "utf-8");
    const cert = readFileSync(certPath, "utf-8");
    const x509 = new X509Certificate(cert);
    if (!x509.checkPrivateKey(createPrivateKey(key))) return null;
    if (Date.parse(x509.validTo) - now < RENEW_BEFORE_MS) return null;
    return { key, cert, pin: x509.fingerprint256 };
  } catch {
    return null;
  }
}

/** Writes a file readable by this user only (where the OS has modes): any old one is removed first, and the new one is created exclusively, so nothing planted there is written through. */
function writePrivate(path: string, text: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, text, { mode: 0o600, flag: "wx" });
}

/**
 * This machine's serving certificate: the kept one, or a new one made and
 * kept when there is none, it does not parse, its key does not match, or it
 * nears its end. A new certificate is a new pin, so the machines paired with
 * this one pair again.
 */
export function serveCertificate(dataDir: string = getLaxDir(), now: number = Date.now()): ServeCertificate {
  const dir = join(dataDir, "tls");
  const keyPath = join(dir, SERVE_KEY_BASENAME);
  const certPath = join(dir, SERVE_CERT_BASENAME);
  const kept = keptCertificate(keyPath, certPath, now);
  if (kept) return kept;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const made = makeServeCertificate(now);
  writePrivate(keyPath, made.key);
  writePrivate(certPath, made.cert);
  return made;
}
