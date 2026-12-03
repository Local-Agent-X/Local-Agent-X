import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, scryptSync } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { assertKeyRecoverySafe } from "./secrets-crypto.js";

import { createLogger } from "./logger.js";
const logger = createLogger("keychain");

/**
 * OS Keychain Integration
 *
 * Stores the secrets encryption master key in the OS credential store
 * instead of deriving it from hostname+username. This means:
 *
 * - Windows: DPAPI (Data Protection API) — tied to your Windows login
 * - macOS: Keychain — tied to your macOS login
 * - Linux: libsecret (GNOME Keyring / KWallet) — tied to your desktop session
 * - Fallback: Machine-identity derivation (hostname+username+random salt)
 *
 * The master key is 32 bytes of random data, generated once and stored
 * in the OS keychain. Even if an attacker reads all files on disk,
 * they can't get the master key without your OS login credentials.
 *
 * Fallback chain:
 * 1. Try OS keychain (DPAPI/Keychain/libsecret)
 * 2. If unavailable, fall back to file-based key with machine-identity derivation
 * 3. Log which method is being used so the user knows
 */

const SERVICE_NAME = "lax";
const ACCOUNT_NAME = "master-key";

// Basenames this module persists under the LAX data dir (file-fallback salt,
// the DPAPI-sealed master key, and the secrets vault). Exported so the
// build-time enrollment assertion (keychain.test.ts) can pin them to the
// canonical APP_AT_REST_SECRET_BASENAMES set without re-typing the strings —
// adding a new key/seed file here without enrolling it there fails CI.
export const KEYCHAIN_AT_REST_BASENAMES = ["secrets.salt", "master.dpapi", "secrets.enc"] as const;

// All child processes on Windows use CREATE_NO_WINDOW via execFileSync + windowsHide
const HIDDEN = { windowsHide: true } as const;

export type KeychainProvider = "dpapi" | "macos-keychain" | "libsecret" | "file-fallback";

interface KeychainResult {
  key: Buffer;
  provider: KeychainProvider;
}

// ═══════════════════════════════════════════════════════════════════
// Windows DPAPI
// ═══════════════════════════════════════════════════════════════════

// The master key crosses the process boundary only through the child's
// standard input and output, never as script text or a file. A script body
// is what PowerShell's ScriptBlock logging records and what AMSI (and with
// it Defender's sample submission) scans, and a temp file is readable by
// anything running as the user however its mode is set (0600 is a no-op on
// Windows). The scripts below are fixed text: the key is a pipe's bytes, and
// the sealed file's path rides an environment variable, so neither is ever
// spliced into the script. `[Console]::Out` writes straight to the pipe,
// past the PowerShell host, so a transcription policy does not capture it.
const DPAPI_PATH_ENV = "LAX_DPAPI_PATH";
const DPAPI_SCOPE = "[System.Security.Cryptography.DataProtectionScope]::CurrentUser";
const DPAPI_PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  `$sealed = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, ${DPAPI_SCOPE})`,
  `[IO.File]::WriteAllBytes($env:${DPAPI_PATH_ENV}, $sealed)`,
].join("; ");
// $ErrorActionPreference=Stop so a failed Unprotect exits non-zero (so
// execFileSync throws) instead of printing nothing that we would then parse
// as 0 bytes of "key material".
const DPAPI_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Security",
  `$sealed = [IO.File]::ReadAllBytes($env:${DPAPI_PATH_ENV})`,
  `$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, ${DPAPI_SCOPE})`,
  "[Console]::Out.Write([Convert]::ToBase64String($bytes))",
].join("; ");

function runDpapiScript(script: string, filePath: string, input?: string): string {
  return execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script,
  ], {
    encoding: "utf-8",
    timeout: 10_000,
    env: { ...process.env, [DPAPI_PATH_ENV]: filePath },
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
    ...HIDDEN,
  });
}

/**
 * Store a key using Windows DPAPI (encrypted to current user's login).
 * Exported for keychain-dpapi.test.ts only — not public API.
 */
export function dpapiStore(data: Buffer, filePath: string): void {
  runDpapiScript(DPAPI_PROTECT_SCRIPT, filePath, data.toString("base64"));
}

/**
 * Retrieve a key using Windows DPAPI.
 * Exported for keychain-dpapi.test.ts only — not public API.
 */
export function dpapiRetrieve(filePath: string): Buffer {
  return Buffer.from(runDpapiScript(DPAPI_UNPROTECT_SCRIPT, filePath).trim(), "base64");
}

// The DPAPI master key, once opened, by the sealed file it came from. It holds
// only while that file is the one it was opened from: a file replaced or
// deleted (credentials reset by hand) is opened again. Callers get a copy, so
// one that wipes its buffer cannot wipe the cache.
const dpapiKeys = new Map<string, { mtimeMs: number; size: number; key: Buffer }>();

function rememberDpapiKey(filePath: string, key: Buffer): void {
  try {
    const { mtimeMs, size } = statSync(filePath);
    dpapiKeys.set(filePath, { mtimeMs, size, key: Buffer.from(key) });
  } catch { dpapiKeys.delete(filePath); } // gone already: nothing to remember it by
}

function rememberedDpapiKey(filePath: string): Buffer | undefined {
  const hit = dpapiKeys.get(filePath);
  if (!hit) return undefined;
  let stat;
  try { stat = statSync(filePath); } catch { dpapiKeys.delete(filePath); return undefined; } // deleted: forget it
  if (stat.mtimeMs !== hit.mtimeMs || stat.size !== hit.size) { dpapiKeys.delete(filePath); return undefined; }
  return Buffer.from(hit.key);
}

/** Check if DPAPI is available (Windows only) */
function dpapiAvailable(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden",
      "-Command", "Add-Type -AssemblyName System.Security; echo ok"
    ], { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], ...HIDDEN });
    return true;
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════
// macOS Keychain
// ═══════════════════════════════════════════════════════════════════

function macKeychainStore(data: Buffer): void {
  const hex = data.toString("hex");
  // `-U` already updates the existing entry idempotently. A preceding
  // explicit delete adds a race window (process A deletes, process B
  // adds, process A adds-and-clobbers) for zero benefit when multiple
  // SecretsStore instances race on first boot.
  //
  // `-T /usr/bin/security` puts the security CLI on the entry's ACL
  // trust list. Without this, macOS keys ACL trust on the *creating
  // process's code signing identity* — so an in-place upgrade from
  // unsigned-dev to a Developer-ID-signed build (different signature)
  // re-prompts the user with "Allow / Always Allow / Deny" on the
  // first find-generic-password call. We always shell out via
  // /usr/bin/security, so trusting just the CLI is narrower than `-A`
  // (which would grant any app on the system) while still surviving
  // signature changes on app upgrade.
  execFileSync("security", [
    "add-generic-password",
    "-s", SERVICE_NAME, "-a", ACCOUNT_NAME, "-w", hex,
    "-T", "/usr/bin/security",
    "-U"
  ], { timeout: 5000 });
}

function macKeychainRetrieve(): Buffer {
  const hex = execFileSync("security", [
    "find-generic-password", "-s", SERVICE_NAME, "-a", ACCOUNT_NAME, "-w"
  ], { encoding: "utf-8", timeout: 5000 }).trim();
  return Buffer.from(hex, "hex");
}

function macKeychainAvailable(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    // Resolve the default user keychain. If macOS can't find one — no
    // default set, default pointing to a deleted file, sandboxed parent
    // process whose audit session lacks visibility into the user's
    // login keychain — a subsequent add/find-generic-password call
    // triggers the modal "Keychain Not Found / Reset To Defaults" GUI
    // dialog, blocking the boot until the user dismisses it. Pre-empt
    // that by detecting an unusable default here and falling through
    // to the file fallback silently.
    const out = execFileSync("security", ["default-keychain", "-d", "user"], {
      encoding: "utf-8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const path = out.trim().replace(/^"|"$/g, "");
    if (!path || !existsSync(path)) return false;
    return true;
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════
// Linux libsecret (GNOME Keyring / KWallet)
// ═══════════════════════════════════════════════════════════════════

function libsecretStore(data: Buffer): void {
  const hex = data.toString("hex");
  execFileSync("secret-tool", [
    "store", `--label=${SERVICE_NAME} Master Key`,
    "service", SERVICE_NAME, "account", ACCOUNT_NAME
  ], { input: hex, timeout: 5000 });
}

function libsecretRetrieve(): Buffer {
  const hex = execFileSync("secret-tool", [
    "lookup", "service", SERVICE_NAME, "account", ACCOUNT_NAME
  ], { encoding: "utf-8", timeout: 5000 }).trim();
  return Buffer.from(hex, "hex");
}

function libsecretAvailable(): boolean {
  if (process.platform !== "linux") return false;
  try {
    execFileSync("which", ["secret-tool"], { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

// ═══════════════════════════════════════════════════════════════════
// File-based fallback (machine-identity + random salt)
// ═══════════════════════════════════════════════════════════════════

// The derivation is deliberately slow (scrypt, ~256 MB) and synchronous, and
// every getOrCreateMasterKey call on this path used to pay it again: the event
// loop froze for seconds per call, long enough on a loaded CI runner to time
// out the test teardown that followed. Same identity and salt give the same
// key, so one derivation per process serves them all. Callers get a copy, so
// one that wipes its buffer cannot wipe the cache.
const derivedKeys = new Map<string, Buffer>();

function fileFallbackGetOrCreate(dataDir: string): Buffer {
  const saltPath = join(dataDir, KEYCHAIN_AT_REST_BASENAMES[0]);
  let salt: Buffer;
  if (existsSync(saltPath)) {
    salt = readFileSync(saltPath);
  } else {
    assertKeyRecoverySafe(dataDir, "file fallback", "master-key salt is missing");
    salt = randomBytes(32);
    writeFileSync(saltPath, salt, { mode: 0o600 });
  }
  // Secrets live under the "lax-secrets" identity (file-fallback path only).
  // Anyone using the file-fallback path (no DPAPI/Keychain/libsecret available)
  // and upgrading from a pre-rebrand build will need to re-import secrets —
  // their existing secrets.enc was encrypted with the old identity and won't
  // decrypt with the new one. DPAPI / macOS Keychain / libsecret users are
  // unaffected (their key is in the OS keychain, not derived from this).
  const identity = `lax-secrets::${hostname()}::${userInfo().username}`;
  const cacheKey = `${identity}\0${salt.toString("hex")}`;
  let key = derivedKeys.get(cacheKey);
  if (!key) {
    key = scryptSync(identity, salt, 32, { N: 131072, r: 8, p: 2, maxmem: 256 * 1024 * 1024 });
    derivedKeys.set(cacheKey, key);
  }
  return Buffer.from(key);
}

// ═══════════════════════════════════════════════════════════════════
// Public API
// ═══════════════════════════════════════════════════════════════════

/**
 * Get or create the master encryption key using the best available OS keychain.
 * Returns the 32-byte key and which provider was used.
 */
export function getOrCreateMasterKey(dataDir: string): KeychainResult {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dpapiPath = join(dataDir, KEYCHAIN_AT_REST_BASENAMES[1]);
  const secretsPath = join(dataDir, KEYCHAIN_AT_REST_BASENAMES[2]);

  // Escape hatch: skip every OS keychain provider and go straight to the
  // file fallback. Use when the OS keychain GUI ("Keychain Not Found",
  // ACL prompts) keeps interrupting the user — common when many SecretsStore
  // instances boot in parallel (server + workers + mcp-client) and race on
  // `security` CLI calls. Only safe to flip ON for an install that has no
  // existing secrets.enc, or one that was created under file-fallback to
  // begin with; flipping it ON for a keychain-backed install will orphan
  // every secret in secrets.enc.
  if (process.env.LAX_DISABLE_OS_KEYCHAIN === "1") {
    logger.info("[keychain] LAX_DISABLE_OS_KEYCHAIN=1 — skipping OS keychain providers");
    return { key: fileFallbackGetOrCreate(dataDir), provider: "file-fallback" };
  }

  // Critical safety rule: an EXISTING master key file is load-only. We
  // never auto-rotate on retrieve failure — the previous behavior
  // silently regenerated the key on transient PowerShell / DPAPI / OS
  // glitches, which then made `secrets.enc` (encrypted with the old
  // key) permanently unrecoverable. Real incident: 2026-05-09, lost a
  // user's TELEGRAM_BOT_TOKEN + other API keys to this race when a
  // worker subprocess hit a transient retrieve hiccup and rotated
  // master.dpapi, invalidating the main server's secrets.enc on the
  // next reload. Fix: split "first-run" (file does NOT exist; safe to
  // generate) from "existing key" (must succeed or throw — caller
  // surfaces the error and the user investigates rather than the
  // store silently nuking their data).
  const refuseRotateMessage = (provider: string, why: string) =>
    `Cannot retrieve ${provider}-protected master key — ${why}\n` +
    `Refusing to auto-regenerate; that would silently invalidate every secret in ${secretsPath}.\n` +
    `If you've intentionally rotated credentials, delete ${dpapiPath} AND ${secretsPath} together to start fresh, then re-add your secrets.`;

  // ── Try DPAPI (Windows) ──
  // Every DPAPI step is a PowerShell launch, synchronous on the server's one
  // thread: four of them at boot (a probe and an open, for the secrets store
  // and again for the audit key) held it for about 3 s on the owner's machine
  // (2026-12-02). An existing key is opened straight away, since an open that
  // works shows DPAPI is there; the probe runs only when it fails, to tell
  // "no DPAPI on this machine" (fall through, as before) from "this key will
  // not open" (refuse). The opened key is kept for the process.
  const remembered = process.platform === "win32" ? rememberedDpapiKey(dpapiPath) : undefined;
  if (remembered) return { key: remembered, provider: "dpapi" };
  if (process.platform === "win32" && existsSync(dpapiPath)) {
    let opened: Buffer | undefined;
    let failure: Error | undefined;
    try { opened = dpapiRetrieve(dpapiPath); } catch (e) { failure = e as Error; }
    if (opened || dpapiAvailable()) {
      // Existing key — must load successfully. Don't fall through.
      try {
        if (!opened) throw failure;
        if (opened.length !== 32) throw new Error(`DPAPI returned ${opened.length} bytes (expected 32) — file likely corrupt`);
        rememberDpapiKey(dpapiPath, opened);
        return { key: opened, provider: "dpapi" };
      } catch (e) {
        assertKeyRecoverySafe(dataDir, "DPAPI", (e as Error).message);
        throw new Error(refuseRotateMessage("DPAPI", (e as Error).message));
      }
    }
  } else if (dpapiAvailable()) {
    // First-run — no master.dpapi yet. Safe to generate.
    assertKeyRecoverySafe(dataDir, "DPAPI", "protected master key is missing");
    try {
      const key = randomBytes(32);
      dpapiStore(key, dpapiPath);
      rememberDpapiKey(dpapiPath, key);
      logger.info("[keychain] Master key stored in Windows DPAPI");
      return { key, provider: "dpapi" };
    } catch (e) {
      logger.warn(`[keychain] DPAPI store failed: ${(e as Error).message}. Trying next provider.`);
    }
  }

  // ── Try macOS Keychain ──
  if (macKeychainAvailable()) {
    // Retrieve first. On failure, initialization is allowed only when no
    // encrypted file still depends on the missing key.
    try {
      const key = macKeychainRetrieve();
      if (key.length === 32) {
        return { key, provider: "macos-keychain" };
      }
      throw new Error(`Keychain returned ${key.length} bytes (expected 32) — entry corrupt`);
    } catch (e) {
      const msg = (e as Error).message ?? "";
      assertKeyRecoverySafe(dataDir, "macOS Keychain", msg);
      try {
        const key = randomBytes(32);
        macKeychainStore(key);
        logger.info("[keychain] Master key stored in macOS Keychain");
        return { key, provider: "macos-keychain" };
      } catch (e2) {
        logger.warn(`[keychain] macOS Keychain failed: ${(e2 as Error).message}. Trying next provider.`);
      }
    }
  }

  // ── Try libsecret (Linux) ──
  if (libsecretAvailable()) {
    try {
      const key = libsecretRetrieve();
      if (key.length === 32) {
        return { key, provider: "libsecret" };
      }
      throw new Error(`libsecret returned ${key.length} bytes (expected 32) — entry corrupt`);
    } catch (e) {
      const msg = (e as Error).message ?? "";
      assertKeyRecoverySafe(dataDir, "libsecret", msg);
      try {
        const key = randomBytes(32);
        libsecretStore(key);
        logger.info("[keychain] Master key stored in libsecret");
        return { key, provider: "libsecret" };
      } catch (e2) {
        logger.warn(`[keychain] libsecret failed: ${(e2 as Error).message}. Using file fallback.`);
      }
    }
  }

  // ── File-based fallback ──
  logger.info("[keychain] Using file-based key derivation (OS keychain not available)");
  return { key: fileFallbackGetOrCreate(dataDir), provider: "file-fallback" };
}

/** Check which keychain provider is available on this system */
export function detectKeychainProvider(): KeychainProvider {
  if (process.env.LAX_DISABLE_OS_KEYCHAIN === "1") return "file-fallback";
  if (dpapiAvailable()) return "dpapi";
  if (macKeychainAvailable()) return "macos-keychain";
  if (libsecretAvailable()) return "libsecret";
  return "file-fallback";
}
