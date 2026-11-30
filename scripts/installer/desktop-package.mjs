import { createHash } from "node:crypto";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchWithRetry } from "./download.mjs";

export const DESKTOP_FEED_ROOT =
  "https://github.com/Local-Agent-X/Local-Agent-X/releases/download/desktop-stable";

export function parseMetadata(text) {
  const version = text.match(/^version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)['"]?\s*$/m)?.[1];
  if (!version) throw new Error("Desktop update metadata has no valid version.");
  const files = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const url = lines[index].match(/^\s*-\s+url:\s*['"]?([^'"]+?)['"]?\s*$/)?.[1];
    if (!url) continue;
    const sha512 = lines.slice(index + 1, index + 6)
      .map((line) => line.match(/^\s+sha512:\s*['"]?([A-Za-z0-9+/=]+)['"]?\s*$/)?.[1])
      .find(Boolean);
    if (!sha512) throw new Error(`Desktop update metadata has no SHA-512 for ${url}.`);
    if (Buffer.from(sha512, "base64").length !== 64) {
      throw new Error(`Desktop update metadata has an invalid SHA-512 for ${url}.`);
    }
    files.push({ url, sha512 });
  }
  if (files.length === 0) throw new Error("Desktop update metadata has no files.");
  return { version, files };
}

// The feed each platform's electron-builder run publishes, and the artifact
// in it the installer takes. desktop/package.json's artifactName makes the names.
const FEEDS = {
  darwin: { metadataName: "latest-mac.yml", os: "mac", extension: "zip" },
  win32: { metadataName: "latest.yml", os: "win", extension: "exe" },
  linux: { metadataName: "latest-linux.yml", os: "linux", extension: "AppImage" },
};

function expectedArtifact(version, platform, arch) {
  const { os, extension } = FEEDS[platform];
  return `Local-Agent-X-Desktop-${version}-${os}-${arch}.${extension}`;
}

/**
 * The feed has nothing this install can take: it is not published, cannot be
 * reached, does not name this platform's artifact, or offers a version older
 * than `notOlderThan`. Unlike a SHA-512 mismatch or malformed metadata, none
 * of this says the feed was tampered with, so a caller may go on without it.
 */
export class DesktopPackageUnavailable extends Error {}

/** Semver precedence for the feed's versions: negative when `left` is older. */
export function compareDesktopVersions(left, right) {
  const split = (version) => {
    const [core, prerelease = ""] = version.split(/-(.*)/s);
    return { numbers: core.split(".").map(Number), prerelease };
  };
  const a = split(left);
  const b = split(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.numbers[index] !== b.numbers[index]) return a.numbers[index] < b.numbers[index] ? -1 : 1;
  }
  if (a.prerelease === b.prerelease) return 0;
  if (!a.prerelease || !b.prerelease) return a.prerelease ? -1 : 1;
  const x = a.prerelease.split(".");
  const y = b.prerelease.split(".");
  for (let index = 0; index < Math.min(x.length, y.length); index += 1) {
    if (x[index] === y[index]) continue;
    const numeric = /^\d+$/.test(x[index]) && /^\d+$/.test(y[index]);
    if (numeric) return Number(x[index]) < Number(y[index]) ? -1 : 1;
    return x[index] < y[index] ? -1 : 1;
  }
  return x.length < y.length ? -1 : 1;
}

async function fetchOk(url, fetchImpl, retryDelayMs) {
  let response;
  try {
    response = await fetchWithRetry(url, { fetchImpl, init: { redirect: "follow" }, retryDelayMs });
  } catch (error) {
    throw new DesktopPackageUnavailable(error.message);
  }
  if (!response.ok) throw new DesktopPackageUnavailable(`Desktop package request failed (${response.status}) for ${url}.`);
  return response;
}

export async function acquireDesktopPackage({
  platform,
  arch,
  fetchImpl = globalThis.fetch,
  temporaryRoot = tmpdir(),
  retryDelayMs,
  notOlderThan = null,
}) {
  if (!Object.hasOwn(FEEDS, platform)) throw new Error(`Unsupported desktop package platform: ${platform}`);
  if (!["x64", "arm64"].includes(arch)) throw new Error(`Unsupported desktop package architecture: ${arch}`);
  if (typeof fetchImpl !== "function") throw new Error("HTTPS download support is unavailable.");
  const metadataUrl = `${DESKTOP_FEED_ROOT}/${FEEDS[platform].metadataName}`;
  const metadataResponse = await fetchOk(metadataUrl, fetchImpl, retryDelayMs);
  const metadata = parseMetadata(await metadataResponse.text());
  if (notOlderThan && compareDesktopVersions(metadata.version, notOlderThan) < 0) {
    throw new DesktopPackageUnavailable(`The desktop feed offers ${metadata.version}, older than the installed ${notOlderThan}.`);
  }
  const artifactName = expectedArtifact(metadata.version, platform, arch);
  const entry = metadata.files.find((file) => file.url === artifactName);
  if (!entry) throw new DesktopPackageUnavailable(`Desktop metadata does not contain the expected ${artifactName}.`);
  if (basename(entry.url) !== entry.url || entry.url.includes("..") || /[\\/]/.test(entry.url)) {
    throw new Error("Desktop metadata contains an unsafe package path.");
  }

  const packageUrl = `${DESKTOP_FEED_ROOT}/${encodeURIComponent(artifactName)}`;
  const response = await fetchOk(packageUrl, fetchImpl, retryDelayMs);
  if (!response.body) throw new Error("Desktop package response has no body.");
  const directory = mkdtempSync(join(temporaryRoot, "lax-desktop-"));
  const packagePath = join(directory, artifactName);
  const hash = createHash("sha512");
  const source = Readable.fromWeb(response.body);
  source.on("data", (chunk) => hash.update(chunk));
  try {
    await pipeline(source, createWriteStream(packagePath, { mode: 0o600, flags: "wx" }));
    const actual = hash.digest("base64");
    if (actual !== entry.sha512) throw new Error("Desktop package SHA-512 verification failed.");
    return {
      version: metadata.version,
      packagePath,
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
