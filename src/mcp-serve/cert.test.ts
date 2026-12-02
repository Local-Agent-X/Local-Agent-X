// This machine's serving certificate: one Node's own X.509 parser reads, whose
// key is its key and whose signature is its own; back-dated so a caller whose
// clock is behind still finds it valid; kept across starts and made again when
// the kept pair is broken; and its key file refused to every agent read and
// write, by its name, wherever the data dir is.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APP_AT_REST_SECRET_BASENAMES } from "../security/secrets/known-secrets.js";
import { evaluateFileAccess } from "../security/layer/file-access.js";
import { isAppAtRestSecretUnderLax, isLaxControlFile } from "../security/layer/lax-control-files.js";
import { certificatePin, makeServeCertificate, SERVE_CERT_BACKDATE_MS, SERVE_KEY_BASENAME, serveCertificate } from "./cert.js";

const DAY_MS = 86_400_000;
const prevDataDir = process.env.LAX_DATA_DIR;
let dir: string;
let workspace: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-serve-cert-"));
  workspace = mkdtempSync(join(tmpdir(), "lax-serve-cert-ws-"));
  process.env.LAX_DATA_DIR = dir;
});
afterEach(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

const keyPath = () => join(dir, "tls", SERVE_KEY_BASENAME);
const certPath = () => join(dir, "tls", "mcp-serve-cert.pem");

describe("the certificate", () => {
  it("parses as X.509, holds the key it was made with, and is signed by it", () => {
    const made = makeServeCertificate();
    const x509 = new X509Certificate(made.cert);
    expect(x509.checkPrivateKey(createPrivateKey(made.key))).toBe(true);
    expect(x509.verify(x509.publicKey)).toBe(true);
    expect(x509.checkIssued(x509)).toBe(true);
    expect(x509.subject).toBe("CN=Local Agent X");
    expect(x509.publicKey.asymmetricKeyType).toBe("ec");
    expect(made.pin).toBe(x509.fingerprint256);
    expect(made.pin).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    expect(certificatePin(x509.raw)).toBe(made.pin);
  });

  it("is valid from two days back, so a caller whose clock runs a day behind is inside its window, and for years ahead", () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    const x509 = new X509Certificate(makeServeCertificate(now).cert);
    expect(Date.parse(x509.validFrom)).toBe(now - SERVE_CERT_BACKDATE_MS);
    expect(Date.parse(x509.validFrom)).toBeLessThan(now - DAY_MS);
    expect(Date.parse(x509.validTo)).toBeGreaterThan(now + 19 * 365 * DAY_MS);
  });

  it("writes an end past 2049 as a GeneralizedTime that parses to the same instant", () => {
    const now = Date.UTC(2040, 0, 15, 8, 30, 0);
    const x509 = new X509Certificate(makeServeCertificate(now).cert);
    expect(new Date(x509.validTo).getUTCFullYear()).toBe(2060);
    expect(Date.parse(x509.validFrom)).toBe(now - SERVE_CERT_BACKDATE_MS);
  });

  it("is a new key and pin every time one is made", () => {
    const a = makeServeCertificate();
    const b = makeServeCertificate();
    expect(a.pin).not.toBe(b.pin);
    expect(a.key).not.toBe(b.key);
  });
});

describe("the kept pair", () => {
  it("is made once and kept: a later start serves the same pin", () => {
    const first = serveCertificate(dir);
    expect(readFileSync(keyPath(), "utf-8")).toBe(first.key);
    expect(serveCertificate(dir)).toEqual(first);
  });

  it("is readable by this user only where the OS has modes", () => {
    serveCertificate(dir);
    if (process.platform === "win32") return;
    expect(statSync(keyPath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "tls")).mode & 0o777).toBe(0o700);
  });

  it("is made again when the key is not the certificate's, a file does not parse, or one is missing", () => {
    const first = serveCertificate(dir);
    writeFileSync(keyPath(), makeServeCertificate().key);
    const second = serveCertificate(dir);
    expect(second.pin).not.toBe(first.pin);
    writeFileSync(certPath(), "not a certificate");
    const third = serveCertificate(dir);
    expect(third.pin).not.toBe(second.pin);
    rmSync(keyPath());
    expect(serveCertificate(dir).pin).not.toBe(third.pin);
  });

  it("is made again when the kept one nears its end", () => {
    const first = serveCertificate(dir);
    const nearEnd = Date.parse(new X509Certificate(first.cert).validTo) - 10 * DAY_MS;
    expect(serveCertificate(dir, nearEnd).pin).not.toBe(first.pin);
  });
});

describe("the key file and the agent", () => {
  it("is enrolled with the app's own at-rest secrets", () => {
    expect(APP_AT_REST_SECRET_BASENAMES.has(SERVE_KEY_BASENAME)).toBe(true);
    expect(isAppAtRestSecretUnderLax(keyPath())).toBe(true);
  });

  it("is refused to an agent read, in every file access mode", () => {
    serveCertificate(dir);
    for (const mode of ["unrestricted", "common", "workspace"] as const) {
      const decision = evaluateFileAccess(workspace, mode, () => true, "read", keyPath());
      expect(decision.allowed, mode).toBe(false);
    }
  });

  it("is refused to an agent write, and so is the certificate beside it", () => {
    serveCertificate(dir);
    expect(evaluateFileAccess(workspace, "unrestricted", () => true, "write", keyPath()).allowed).toBe(false);
    expect(isLaxControlFile(certPath())).toBe(true);
    expect(isLaxControlFile(keyPath())).toBe(true);
  });
});
