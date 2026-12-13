/**
 * The time limit for a test that does real work through other programs: real
 * git repos, worktrees and merges, a real `npm run`. The suite's default
 * (15 s, vitest.config.ts) is for tests that stay in-process.
 *
 * What it is for: catching a HANG (git waiting on a lock, a process that
 * never exits), not measuring speed. Such a test is slow by its count of
 * program starts, ~60 ms each on Windows: a worker merge cycle is ~25 git
 * runs. Alone the slowest of them take ~10 s; under a parallel full run with
 * another suite on the machine they reached 34 s (2026-12-12), and the 15 s
 * default failed them for being busy, not broken.
 *
 * When a test passes this limit, do not raise it. A real-process test that
 * takes over a minute is hung, or ran on a machine too loaded for its result
 * to mean anything: find which, from the run's own timings (GIT_TRACE_PERFORMANCE
 * set to a file times every git call). A test that is slow by design is made
 * faster by starting fewer programs, which every real merge then gains too.
 */
export const REAL_PROCESS_TEST_TIMEOUT_MS = 60_000;
