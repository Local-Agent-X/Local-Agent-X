/**
 * Install Agent Skills (SKILL.md folders) from folders already on this
 * computer into the workspace import tier: the skills a user built up in
 * another agent app, brought over when they move.
 *
 * The same shape as a repo install (skills-install.ts): content verbatim, the
 * frontmatter name pinned to the folder slug, the same size caps and the same
 * lint, with provenance beside it in `source.json`. What differs is the
 * provenance: there is no repo, commit or license to record (the skills are
 * the user's own copies), so the record names the app they came from. A
 * record without `repo` is not a repo install, so refresh and update leave
 * these alone.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { importedProtocolsDir } from "./loader.js";
import { parseSkillMd } from "./skill-md-parser.js";
import {
  MAX_FILES_PER_SKILL, MAX_SIDECAR_BYTES, MAX_SKILL_MD_BYTES, SOURCE_FILE,
  lintSkillBody, normalizeSkillName, pinFrontmatterName,
} from "./skills-install.js";
import { createLogger } from "../logger.js";

const logger = createLogger("protocols.skills-install-local");

const SKIP_DIRS = /^(node_modules|__pycache__|\.[^/]*)$/;
/** How deep a skill folder may sit under a skills root (`<category>/<skill>`). */
const MAX_SKILL_DEPTH = 3;

/** One skill folder to bring in. */
export interface LocalSkillFolder {
  /** The folder holding SKILL.md. */
  dir: string;
  /** Where it was found, in the user's words ("workspace skills"). */
  origin: string;
}

interface LocalSource {
  version: 1;
  /** The app the skill was copied from, e.g. "hermes". */
  importedFrom: string;
  path: string;
  installedAt: string;
  files: string[];
  lint: string[];
}

export interface LocalInstallReport {
  installed: Array<{ name: string; description: string; files: number; warnings: string[] }>;
  skipped: Array<{ path: string; reason: string }>;
}

/** Every folder under `root` that holds a SKILL.md. Symlinks are not followed:
 *  a link could lead outside the folder the user pointed the import at. */
export function findSkillFolders(root: string, depth = MAX_SKILL_DEPTH): string[] {
  const kind = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  if (!kind(root)?.isDirectory()) return [];
  if (kind(join(root, "SKILL.md"))?.isFile()) return [root];
  if (depth <= 0) return [];
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || SKIP_DIRS.test(entry.name)) continue;
    out.push(...findSkillFolders(join(root, entry.name), depth - 1));
  }
  return out.sort();
}

/** The files beside SKILL.md, as paths relative to the skill folder. */
function sidecarFiles(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { if (!SKIP_DIRS.test(entry.name)) out.push(...sidecarFiles(dir, path)); continue; }
    if (entry.isFile() && path !== "SKILL.md" && path !== SOURCE_FILE) out.push(path);
  }
  return out.sort();
}

function importedFromOf(dir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, SOURCE_FILE), "utf-8")) as Partial<LocalSource>;
    return typeof parsed.importedFrom === "string" ? parsed.importedFrom : null;
  } catch {
    return null; // no record, or not one of ours
  }
}

function copySkill(target: string, from: string, skillMd: string, sidecars: string[], source: Omit<LocalSource, "files">): string[] {
  const files = ["SKILL.md"];
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "SKILL.md"), skillMd, "utf-8");
  for (const rel of sidecars.slice(0, MAX_FILES_PER_SKILL - 1)) {
    const bytes = readFileSync(join(from, rel));
    if (bytes.byteLength > MAX_SIDECAR_BYTES) continue;
    const dest = join(target, ...rel.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    files.push(rel);
  }
  writeFileSync(join(target, SOURCE_FILE), JSON.stringify({ ...source, files }, null, 2) + "\n", "utf-8");
  return files;
}

/**
 * Copy `folders` into the workspace as stored skills. A name already in the
 * workspace is left alone unless an earlier import from the same app put it
 * there, so running the import again refreshes its own copies and never
 * replaces a skill the user wrote or installed from a repo.
 */
export function installLocalSkills(opts: { folders: LocalSkillFolder[]; importedFrom: string; dryRun?: boolean }): LocalInstallReport {
  const report: LocalInstallReport = { installed: [], skipped: [] };
  const root = importedProtocolsDir();
  const taken = new Set<string>();
  for (const folder of opts.folders) {
    const skip = (reason: string) => { report.skipped.push({ path: folder.dir, reason }); };
    let skillMd: string;
    try { skillMd = readFileSync(join(folder.dir, "SKILL.md"), "utf-8"); } catch (e) { skip(`SKILL.md could not be read: ${(e as Error).message}`); continue; }
    if (Buffer.byteLength(skillMd) > MAX_SKILL_MD_BYTES) { skip("SKILL.md over 512 KB"); continue; }
    const parsed = parseSkillMd(skillMd, { source: { type: "imported" }, fallbackName: folder.dir.split(/[\\/]/).at(-1) });
    if (!parsed) { skip("no usable name or body"); continue; }
    const name = normalizeSkillName(parsed.name);
    if (!name) { skip(`name "${parsed.name}" normalizes to nothing`); continue; }
    // Two source folders can hold the same skill; the first listed wins, which
    // is the order the other app itself gives them precedence in.
    if (taken.has(name)) { skip(`"${name}" was already taken from a folder listed earlier`); continue; }
    const target = join(root, name);
    if (existsSync(target) && importedFromOf(target) !== opts.importedFrom) { skip(`a skill named "${name}" is already in the workspace`); continue; }
    taken.add(name);
    const lint = lintSkillBody(parsed.body ?? "");
    const sidecars = sidecarFiles(folder.dir);
    const files = opts.dryRun
      ? 1 + Math.min(sidecars.length, MAX_FILES_PER_SKILL - 1)
      : copySkill(target, folder.dir, pinFrontmatterName(skillMd, name), sidecars, {
        version: 1, importedFrom: opts.importedFrom, path: folder.dir, installedAt: new Date().toISOString(), lint,
      }).length;
    report.installed.push({ name, description: parsed.description, files, warnings: lint });
  }
  if (!opts.dryRun) logger.info(`[skills] from ${opts.importedFrom}: installed ${report.installed.length}, skipped ${report.skipped.length}`);
  return report;
}
