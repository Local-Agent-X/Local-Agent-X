import { isLocalOnlyMode } from "../local-only-policy.js";
import { privateSessionInScope } from "../session/private-session.js";
import { emptyVector } from "./helpers.js";
import type { ExtendedEmbeddingProvider } from "./types.js";

/** Keeps a provider selected for later restoration while preventing a live
 * remote provider object from making calls after strict mode is enabled. */
export class LocalOnlyEmbeddingGuard implements ExtendedEmbeddingProvider {
  readonly name: string;
  readonly model: string;
  readonly dimensions: number;
  readonly maxBatchSize: number;

  constructor(private readonly inner: ExtendedEmbeddingProvider) {
    this.name = inner.name;
    this.model = inner.model;
    this.dimensions = inner.dimensions;
    this.maxBatchSize = inner.maxBatchSize;
  }

  get onBox(): boolean | undefined { return this.inner.onBox; }

  /** Strict local-only mode, or a private chat's work on a provider that is
   *  not on this machine (session/private-session.ts): no text leaves. */
  private blocked(): boolean {
    return isLocalOnlyMode() || (!!privateSessionInScope() && this.inner.onBox !== true);
  }

  embed(text: string): Promise<number[]> {
    return this.blocked() ? Promise.resolve(emptyVector(this.dimensions)) : this.inner.embed(text);
  }

  embedQuery(text: string): Promise<number[]> {
    return this.blocked() ? Promise.resolve(emptyVector(this.dimensions)) : this.inner.embedQuery(text);
  }

  embedBatch(texts: string[]): Promise<number[][]> {
    return this.blocked()
      ? Promise.resolve(texts.map(() => emptyVector(this.dimensions)))
      : this.inner.embedBatch(texts);
  }
}
