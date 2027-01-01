// Undo what a test's outputs remembered, under every source the masks use.
import { GUESSED_SOURCE, knownSecretValues, sessionOutputSource, unregisterRedactedSecretValue } from "../security/secrets/index.js";
import { sourceOfFile } from "./command-files.js";

export function forgetValues(files: Iterable<string>, sessions: Iterable<string>, keep: ReadonlySet<string> = new Set()): void {
  const sources = [undefined, GUESSED_SOURCE, ...[...files].map(sourceOfFile), ...[...sessions].map(sessionOutputSource)];
  for (const value of knownSecretValues()) if (!keep.has(value)) for (const source of sources) unregisterRedactedSecretValue(value, source);
}
