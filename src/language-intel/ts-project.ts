// Per-project TypeScript LanguageService management for language-intel.
//
// One in-process ts.LanguageService per project root — the nearest
// tsconfig.json above the queried file, or a default NodeNext-ish config over
// the containing directory when none exists. No tsserver child process: the
// `typescript` package is already a dependency and the LanguageService API is
// the same engine tsserver wraps.
//
// Freshness model: the host reads files lazily from disk and records the fs
// mtime alongside each snapshot. refresh() (called by the provider before
// every query) re-stats snapshotted files and bumps the version of anything
// that changed, so an edit made after service creation is answered over
// current content. invalidate() force-bumps a single file for callers that
// know they just wrote it.
//
// Lifecycle: at most MAX_PROJECTS live services (LRU-evicted); a service
// untouched for IDLE_DISPOSE_MS is disposed by an unref()d timer so a parked
// project never holds memory or keeps the process open.

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { TS_FAMILY_EXT_RE } from "./types.js";
import { projectDisk, type ProjectDisk } from "./project-disk.js";
import { isSolutionTsconfig, referencePaths } from "./tsconfig-layout.js";

const MAX_PROJECTS = 4;
const IDLE_DISPOSE_MS = 5 * 60_000;

/** Compiler options used when no tsconfig.json governs the file. allowJs keeps
 *  plain .js/.mjs/.cjs hosted on this default-options path; tsconfig-owned
 *  projects rely on their own config for that instead. */
const DEFAULT_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true,
  allowJs: true,
  esModuleInterop: true,
  skipLibCheck: true,
};

interface FileEntry {
  version: number;
  snapshot: ts.IScriptSnapshot | null;
  /** fs mtimeMs at snapshot time; compared by refresh() to detect edits.
   *  -1 = the file was unreadable when we last looked. */
  mtimeMs: number;
}

const JS_EXT_RE = /\.(js|jsx|mjs|cjs)$/i;

const normCase = (p: string): string => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));

function mtimeOf(file: string): number {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return -1; // deleted/unreadable — differs from any real mtime, so refresh() invalidates
  }
}

export class TsProject {
  readonly root: string;
  readonly service: ts.LanguageService;
  private readonly options: ts.CompilerOptions;
  private readonly disk: ProjectDisk;
  private readonly fileNames: Set<string>;
  /** The files the project's own config names, as it was read. */
  private readonly configFiles: ReadonlySet<string>;
  private readonly files = new Map<string, FileEntry>();
  private projectVersion = 0;

  constructor(root: string, options: ts.CompilerOptions, fileNames: string[]) {
    this.root = root;
    this.options = options;
    this.disk = projectDisk(root);
    this.fileNames = new Set(fileNames.map((f) => resolve(f)));
    this.configFiles = new Set([...this.fileNames].map(normCase));
    this.service = ts.createLanguageService(this.createHost(), ts.createDocumentRegistry());
  }

  private createHost(): ts.LanguageServiceHost {
    return {
      getCompilationSettings: () => this.options,
      getProjectVersion: () => String(this.projectVersion),
      getScriptFileNames: () => [...this.fileNames],
      getScriptVersion: (file) => String(this.files.get(resolve(file))?.version ?? 1),
      getScriptSnapshot: (file) => this.snapshotFor(resolve(file)) ?? undefined,
      getCurrentDirectory: () => this.root,
      getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
      ...this.disk,
      useCaseSensitiveFileNames: () => this.disk.useCaseSensitiveFileNames,
    };
  }

  private snapshotFor(file: string): ts.IScriptSnapshot | null {
    let entry = this.files.get(file);
    if (entry === undefined) {
      entry = { version: 1, snapshot: null, mtimeMs: -1 };
      this.files.set(file, entry);
    }
    if (entry.snapshot !== null) return entry.snapshot;
    const text = this.disk.readFile(file);
    if (text === undefined) return null;
    entry.snapshot = ts.ScriptSnapshot.fromString(text);
    entry.mtimeMs = mtimeOf(file);
    return entry.snapshot;
  }

  /** Add a file to the project's root set so queries against it resolve even
   *  when the governing tsconfig excludes it. Returns false when the file is
   *  unsupported or missing (caller answers with empty results, not a throw). */
  ensureFile(file: string): boolean {
    const abs = resolve(file);
    if (this.fileNames.has(abs)) return true;
    if (!TS_FAMILY_EXT_RE.test(abs) || !existsSync(abs)) return false;
    this.fileNames.add(abs);
    this.projectVersion++;
    return true;
  }

  /** True for a JavaScript file this project's config does not name: the file
   *  only borrows the config's settings (ensureFile), so the config never asked
   *  for it to be type-checked. A tsconfig with `checkJs` somewhere above a
   *  folder of plain scripts would otherwise hold every one of them to its
   *  strictness and its `lib` (a browser script failing on `document`). */
  isUncheckedScript(file: string): boolean {
    return JS_EXT_RE.test(file) && !this.configFiles.has(normCase(file));
  }

  /** Force a single file to be re-read from disk on the next query. */
  invalidate(file: string): void {
    const entry = this.files.get(resolve(file));
    if (entry !== undefined && entry.snapshot !== null) {
      entry.version++;
      entry.snapshot = null;
      this.projectVersion++;
    }
  }

  /** mtime-based staleness sweep: drop any snapshot whose file changed on
   *  disk since we read it, so the next query answers over current content. */
  refresh(): void {
    for (const [file, entry] of this.files) {
      if (entry.snapshot === null) continue;
      if (mtimeOf(file) !== entry.mtimeMs) {
        entry.version++;
        entry.snapshot = null;
        this.projectVersion++;
      }
    }
  }

  dispose(): void {
    this.service.dispose();
    this.files.clear();
  }
}

// ── project registry (LRU cap + idle disposal) ──

interface ProjectSlot {
  project: TsProject;
  lastUsed: number;
  idleTimer: NodeJS.Timeout | null;
  /** The tsconfig this slot was built from (null = default options). */
  configPath: string | null;
  /** The tsconfig's fs mtimeMs at creation (-1 when configPath is null).
   *  acquire() compares it to disk so a tsconfig edit recreates the service
   *  deterministically instead of waiting on idle eviction. */
  configMtimeMs: number;
}

const projects = new Map<string, ProjectSlot>();

/** Walk up from `dir` to the nearest tsconfig.json, or null when none. */
function findTsconfig(dir: string): string | null {
  let cur = resolve(dir);
  for (;;) {
    const candidate = join(cur, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Parsed tsconfigs kept for one batch of lookups (a scan of many files), so
 *  each config is read and its file list expanded once, not once per file. */
export type ConfigCache = Map<string, ReadConfig | null>;

interface ReadConfig {
  config: unknown;
  parsed(): { options: ts.CompilerOptions; files: Set<string> };
}

function readConfig(configPath: string, cache?: ConfigCache): ReadConfig | null {
  const key = normCase(configPath);
  if (cache?.has(key)) return cache.get(key)!;
  const disk = projectDisk(dirname(configPath));
  const read = ts.readConfigFile(configPath, disk.readFile);
  let parsed: { options: ts.CompilerOptions; files: Set<string> } | null = null;
  const out: ReadConfig | null = read.config === undefined ? null : {
    config: read.config,
    parsed: () => {
      if (parsed !== null) return parsed;
      const p = ts.parseJsonConfigFileContent(read.config, disk, dirname(configPath));
      return (parsed = { options: p.options, files: new Set(p.fileNames.map(normCase)) });
    },
  };
  cache?.set(key, out);
  return out;
}

/** The compiler options that govern `file`: its owning tsconfig's (owningTsconfig),
 *  or the defaults a file with no tsconfig gets. What the compiler resolves an
 *  import with, so a caller resolving imports agrees with the build. */
export function compilerOptionsFor(file: string, cache: ConfigCache = new Map()): ts.CompilerOptions {
  const configPath = owningTsconfig(resolve(file), cache);
  const read = configPath === null ? null : readConfig(configPath, cache);
  return read === null ? DEFAULT_OPTIONS : read.parsed().options;
}

/** The tsconfig that governs `file`, picked the way TypeScript's own editor service
 *  picks it: the nearest tsconfig.json when it includes the file, else the project it
 *  references (depth-first) that does, else the nearest one. A Vite root tsconfig.json
 *  is a solution that includes nothing itself; the app's files belong to
 *  tsconfig.app.json, and only that config carries `jsx` and the app's settings. */
function owningTsconfig(file: string, cache?: ConfigCache): string | null {
  const nearest = findTsconfig(dirname(file));
  if (nearest === null) return null;
  const target = normCase(file);
  const seen = new Set<string>();
  const disk = projectDisk(dirname(nearest));
  const visit = (configPath: string): string | null => {
    const key = normCase(configPath);
    if (seen.has(key)) return null;
    seen.add(key);
    const read = readConfig(configPath, cache);
    if (read === null) return null;
    if (!isSolutionTsconfig(read.config)) {
      if (read.parsed().files.has(target)) return configPath;
    }
    for (const ref of referencePaths(read.config)) {
      const abs = resolve(dirname(configPath), ref);
      const refConfig = disk.directoryExists(abs) ? join(abs, "tsconfig.json") : abs;
      const owner = disk.fileExists(refConfig) ? visit(refConfig) : null;
      if (owner !== null) return owner;
    }
    return null;
  };
  return visit(nearest) ?? nearest;
}

function createProject(configPath: string | null, fallbackDir: string): TsProject {
  if (configPath === null) return new TsProject(resolve(fallbackDir), DEFAULT_OPTIONS, []);
  const rootDir = dirname(configPath);
  const disk = projectDisk(rootDir);
  const read = ts.readConfigFile(configPath, disk.readFile);
  // A malformed tsconfig degrades to the default options over its directory —
  // queries still answer; they just lose the project's custom settings.
  const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, disk, rootDir);
  return new TsProject(rootDir, parsed.options, parsed.fileNames);
}

/** True when the slot's recorded tsconfig state no longer matches reality:
 *  a different tsconfig now governs the lookup, or the recorded tsconfig was
 *  edited or deleted since the service was built. */
function slotIsStale(slot: ProjectSlot, configPath: string | null): boolean {
  if (slot.configPath !== configPath) return true;
  return configPath !== null && mtimeOf(configPath) !== slot.configMtimeMs;
}

function acquire(configPath: string | null, fallbackDir: string): TsProject {
  // Namespaced keys: a no-tsconfig project keyed by directory must never
  // collide with the project created once a tsconfig.json appears there; a
  // config project is keyed by the file itself, since a solution tsconfig.json
  // and the tsconfig.app.json beside it are different projects.
  const key =
    configPath !== null ? `cfg:${resolve(configPath)}` : `dir:${resolve(fallbackDir)}`;
  let slot = projects.get(key);
  if (slot !== undefined && slotIsStale(slot, configPath !== null ? resolve(configPath) : null)) {
    disposeProject(key);
    slot = undefined;
  }
  if (slot === undefined) {
    evictOverCap();
    const resolvedConfig = configPath !== null ? resolve(configPath) : null;
    slot = {
      project: createProject(configPath, fallbackDir),
      lastUsed: 0,
      idleTimer: null,
      configPath: resolvedConfig,
      configMtimeMs: resolvedConfig !== null ? mtimeOf(resolvedConfig) : -1,
    };
    projects.set(key, slot);
  }
  touch(key, slot);
  return slot.project;
}

function touch(key: string, slot: ProjectSlot): void {
  slot.lastUsed = Date.now();
  if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => disposeProject(key), IDLE_DISPOSE_MS);
  // Never let a parked LanguageService hold the process open.
  slot.idleTimer.unref();
}

function evictOverCap(): void {
  while (projects.size >= MAX_PROJECTS) {
    let lruKey: string | null = null;
    let lruUsed = Infinity;
    for (const [key, slot] of projects) {
      if (slot.lastUsed < lruUsed) {
        lruUsed = slot.lastUsed;
        lruKey = key;
      }
    }
    if (lruKey === null) return;
    disposeProject(lruKey);
  }
}

function disposeProject(key: string): void {
  const slot = projects.get(key);
  if (slot === undefined) return;
  if (slot.idleTimer !== null) clearTimeout(slot.idleTimer);
  slot.project.dispose();
  projects.delete(key);
}

/** The (cached) service governing `file`: its owning tsconfig (owningTsconfig), else
 *  default config over the file's directory. */
export function getProjectForFile(file: string): TsProject {
  const abs = resolve(file);
  return acquire(owningTsconfig(abs), dirname(abs));
}

/** Dispose every live service. For tests and process shutdown. */
export function disposeAllProjects(): void {
  for (const key of [...projects.keys()]) disposeProject(key);
}
