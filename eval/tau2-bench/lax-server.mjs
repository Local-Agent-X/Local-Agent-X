#!/usr/bin/env -S npx tsx
// One isolated LAX server for one tau2-bench simulation. lax_agent.py starts
// this (tsx: the isolated-server launcher imports LAX sources), reads the
// `LAX_READY {json}` line for the address and token, and closes stdin when the
// simulation ends; the server is then stopped and its temp dirs removed.
//
//   npx tsx eval/tau2-bench/lax-server.mjs --provider qwen
//
// --provider is a label from eval/op-outcomes/providers.json. A fresh data dir
// and an empty workspace per simulation, so nothing one conversation leaves in
// memory or sessions reaches the next one, and the user's ~/.lax is never read
// beyond the provider credential (eval/op-outcomes/isolated.mjs).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRigTarget } from "../op-outcomes/isolated.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const i = process.argv.indexOf("--provider");
const provider = i >= 0 ? process.argv[i + 1] : "qwen";
// A simulation with a local model can run for an hour; the probe backstop must
// outlast it. The parent-death watchdog reaps an orphan sooner.
const MAX_LIFETIME_MS = 4 * 60 * 60_000;

// resolveRigTarget's own progress lines go to stderr: stdout carries only the
// ready line the adapter parses.
const log = console.log;
console.log = (...args) => console.error(...args);
// Only --provider is passed on: --live (the user's own server) is never right
// for a scored run, since every conversation would land in their real chats.
const server = await resolveRigTarget({
  repoRoot,
  argv: ["--provider", provider],
  seedWorkspace: "",
  maxLifetimeMs: MAX_LIFETIME_MS,
});

let stopping = false;
async function shutdown(code) {
  if (stopping) return;
  stopping = true;
  try {
    await server.stop();
  } finally {
    server.cleanup?.();
    process.exit(code);
  }
}
process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));
process.on("SIGTERM", () => shutdown(143));
process.on("SIGINT", () => shutdown(130));
process.stdin.resume();

log(`LAX_READY ${JSON.stringify({ baseUrl: server.baseUrl, headers: server.headers, model: server.model, dataDir: server.dataDir })}`);
