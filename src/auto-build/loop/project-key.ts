import { createHash } from "node:crypto";
import { resolve } from "node:path";

/** A short key for a project folder, the same however the path is spelled
 *  (slashes, case). The engine's per-project things that live outside the
 *  project carry it: two projects building at once must never share one. */
export function projectKey(projectDir: string): string {
  return createHash("sha256").update(resolve(projectDir).replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 16);
}
