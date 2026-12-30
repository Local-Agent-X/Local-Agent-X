/**
 * Config Loader — reads config files from config/ directory and hot-reloads on change.
 *
 * config/ is the agent's own instructions, so its file tools and shell may not
 * write it (security/layer/install-root.ts): it changes through self_edit in
 * developer mode, or by the user's hand. Changes hot-reload whoever makes them.
 *
 * Files:
 *   config/system-prompt.md     — base system prompt
 *   config/protected-files.json — list of files agent cannot modify (self-protecting)
 *   config/agent-rules.md       — the never-shed invariants (read by context/agents-md-section.ts)
 */

import { readFileSync, existsSync, watch } from "node:fs";
import { handleWatcherErrors } from "./util/watcher-errors.js";
import { join, resolve, normalize, isAbsolute, relative } from "node:path";

import { createLogger } from "./logger.js";
import { platformRoot } from "./platform-root.js";
import type { PromptPriority, PromptSection } from "./context/system-prompt-builder.js";
const logger = createLogger("config-loader");

// The platform's own install/repo root — the parent of config/. Self-protection
// is anchored HERE: only files inside this tree can be protected. Without the
// anchor, entries like "src/index.ts" / "src/types.ts" / "src/config.ts" matched
// by path-suffix and wrongly blocked a model from editing an unrelated user
// project that happens to use the same (extremely common) filenames.
const PLATFORM_ROOT = platformRoot();
const CONFIG_DIR = join(PLATFORM_ROOT, "config");

// ── Cached values ──

let _systemPrompt: string | null = null;
let _protectedFiles: string[] | null = null;

// ── Readers ──

/** Load the system prompt from config/system-prompt.md. Falls back to empty string. */
export function loadSystemPrompt(): string {
  if (_systemPrompt !== null) return _systemPrompt;
  const path = join(CONFIG_DIR, "system-prompt.md");
  try {
    // LF whatever the checkout holds: a Windows clone (autocrlf) has CRLF.
    _systemPrompt = readFileSync(path, "utf-8").replace(/\r\n/g, "\n").trim();
  } catch {
    logger.warn("[config-loader] Could not read config/system-prompt.md — using empty prompt");
    _systemPrompt = "";
  }
  return _systemPrompt;
}

/** One `## ` part of the base prompt. `heading` is "" for text before the first heading. */
export interface SystemPromptPart {
  heading: string;
  text: string;
}

/**
 * Split a prompt at its `## ` headings, in file order. INVARIANT: the parts'
 * `text` joined with "" reproduce the input byte-for-byte — each part keeps
 * its own heading line, line endings and trailing blank lines, and nothing
 * is trimmed. The system-prompt builder relies on that to emit the file as
 * one section per heading (so the local-window budget can shed behaviour
 * tuning before the user's facts) without moving a single byte of the
 * cache-prefix that a single-section base prompt produced.
 */
export function splitSystemPromptSections(prompt: string): SystemPromptPart[] {
  if (!prompt) return [];
  const bounds = [0, ...Array.from(prompt.matchAll(/^## /gm), (match) => match.index), prompt.length];
  const parts: SystemPromptPart[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    if (bounds[i] === bounds[i + 1]) continue; // no preamble before the first heading
    const text = prompt.slice(bounds[i], bounds[i + 1]);
    const heading = text.startsWith("## ") ? text.slice(3).split(/\r?\n/, 1)[0].trim() : "";
    parts.push({ heading, text });
  }
  return parts;
}

/** config/system-prompt.md as heading parts; joined, identical to loadSystemPrompt(). */
export function loadSystemPromptSections(): SystemPromptPart[] {
  return splitSystemPromptSections(loadSystemPrompt());
}

// Budget class per base-prompt part, keyed by the heading's slug (text up to
// the first " (", " — " or " - ", lower-cased, non-alphanumerics collapsed to
// "-"). The allocator (context/prompt-degradation.ts) sheds tuning first,
// then navigation, then facts; safety and identity are never shed. A heading
// missing here is tuning — the safe default for prose an agent added to its
// own prompt — and is logged once so the omission is visible, not silent.
const BASE_PROMPT_PART_CLASS: Readonly<Record<string, PromptPriority>> = {
  "preamble": "identity", // "You are a personal AI companion …" before the first heading
  "core-rules": "safety",
  "workspace-security": "safety",
  "identity": "identity",
  "personality": "identity",
  "how-to-control-your-own-app": "navigation",
  "apps-pages": "navigation",
  "memory": "navigation", // "Memory — relational …" is the recall behaviour, not the facts
  "background-operations": "navigation",
  "how-to-work": "tuning",
  // The coding "How to work", code mode only (context/prompt-mode.ts). It is
  // short and carries the checks a coding task is judged on, so it is shed
  // after tuning, not with it.
  "code-mode": "navigation",
  // A code session's part on workers, one of the two (context/prompt-mode.ts).
  "handing-work-out-in-code-mode": "navigation",
  "delegating-in-code-mode": "navigation",
  "coding-discipline": "tuning",
  "delegation": "tuning",
  "browser": "tuning",
  "self-modification": "tuning",
  "self-repair-and-self-extension": "tuning",
};
const unclassifiedHeadingsLogged = new Set<string>();

/** Slug + budget class for one base-prompt heading ("" = the preamble). */
export function classifySystemPromptPart(heading: string): { slug: string; priority: PromptPriority } {
  const slug = heading.split(/ \(| — | - /, 1)[0]
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "preamble";
  const known = BASE_PROMPT_PART_CLASS[slug];
  if (known) return { slug, priority: known };
  if (!unclassifiedHeadingsLogged.has(slug)) {
    unclassifiedHeadingsLogged.add(slug);
    logger.warn(`[config-loader] system-prompt.md heading "${heading}" has no budget class — treating as tuning (shed first on small local windows)`);
  }
  return { slug, priority: "tuning" };
}

/**
 * The base prompt as builder sections, one per `## ` part, ids
 * `core-identity/<slug>` in file order (a repeated heading gets `-2`, `-3` …
 * rather than throwing the builder's duplicate-id error over an agent edit).
 * Safety and identity parts are `required`; the rest are `degradable`.
 */
export function basePromptSections(prompt: string): PromptSection[] {
  const ids = new Set<string>();
  return splitSystemPromptSections(prompt).map((part) => {
    const { slug, priority } = classifySystemPromptPart(part.heading);
    let id = `core-identity/${slug}`;
    for (let n = 2; ids.has(id); n++) id = `core-identity/${slug}-${n}`;
    ids.add(id);
    return {
      id, label: part.heading || "System Prompt", type: "static", priority,
      policy: priority === "safety" || priority === "identity" ? "required" : "degradable",
      spentOn: "system_prompt",
      build: () => part.text,
    };
  });
}

/** The heading slug of a base-prompt section id (`core-identity/<slug>`, or
 *  `<slug>-2` for a repeated heading), as classifySystemPromptPart made it. */
export function basePartSlug(id: string): string {
  return id.replace(/^core-identity\//, "").replace(/-\d+$/, "");
}

/** Load the protected files list from config/protected-files.json. */
export function loadProtectedFiles(): string[] {
  if (_protectedFiles !== null) return _protectedFiles;
  const path = join(CONFIG_DIR, "protected-files.json");
  try {
    const data = JSON.parse(readFileSync(path, "utf-8"));
    _protectedFiles = (data.protected || []) as string[];
  } catch {
    logger.warn("[config-loader] Could not read config/protected-files.json — no files protected");
    _protectedFiles = [];
  }
  return _protectedFiles;
}

/**
 * A path as a case-insensitive file system compares it. Windows and macOS open
 * `SRC/Auth/index.ts` as `src/auth/index.ts`, so a protected path is recognised
 * in any spelling, on every platform: a change made on one lands on the others.
 * Upper case first, so a letter with no single lower-case form folds too.
 */
export function foldPathCase(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase();
}

/**
 * Match a candidate path against a single manifest entry. The candidate is
 * already normalized to forward slashes and may be absolute or repo-relative.
 * A trailing "/" on the entry protects the entire subtree (so splitting a
 * protected file into a directory keeps it protected). Matching is anchored to
 * path-segment boundaries: "src/security/" never matches "src/security-notes.ts"
 * and "src/auth.ts" never matches a file ending in "oauth.ts". Case is ignored.
 */
export function pathMatchesProtected(path: string, entry: string): boolean {
  const isDir = entry.endsWith("/");
  const e = foldPathCase(normalize(entry).replace(/\\/g, "/").replace(/\/+$/, ""));
  if (!e) return false;
  const candidate = foldPathCase(path);
  // File, or the directory node itself: candidate equals e or ends with "/<e>".
  const atBoundary = candidate === e || candidate.endsWith("/" + e);
  if (!isDir) return atBoundary;
  // Directory subtree: the dir itself, anything under it (".../<e>/..."), or a
  // repo-relative path that starts with "<e>/".
  return atBoundary || candidate.includes("/" + e + "/") || candidate.startsWith(e + "/");
}

/**
 * Check if a file path is protected (cannot be modified by the agent). Only the
 * platform's OWN source under PLATFORM_ROOT is protected — a path in any other
 * project is never protected, even when its repo-relative shape is identical
 * (e.g. a user project's own src/index.ts). Callers pass the path the write
 * will actually land on (resolve-tool.ts resolves it with the session's work
 * root first); a relative path that still reaches here is read against the
 * platform root, and an absolute path must fall inside the tree.
 */
export function isProtectedFile(filePath: string): { protected: boolean; reason?: string } {
  const raw = String(filePath ?? "");
  if (!raw) return { protected: false };

  const abs = isAbsolute(raw) ? normalize(raw) : resolve(PLATFORM_ROOT, raw);
  const rel = relative(foldPathCase(PLATFORM_ROOT), foldPathCase(abs)).replace(/\\/g, "/");
  // Outside the platform tree (../… or a different drive) → another project's
  // file → never protected. This is the anchor the old suffix match lacked.
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { protected: false };

  const protectedList = loadProtectedFiles();

  // Load reasons
  let reasons: Record<string, string> = {};
  try {
    const path = join(CONFIG_DIR, "protected-files.json");
    const data = JSON.parse(readFileSync(path, "utf-8"));
    reasons = data.reason || {};
  } catch {}

  for (const protectedPath of protectedList) {
    if (pathMatchesProtected(rel, protectedPath)) {
      return {
        protected: true,
        reason: reasons[protectedPath] || `${protectedPath} is a protected core file`,
      };
    }
  }
  return { protected: false };
}

// ── Hot-reload watcher ──

let _watching = false;

/** Start watching config/ for changes and invalidate caches. */
export function startConfigDirWatcher(): void {
  if (_watching) return;
  if (!existsSync(CONFIG_DIR)) return;

  try {
    handleWatcherErrors(watch(CONFIG_DIR, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const name = filename.replace(/\\/g, "/");

      if (name === "system-prompt.md") {
        _systemPrompt = null;
        logger.info("[config-loader] Hot-reloaded system-prompt.md");
      } else if (name === "protected-files.json") {
        _protectedFiles = null;
        logger.info("[config-loader] Hot-reloaded protected-files.json");
      }
    }), "config-loader");
    _watching = true;
    logger.info("[config-loader] Watching config/ for changes");
  } catch (e) {
    logger.warn("[config-loader] Could not start file watcher:", (e as Error).message);
  }
}
