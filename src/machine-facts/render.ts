/**
 * The machine facts as the model reads them: each fact with what it means
 * for a plan, so it is used when choosing an approach rather than learned
 * from a failure. Pure; chat (system-prompt-builder.ts) and every spawned
 * agent and build worker (server/handler-events.ts) render the same text.
 */
import type { MachineFactsFile } from "./store.js";
import type { ProbedFacts } from "./probe.js";

const SMART_APP_CONTROL =
  "Smart App Control is ON. Windows refuses to run programs and native addons that are not signed and widely known: " +
  "anything compiled on this machine, and most npm native addons (`.node` files). There is no per-program exception, " +
  "not even for the owner, so retrying, asking for approval or buying code signing is not the way through. " +
  "Choose an approach that needs no new native binary: an already-signed runtime (node, python, powershell) " +
  "calling vendor-signed libraries, or a pure JS/WASM package.";

const SMART_APP_CONTROL_EVAL =
  "Smart App Control is in evaluation mode: Windows may switch it on and then block programs compiled on this machine. " +
  "Prefer approaches that need no new native binary.";

function gitLine(id: ProbedFacts["gitIdentity"]): string | null {
  if (!id || id === "set") return null;
  const missing = id === "missing" ? "user.name and user.email" : id === "no-name" ? "user.name" : "user.email";
  return `git has no global ${missing}, so \`git commit\` fails with "Author identity unknown". ` +
    "Set it inside the project (`git config user.name ...`, `git config user.email ...`, no `--global`) before its first commit; " +
    "sandboxed commands run as a separate user, so only a project-level identity reaches them.";
}

function versionOf(line: string): string {
  return /\d+(?:\.\d+)+/.exec(line)?.[0] ?? "installed";
}

function toolsLines(p: ProbedFacts): string[] {
  const entries = Object.entries(p.tools);
  const found = entries.filter(([, v]) => v).map(([k, v]) => `${k} ${versionOf(v!)}`);
  const missing = entries.filter(([, v]) => !v).map(([k]) => k);
  const lines = [`Installed: ${found.join(", ") || "nothing checked was found"}.`];
  if (missing.length) lines.push(`Not found on PATH: ${missing.join(", ")}.`);
  if (p.tools.python && p.pythonPath) lines.push(`Bare \`python\` is ${p.pythonPath}; if that is a virtual environment or a store alias, call the interpreter you mean by its full path.`);
  if (p.androidSdk) lines.push(`The Android SDK is installed (ANDROID_HOME is set)${p.tools.gradle ? "" : "; there is no global Gradle, so use the project's Gradle wrapper"}.`);
  return lines;
}

function probedLines(p: ProbedFacts): string[] {
  const lines: string[] = [];
  if (p.smartAppControl === "on") lines.push(SMART_APP_CONTROL);
  if (p.smartAppControl === "evaluation") lines.push(SMART_APP_CONTROL_EVAL);
  const git = gitLine(p.gitIdentity);
  if (git) lines.push(git);
  if (p.elevated === false) lines.push("LAX runs without administrator rights: anything that needs them raises a Windows prompt only the owner can approve.");
  lines.push(...toolsLines(p));
  return lines;
}

/** The section text, or "" when nothing is known yet. */
export function renderMachineFacts(facts: MachineFactsFile): string {
  const lines = facts.probed ? probedLines(facts.probed) : [];
  const seen = facts.seen.map((s) =>
    `${s.what}: ${s.count} time${s.count === 1 ? "" : "s"}, last ${s.lastSeen.slice(0, 10)} (\`${s.example}\`).${s.advice ? ` ${s.advice}` : ""}`);
  if (!lines.length && !seen.length) return "";
  const head = facts.probed ? `Checked ${facts.probed.at.slice(0, 10)}, outside the sandbox.` : "Not checked yet.";
  return [
    "## This machine",
    `${head} Plan around these before choosing an approach. When the machine blocks an approach, change the approach; don't look for a way past the block or ask the owner to lift it.`,
    ...lines.map((l) => `- ${l}`),
    ...(seen.length ? ["Seen blocking commands on this machine:", ...seen.map((l) => `- ${l}`)] : []),
  ].join("\n");
}
