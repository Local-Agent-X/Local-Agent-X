/**
 * The machine facts as the model reads them: only what would trip a plan on
 * this computer, each with what to do instead, and nothing for what is fine.
 * A clean machine renders nothing. The model can check anything else itself
 * when its approach depends on it (config/agent-rules.md); this is what it
 * would otherwise relearn in every project. Pure; code sessions
 * (system-prompt-builder.ts) and every spawned agent and build worker
 * (server/handler-events.ts) render the same text.
 */
import type { MachineFactsFile, SeenRefusal } from "./store.js";
import type { ProbedFacts } from "./probe.js";

const SMART_APP_CONTROL =
  "Smart App Control is ON: Windows blocks programs compiled here and most native addons (`.node`), with no " +
  "per-program exception. Use approaches that need no new native binary (node/python calling vendor-signed " +
  "libraries, or JS/WASM packages).";

const SMART_APP_CONTROL_EVAL =
  "Smart App Control is in evaluation mode and may start blocking programs compiled here. Prefer approaches that need no new native binary.";

const GIT_IDENTITY =
  "No git identity is set, so commits fail with \"Author identity unknown\". Set user.name and user.email inside " +
  "the project (not --global) before its first commit.";

/** A bare `python` worth warning about: a virtual environment, conda, or the Microsoft Store alias. */
const ODD_PYTHON = /venv|conda|WindowsApps/i;

function probedLines(p: ProbedFacts): string[] {
  const lines: string[] = [];
  if (p.smartAppControl === "on") lines.push(SMART_APP_CONTROL);
  if (p.smartAppControl === "evaluation") lines.push(SMART_APP_CONTROL_EVAL);
  if (p.gitIdentity && p.gitIdentity !== "set") lines.push(GIT_IDENTITY);
  if (p.tools.python && p.pythonPath && ODD_PYTHON.test(p.pythonPath)) {
    lines.push(`Bare \`python\` is ${p.pythonPath}; call the interpreter you mean by its full path.`);
  }
  if (p.androidSdk && !p.tools.gradle) lines.push("The Android SDK is installed but Gradle is not on PATH: use the project's Gradle wrapper.");
  return lines;
}

/** A recorded block, with its advice unless a probed line already says it. */
function seenLine(s: SeenRefusal, probed: ProbedFacts | undefined): string {
  const covered = probed?.smartAppControl === "on" && /Application Control/.test(s.what);
  const advice = s.advice && !covered ? ` ${s.advice}` : "";
  return `Blocked here before: ${s.what} (${s.count}×, last ${s.lastSeen.slice(0, 10)}, \`${s.example}\`).${advice}`;
}

/** The section text, or "" when nothing would trip a plan. */
export function renderMachineFacts(facts: MachineFactsFile): string {
  const lines = [
    ...(facts.probed ? probedLines(facts.probed) : []),
    ...facts.seen.map((s) => seenLine(s, facts.probed)),
  ];
  if (!lines.length) return "";
  return ["## This machine", ...lines.map((l) => `- ${l}`)].join("\n");
}
