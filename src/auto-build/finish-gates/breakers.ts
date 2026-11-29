/**
 * The break-it agents the finish gates send at the whole app: the /greenfield
 * skill's finish gates (references/gates.md, sections 2-4), which LAX's engine
 * never ran. A build "complete" at its last chunk had no hostile, unlucky or
 * auditing eye on the whole app, and no security or quality pass (label-check,
 * 2026-11-23); the same app built under that skill had all four, and they
 * found a cross-tab privacy leak, a missing timeout and 61 quotes cut without
 * a mark.
 *
 * Each persona is one `finish-breaker` agent (agents/chunk-runner.ts: read,
 * search, shell, no edit; its writes fenced to the probe folder) over the
 * finished app, told what to hunt for. It answers with a FINDINGS block, one
 * line per finding with its severity and its reach. Critical, high and
 * medium findings someone using the app can reach are fixed
 * (finish-gates/run.ts); low ones, and any the app as built cannot meet, are
 * listed. Without reach, label-check-grok's hostile agent rated "a second tab"
 * and "a Cyrillic letter in your own medication list" high on a one-person
 * phone app, and each became fix work that found more (2026-11-27).
 */

import { rmSync } from "node:fs";
import { join } from "node:path";
import { runChunkAgent, SKEPTIC_PROBE_DIR } from "../agents/chunk-runner.js";
import { clearLeftoverProbes } from "../agents/leftover-probes.js";

export type Severity = "critical" | "high" | "medium" | "low";

export interface BreakerFinding {
  severity: Severity;
  text: string;
  /** Whether someone using the app as built can cause it. Absent on findings
   *  saved before it existed: those read as reachable, as they were treated. */
  reach?: "reachable" | "unreachable";
  /** Who causes it and how, or what it needs that the app does not have. */
  reachWhy?: string;
}

/** A finding the fix chunks may take on: one the app as built can meet. */
export const isReachable = (f: BreakerFinding): boolean => f.reach !== "unreachable";

export interface BreakerResult {
  persona: string;
  /** not-run: the agent never answered (crash, timeout, cancel) or gave no
   *  FINDINGS block; the run says that persona did not check the app. */
  status: "ran" | "not-run";
  findings: BreakerFinding[];
  /** not-run: why. */
  note?: string;
}

export interface Persona {
  name: string;
  hunt: string;
}

export const PERSONAS: readonly Persona[] = [
  {
    name: "hostile",
    hunt: "Attack it as someone who wants it to misbehave: crafted and oversized input, injection into anything " +
      "parsed or rendered, spoofed or hidden text, a second tab or window, data that leaves the device when " +
      "the spec says it must not, secrets in the code or logs. Include a security review: permissions, what " +
      "each network call sends and to whom, what is stored and where.",
  },
  {
    name: "unlucky",
    hunt: "Use it as someone things go wrong for: the network drops mid-request, storage is full or unreadable, " +
      "a permission is denied then granted, a slow service never answers, the app is closed or reloaded " +
      "mid-flow, empty and huge lists. Every failure must tell the person what happened and leave nothing " +
      "half-done or lost.",
  },
  {
    name: "auditor",
    hunt: "Hold the app to its own word: every claim in spec/, README and the UI against what the code does, " +
      "data copied from a source against that source, a rule stated in the constitution that nothing enforces, " +
      "a test that cannot fail. Cite the line of spec it breaks.",
  },
  {
    name: "quality",
    hunt: "Review the code as the next maintainer: duplicated logic that will drift, dead code, a module doing " +
      "two jobs, a file or function past the project's size rules, error handling that swallows failures, " +
      "unhandled promise rejections, names that mislead.",
  },
  {
    name: "design",
    hunt: "Hold the look and feel to spec/design.md (and the constitution's words on it), from the code that draws " +
      "the screens: colors, type and spacing that are hard-coded where the design names tokens, a screen that " +
      "ignores the layout or the states the design gives (empty, loading, error), text a person cannot read or " +
      "tap at phone size, a control with no label. You read code, you do not see the screen: say so when a " +
      "finding needs eyes on a device to confirm. No spec/design.md: report that as the one finding.",
  },
];

const MAX_FINDINGS = 12;

export function buildBreakerTask(persona: Persona): string {
  return (
    `The app in this project says it is finished. Its spec is in \`spec/\`. Your angle: **${persona.name}**.\n\n` +
    `${persona.hunt}\n\n` +
    `Read the code, run the app's tests and your own probes, and show each finding: the input or case, ` +
    `file:line, and how you showed it. A finding you ran beats one you traced. Report only what you found ` +
    `from your angle; do not fix anything.\n\n` +
    `Grade each finding against this app as it is built and shipped, from spec/: the platform it runs on, who ` +
    `uses it, where its input comes from. Reachable means someone in that picture can cause it (the person ` +
    `using it, a network or service it talks to, a file or photo it is handed). Unreachable means it needs ` +
    `something the app does not have: a second tab or window on a phone app, a person typing a trick into ` +
    `their own data against themselves, a call no screen makes. Report unreachable findings too; they are ` +
    `listed for the owner, not fixed. Severity is how bad it is when it happens.\n\n` +
    `End by calling breaker_findings with what you found, most serious first, at most ${MAX_FINDINGS}: each ` +
    `with its severity, its reach and what breaks (the input or case, file:line, how you showed it). An empty list when ` +
    `nothing broke.`
  );
}

export interface RunBreakersInput {
  projectDir: string;
  signal?: AbortSignal;
  parentSessionId?: string;
  parentOpId?: string;
  /** Test seam: the agent call. */
  run?: typeof runChunkAgent;
}

/** Every persona at once over the finished app. The probe folder is shared and
 *  removed when the last one finishes. */
export async function runBreakers(input: RunBreakersInput): Promise<BreakerResult[]> {
  const run = input.run ?? runChunkAgent;
  const probes = join(input.projectDir, SKEPTIC_PROBE_DIR);
  const ownFolder = clearLeftoverProbes(input.projectDir, SKEPTIC_PROBE_DIR);
  try {
    return await Promise.all(PERSONAS.map(async (persona): Promise<BreakerResult> => {
      const ask = () => run({
        role: "finish-breaker",
        task: buildBreakerTask(persona),
        title: `Break it (${persona.name}): the finished app`,
        projectDir: input.projectDir,
        signal: input.signal,
        parentSessionId: input.parentSessionId,
        parentOpId: input.parentOpId,
      });
      // What it delivered stands however its run then ended. One that
      // delivered nothing is asked once more, like a skeptic that did not answer.
      let result = await ask();
      if (!result.breakerFindings && !input.signal?.aborted) result = await ask();
      if (result.breakerFindings) return { persona: persona.name, status: "ran", findings: result.breakerFindings.findings.slice(0, MAX_FINDINGS) };
      const why = result.exitCode !== 0 ? `did not finish (exit ${result.exitCode}${result.error ? `: ${result.error}` : ""})` : "ended its run without reporting its findings";
      return { persona: persona.name, status: "not-run", findings: [], note: why };
    }));
  } finally {
    if (ownFolder) rmSync(probes, { recursive: true, force: true });
  }
}
