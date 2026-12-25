/**
 * What an app was built as, kept in its own folder (`.lax-build/brief.json`):
 * the brief its last build_app call started with, and one line saying what the
 * app is. This module is the file's only reader and writer.
 *
 * The line is written by whatever builds the app, from what that build already
 * has: build_app (every size) takes it from its `about` argument or the
 * request itself, a Product Build from its spec (auto-build/kickoff.ts). An app
 * works without the file; app-description.ts falls back to the app's own page
 * and docs.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLogger } from "../logger.js";
import type { AppTier } from "../tools/app-tier.js";

const logger = createLogger("app-runtime.app-build-brief");

/** What a build started with, kept beside the app so its check (app-check-tool.ts)
 *  judges it against what was asked, in a later turn or after a restart. */
export interface AppBuildBrief {
  prompt: string;
  tier: AppTier;
  /** The build creates the app; false when it changes one that exists. */
  newBuild: boolean;
  /** The design system the build was given (a new app only). */
  designSpec?: string;
}

/** App-relative path of the record. */
export const APP_BRIEF_FILE = join(".lax-build", "brief.json");

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 200;

/** A text cut to one line: the whole sentences that fit in `max` characters,
 *  or its first words when not one does. */
export function descriptionLine(text: string, max = MAX_DESCRIPTION_CHARS): string {
  const line = text.replace(/^\s*#+\s+/gm, "").replace(/[*`]/g, "").replace(/\s+/g, " ").trim();
  const chars = [...line];
  if (chars.length <= max) return line;
  const head = chars.slice(0, max - 1).join("");
  const sentences = /^.*(?:[.!?](?= )|[。！？])/u.exec(head)?.[0];
  return sentences ?? `${head.replace(/\s+\S*$/, "")}…`;
}

/** The record as stored; {} when there is none, or it is not one. */
function readRecord(appDir: string): Record<string, unknown> {
  const path = join(appDir, APP_BRIEF_FILE);
  try {
    if (statSync(path).size > MAX_RECORD_BYTES) return {};
    const raw: unknown = JSON.parse(readFileSync(path, "utf-8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  } catch {
    return {}; // no record, or one that does not parse: the app does without
  }
}

function writeRecord(appDir: string, record: object): void {
  mkdirSync(join(appDir, ".lax-build"), { recursive: true });
  writeFileSync(join(appDir, APP_BRIEF_FILE), JSON.stringify(record, null, 2) + "\n");
}

/** What a build_app call says about the app it is for. */
export interface AppBuildCall {
  /** What the app is, when the call says. */
  about?: string;
  /** The call asked to change an app. `newBuild` can still be true: a project
   *  with no index.html at its root is built as a new one either way. */
  update?: boolean;
}

/**
 * Keep what a build started with. Without `about` a new app is described by
 * its request, and a changed one keeps the line it had, or none: "make the
 * header green" is not what the app is.
 */
export function writeAppBuildBrief(appDir: string, brief: AppBuildBrief, { about = "", update = !brief.newBuild }: AppBuildCall = {}): void {
  const description = descriptionLine(about) || (update ? storedAppDescription(appDir) : descriptionLine(brief.prompt));
  writeRecord(appDir, { ...brief, description });
}

/** The brief the app's last build started with; null for an app written without build_app. */
export function readAppBuildBrief(appDir: string): AppBuildBrief | null {
  const raw = readRecord(appDir);
  if (typeof raw.prompt !== "string" || typeof raw.tier !== "string") return null;
  return { prompt: raw.prompt, tier: raw.tier as AppTier, newBuild: raw.newBuild === true, ...(typeof raw.designSpec === "string" ? { designSpec: raw.designSpec } : {}) };
}

/** Set the line that says what the app is, keeping the rest of the record. An
 *  empty text changes nothing, and a failed write never stops the build. */
export function recordAppDescription(appDir: string, text: string): void {
  const description = descriptionLine(text);
  if (!description) return;
  const record = readRecord(appDir);
  if (record.description === description) return;
  try {
    writeRecord(appDir, { ...record, description });
  } catch (e) {
    logger.warn(`could not record what ${appDir} is: ${(e as Error).message}`);
  }
}

/** The line a build stored, or "". A brief from before the line was kept
 *  still holds the request that created the app. */
export function storedAppDescription(appDir: string): string {
  const raw = readRecord(appDir);
  if (typeof raw.description === "string") return descriptionLine(raw.description);
  return raw.newBuild === true && typeof raw.prompt === "string" ? descriptionLine(raw.prompt) : "";
}
