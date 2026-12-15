/**
 * Read a project's `.lax-launch.json` — declares how to start the
 * dev server so the scenario-scorer can drive it.
 *
 * Format:
 *   {
 *     "start": "pnpm dev",
 *     "ready_url": "http://localhost:5173",
 *     "ready_timeout_ms": 60000,
 *     "test_credentials_env": "LAX_TEST_CREDS",
 *     "env": { "EXPO_PUBLIC_TWIN": "1" }
 *   }
 *
 * A native Android app instead says
 *   { "platform": "android", "build": "gradlew.bat assembleDebug",
 *     "apk": "app/build/outputs/apk/debug/app-debug.apk", "package": "com.x.app" }
 * (optional "activity", "avd"; ready_timeout_ms then bounds the build).
 *
 * `env` is the app's test mode: plain settings the judge starts it with (stand-ins
 * for outside services, a bot check off). The file is committed, so no secrets.
 *
 * Lives at `<project_dir>/.lax-launch.json`. A file the judge cannot use says
 * why (`invalid`): label-check's named the command `command` and the port
 * `port`, was read as no file at all, and no chunk of a 13-chunk build was ever
 * scored against its sealed suite (2026-11-23). /greenfield writes this file in
 * its foundation phase.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectLaunchSpec } from "./types.js";

export const LAUNCH_SPEC_FILENAME = ".lax-launch.json";
/** Pre-rename filename — read when the new one is absent. */
const LEGACY_LAUNCH_SPEC_FILENAME = ".primal-launch.json";

export type LaunchSpecRead =
  | { kind: "ok"; spec: ProjectLaunchSpec }
  | { kind: "absent" }
  | { kind: "invalid"; reason: string };

/** The native Android shape: the judge builds the APK, installs it on an emulator and drives its screen. */
const ANDROID_SHAPE = `{"platform": "android", "build": "<command that builds the APK>", "apk": "<APK path in the project>", "package": "<the app's package name>"}`;

/** The shape the judge reads, for a builder told to write or fix the file. */
export const LAUNCH_SPEC_SHAPE = `{"start": "<command that starts the app>", "ready_url": "<URL that answers once it is up>"}, or for a native Android app ${ANDROID_SHAPE}`;

/**
 * What a builder is told of the launch file, read from the file: the judge
 * starts the app from it, and a qwen worker that was never told its shape
 * wrote {"url", "port", "serve", "tier"} pointing at LAX's own port, which the
 * judge refused (habit-tracker, 2026-12-15).
 */
export function launchFileNote(projectDir: string): string {
  const read = readLaunchSpec(projectDir);
  const head = `The judge starts this app from \`${LAUNCH_SPEC_FILENAME}\` at the project root, which it reads as ${LAUNCH_SPEC_SHAPE}.`;
  if (read.kind === "absent") return `${head} There is none yet: if this chunk sets up how the app starts, write it in that shape, on a port of its own.\n\n`;
  if (read.kind === "invalid") return `${head} The one there now cannot be used: ${read.reason} Fix it in this chunk.\n\n`;
  return read.spec.android ? `${head}\n\n` : `${head} It starts with \`${read.spec.start}\`, ready at ${read.spec.readyUrl}; keep that shape if you change it.\n\n`;
}

export function readLaunchSpec(projectDir: string): LaunchSpecRead {
  let p = join(projectDir, LAUNCH_SPEC_FILENAME);
  if (!existsSync(p)) p = join(projectDir, LEGACY_LAUNCH_SPEC_FILENAME);
  if (!existsSync(p)) return { kind: "absent" };
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { kind: "invalid", reason: `${LAUNCH_SPEC_FILENAME} is not a JSON object. The judge reads ${LAUNCH_SPEC_SHAPE}.` };
    }
    raw = parsed as Record<string, unknown>;
  } catch (e) {
    return { kind: "invalid", reason: `${LAUNCH_SPEC_FILENAME} is not valid JSON (${(e as Error).message}). The judge reads ${LAUNCH_SPEC_SHAPE}.` };
  }
  if (raw.platform === "android") return readAndroidSpec(raw);
  const start = typeof raw.start === "string" ? raw.start.trim() : "";
  const readyUrl = typeof raw.ready_url === "string" ? raw.ready_url.trim() : "";
  if (!start || !readyUrl) {
    const missing = [!start && "start", !readyUrl && "ready_url"].filter(Boolean).join(" and ");
    const found = Object.keys(raw).join(", ") || "nothing";
    return {
      kind: "invalid",
      reason: `${LAUNCH_SPEC_FILENAME} has no ${missing} (it has: ${found}), so the judge cannot start the app. The judge reads ${LAUNCH_SPEC_SHAPE}.`,
    };
  }
  const readyTimeoutMs = Number.isFinite(Number(raw.ready_timeout_ms))
    ? Math.max(5_000, Math.floor(Number(raw.ready_timeout_ms)))
    : 60_000;
  const testCredentialsEnv = typeof raw.test_credentials_env === "string" && raw.test_credentials_env.trim()
    ? raw.test_credentials_env.trim()
    : undefined;
  const env = raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)
    ? Object.fromEntries(Object.entries(raw.env as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"))
    : undefined;
  return { kind: "ok", spec: { start, readyUrl, readyTimeoutMs, testCredentialsEnv, ...(env && Object.keys(env).length ? { env } : {}) } };
}

/** How long the APK build may take when the file names no `ready_timeout_ms`:
 *  a first Gradle build downloads its toolchain. */
const ANDROID_BUILD_TIMEOUT_MS = 20 * 60_000;

/**
 * A native Android app's launch file. label-check-sol's said `"platform":
 * "android"` with a `command` and no URL, the judge read it as a web app with
 * no start line, and four sealed scenarios were never run (2026-11-26).
 */
function readAndroidSpec(raw: Record<string, unknown>): LaunchSpecRead {
  const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
  const apk = text("apk");
  const pkg = text("package");
  if (!apk || !pkg) {
    const missing = [!apk && "apk", !pkg && "package"].filter(Boolean).join(" and ");
    return {
      kind: "invalid",
      reason: `${LAUNCH_SPEC_FILENAME} says "platform": "android" but has no ${missing} (it has: ${Object.keys(raw).join(", ")}), so the judge cannot install the app. The judge reads ${ANDROID_SHAPE}.`,
    };
  }
  const readyTimeoutMs = Number.isFinite(Number(raw.ready_timeout_ms)) ? Math.max(5_000, Math.floor(Number(raw.ready_timeout_ms))) : ANDROID_BUILD_TIMEOUT_MS;
  const optional = Object.fromEntries((["build", "activity", "avd"] as const).map((k) => [k, text(k)]).filter(([, v]) => v));
  return { kind: "ok", spec: { start: "", readyUrl: "", readyTimeoutMs, android: { apk, package: pkg, ...optional } } };
}

