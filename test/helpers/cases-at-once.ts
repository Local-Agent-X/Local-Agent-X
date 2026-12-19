// How many heavy test cases may run side by side on this machine. A case that
// boots a server or a tsx child is CPU-bound for seconds, and its fixtures
// hold fixed wall-clock deadlines (a 60 s health wait, a 15 s recovery wait).
// Five such cases at once on a 4-core CI runner missed those deadlines
// (2026-12-19, restart-proof on Windows, qualification isolation on Ubuntu),
// so the width comes from the cores: `coresPerCase` of them per case, at
// least one, at most vitest's default of five.
import { availableParallelism } from "node:os";

export function casesAtOnce(coresPerCase: number, cores = availableParallelism()): number {
  return Math.max(1, Math.min(5, Math.floor(cores / coresPerCase)));
}
