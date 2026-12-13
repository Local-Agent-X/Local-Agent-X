// language-intel — the canonical facade for language intelligence
// (find-references, go-to-definition, file diagnostics, symbol lookup).
// Every caller in the repo goes through getLanguageIntel(); providers and
// their LanguageService plumbing are implementation detail behind it.
//
// Routing: each query goes to the first provider whose supports() matches
// the file. Unsupported languages answer empty ([] everywhere) — callers own
// their fallbacks (grep, etc.); this subsystem never guesses.
//
// The providers and the reach walk load with the first query, never at boot:
// the TS provider brings the TypeScript compiler (~40 MB resident, ~150 ms to
// load), the server reaches this facade from its edit and build guards, and
// most sessions never ask it anything (server/boot-static-imports.test.ts).

import type { ExportedDeclaration, FileDiagnostic, LanguageIntelProvider, ReferenceHit, SymbolLocation } from "./types.js";
import { TS_FAMILY_EXT_RE } from "./types.js";
import type { Reach, ReachLimits } from "./reach.js";
import type { ImportResolver } from "./module-imports.js";
import { symbolTargets, type SymbolQueryOptions } from "./symbol-query.js";

export type { ExportedDeclaration, FileDiagnostic, LanguageIntelProvider, ReferenceHit, SymbolLocation } from "./types.js";
export { IMPORT_LINE } from "./types.js";
export type { Reach, ReachedDeclaration, ReachLimits } from "./reach.js";
export { symbolQueryFile, type SymbolQueryOptions } from "./symbol-query.js";
export type { ImportResolver, ResolvedImport } from "./module-imports.js";

export interface LanguageIntel {
  supports(file: string): boolean;
  findReferences(loc: SymbolLocation): Promise<ReferenceHit[]>;
  findDefinition(loc: SymbolLocation): Promise<ReferenceHit[]>;
  getDiagnostics(files: string[]): Promise<FileDiagnostic[]>;
  findSymbolPositions(root: string, symbolName: string, opts?: { limit?: number }): Promise<SymbolLocation[]>;
  listExportedDeclarations(root: string): Promise<ExportedDeclaration[]>;
  /** The declarations (or the position) a query names: `<Name>`,
   *  `<file>#<Name>` or `<file>:<line>[:col]` (symbol-query.ts). */
  symbolTargets(root: string, query: string, opts?: SymbolQueryOptions): Promise<SymbolLocation[]>;
  /** How far a change to `start` reaches, hop by hop, and the test files that
   *  use what it reaches (reach.ts). `isTest` says where the walk ends. */
  reach(start: SymbolLocation, depth: number, isTest: (file: string) => boolean, limits?: ReachLimits): Promise<Reach>;
  /** A resolver for which file each import of a source file loads, as the
   *  compiler resolves it (module-imports.ts). One per batch of questions. */
  importResolver(): Promise<ImportResolver>;
  dispose(): void;
}

/** One provider: the files it answers, known without loading it, and the
 *  provider itself once a query has loaded it. */
interface ProviderSlot {
  supports(file: string): boolean;
  load(): Promise<LanguageIntelProvider>;
  pending: Promise<LanguageIntelProvider> | null;
  ready: LanguageIntelProvider | null;
}

/** The provider registry. Just the TS provider today; a new language means a
 *  new slot here, not a new subsystem. */
function newSlots(): ProviderSlot[] {
  return [{
    supports: (file) => TS_FAMILY_EXT_RE.test(file),
    load: async () => new (await import("./ts-provider.js")).TsLanguageIntelProvider(),
    pending: null,
    ready: null,
  }];
}

let slots = newSlots();

function providerOf(slot: ProviderSlot): Promise<LanguageIntelProvider> {
  return (slot.pending ??= slot.load().then((provider) => (slot.ready = provider)));
}

async function providerFor(file: string): Promise<LanguageIntelProvider | null> {
  const slot = slots.find((s) => s.supports(file));
  return slot ? providerOf(slot) : null;
}

function allProviders(): Promise<LanguageIntelProvider[]> {
  return Promise.all(slots.map(providerOf));
}

let reachModule: typeof import("./reach.js") | null = null;

async function loadReach(): Promise<typeof import("./reach.js")> {
  return (reachModule ??= await import("./reach.js"));
}

export function getLanguageIntel(): LanguageIntel {
  const intel: LanguageIntel = {
    supports: (file) => slots.some((s) => s.supports(file)),

    findReferences: async (loc) =>
      (await (await providerFor(loc.file))?.findReferences(loc)) ?? [],

    findDefinition: async (loc) =>
      (await (await providerFor(loc.file))?.findDefinition(loc)) ?? [],

    getDiagnostics: async (files) => {
      const out: FileDiagnostic[] = [];
      for (const slot of slots) {
        const mine = files.filter((f) => slot.supports(f));
        if (mine.length > 0) out.push(...(await (await providerOf(slot)).getDiagnostics(mine)));
      }
      return out;
    },

    // Symbol lookup has no file to route on; aggregate across providers,
    // honoring the combined limit.
    findSymbolPositions: async (root, symbolName, opts) => {
      const limit = Math.max(1, opts?.limit ?? 20);
      const out: SymbolLocation[] = [];
      for (const provider of await allProviders()) {
        if (out.length >= limit) break;
        out.push(...(await provider.findSymbolPositions(root, symbolName, { limit: limit - out.length })));
      }
      return out;
    },

    listExportedDeclarations: async (root) => {
      const out: ExportedDeclaration[] = [];
      for (const provider of await allProviders()) out.push(...(await provider.listExportedDeclarations(root)));
      return out;
    },

    symbolTargets: (root, query, opts) => symbolTargets(intel.findSymbolPositions, root, query, opts),

    reach: async (start, depth, isTest, limits) =>
      (await loadReach()).symbolReach(intel.findReferences, start, depth, isTest, limits),

    // Loaded with the first question, like the providers: it brings the compiler.
    importResolver: async () => (await import("./module-imports.js")).createImportResolver(),

    dispose: disposeLanguageIntel,
  };
  return intel;
}

/** Dispose every loaded provider (and their cached LanguageServices). For
 *  tests and process shutdown. */
export function disposeLanguageIntel(): void {
  reachModule?.clearReachSources();
  for (const slot of slots) slot.ready?.dispose();
  slots = newSlots();
}
