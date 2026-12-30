// The run rules decide what the Ari engine decided. Both are driven with the
// same calls: every gated tool with every action and label, then long runs of
// random calls, so the refusal count and the restricted state are compared too.
//
// Three differences are meant, and are left out of the comparison:
//   - a shell command under taint: LAX judges its bytes first and clears the
//     labels (taintedShellBlockReason). The engine still refused process_list,
//     process_status and process_kill, which carry no command.
//   - a restricted run's fetch with over 100 query parameters: the engine meant
//     to refuse it, and its next line overwrote the answer.
//   - ari_file called with no action, which the engine read by its raw `path`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ariEvaluate, readKernelQuarantine, releaseAriKernelScope, startAriKernel, stopAriKernel } from "../ari-kernel/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { ariActionOf } from "../tool-registry.js";
import { judgeByRun, releaseRunRules, runRestriction } from "./run-rules.js";

const LABELS = [[], ["web"], ["rag"], ["credential"], ["user-provided"], ["web", "rag"]];
const gated = Object.entries(TOOL_POLICIES).filter(([, row]) => row.kernel && row.kernel !== "internal").map(([name]) => name);
const isShell = (name: string) => TOOL_POLICIES[name]?.kernel === "shell";

function callsOf(name: string): Record<string, unknown>[] {
  const spec = TOOL_POLICIES[name]?.ariAction;
  const base = { url: "https://e.example/a?b=1", command: "echo hi" };
  return typeof spec === "object" ? [...(name === "ari_file" ? [] : [base]), ...spec.writes.map((w) => ({ ...base, [spec.arg]: w }))] : [base];
}

let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lax-agree-"));
  expect(await startAriKernel(join(dir, "ari-audit.db"), undefined, true)).toBe(true);
});
afterAll(() => { stopAriKernel(); rmSync(dir, { recursive: true, force: true }); });

async function disagreement(toolName: string, args: Record<string, unknown>, labels: string[], runId: string): Promise<string | null> {
  const old = await ariEvaluate(toolName, ariActionOf(toolName, args), args, labels, runId);
  const now = judgeByRun({ toolName, args, taintLabels: labels, runId });
  const held = [readKernelQuarantine(runId, false) !== null, runRestriction(runId) !== null];
  if (old.allowed === now.allowed && held[0] === held[1]) return null;
  return `${toolName} ${JSON.stringify(args)} [${labels}] engine: ${old.reason} | rules: ${now.reason} | restricted ${held}`;
}
const end = (runId: string) => { releaseAriKernelScope(runId); releaseRunRules(runId); };

describe("the run rules against the engine they replace", () => {
  it("agree on every tool, action and label", async () => {
    const found: (string | null)[] = [];
    for (const name of [...gated, "mcp_server_do", "no_such_tool"]) {
      for (const args of callsOf(name)) for (const labels of isShell(name) ? [[]] : LABELS) {
        found.push(await disagreement(name, args, labels, "one"));
        end("one");
      }
    }
    expect(found.length).toBeGreaterThan(300);
    expect(found.filter(Boolean)).toEqual([]);
  });

  it("agree through long runs, restricted or not", async () => {
    let seed = 20261229;
    const pick = <T,>(from: readonly T[]): T => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return from[Math.floor((seed / 0x7fffffff) * from.length)] ?? from[0]!;
    };
    let restricted = 0;
    for (let run = 0; run < 200; run++) {
      const id = `random-${run}`;
      for (let i = 0; i < 30; i++) {
        const name = pick(gated);
        const args: Record<string, unknown> = { ...pick(callsOf(name)), url: pick(["https://e.example", "https://e.example/?a=1", "not a url?x"]) };
        for (const spec of TOOL_POLICIES[name]?.pathArgs ?? []) args[spec.arg] = pick(["a.txt", "src/x.ts", "~/.ssh/id_rsa", ".env"]);
        expect(await disagreement(name, args, isShell(name) ? [] : pick(LABELS), id)).toBeNull();
      }
      if (runRestriction(id)) restricted++;
      end(id);
    }
    expect(restricted).toBeGreaterThan(20);
  });
});
