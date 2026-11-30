#!/usr/bin/env node
// Run a CI install command up to three times: `node scripts/ci-retry.mjs npm ci`.
//
// A runner's network resets a download now and then (a package's postinstall
// fetching its binary from a release asset, the registry dropping a socket),
// and one such blip used to throw away a whole job after its tests had passed.
// `npm ci` starts from an empty node_modules, so a retry is a clean install,
// and a third failure is not a flake: it fails the step with the command's own
// exit code. Use it for installs only, never to repeat a test or a check.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const ATTEMPTS = 3;

/** Seconds to wait after a failed attempt (1-based): 15, then 30. */
export function backoffSeconds(attempt) {
  return 15 * attempt;
}

/**
 * Run `command` until it succeeds or ATTEMPTS have failed. `run` returns the
 * exit status; `sleep` waits; both are injectable for tests.
 */
export function runWithRetry(command, { run, sleep, warn }) {
  let status = 1;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    status = run(command);
    if (status === 0) return 0;
    if (attempt < ATTEMPTS) {
      warn(`::warning::attempt ${attempt} of '${command.join(" ")}' failed (exit ${status}); retrying`);
      sleep(backoffSeconds(attempt));
    }
  }
  return status;
}

function runCommand(command) {
  // npm is a .cmd shim on Windows, which only a shell can start.
  const result = spawnSync(command[0], command.slice(1), { stdio: "inherit", shell: process.platform === "win32" });
  return result.status ?? 1;
}

function sleepSeconds(seconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const command = process.argv.slice(2);
  if (command.length === 0) {
    console.error("usage: node scripts/ci-retry.mjs <command> [args...]");
    process.exit(2);
  }
  process.exit(runWithRetry(command, { run: runCommand, sleep: sleepSeconds, warn: (line) => console.log(line) }));
}
