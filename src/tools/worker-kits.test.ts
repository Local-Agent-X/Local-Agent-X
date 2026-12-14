import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { policyRowOf, toolsTagged } from "../tool-registry.js";
import { CODING_KIT, WORKER_KITS, type WorkerKind } from "./tool-kits.js";
import { unavailableToolsNamed } from "../canonical-loop/public/unavailable-tool-hint.js";

// The modules whose refusals a run holding the shell can be given: the shell
// policy and its detectors, the rm and delete gates, the secret routes, and
// the shell tool itself (its timeout). A refusal whose advice names a tool
// the run does not hold fails twice: on 2026-12-11 four spawned Coders were
// told "use delete_file" and "use process_start" and held neither.
const SHELL_REFUSAL_SOURCES = [
  "src/security/layer/shell-policy.ts",
  "src/security/layer/shell-path-guard.ts",
  "src/security/layer/shell-command-rules.ts",
  "src/security/layer/shell-detectors.ts",
  "src/security/layer/ip-classification.ts",
  "src/tool-execution/unnamed-delete-gate.ts",
  "src/tool-execution/verify-shell-deletes.ts",
  "src/tool-execution/trashed-target.ts",
  "src/tool-execution/secret-env-approval.ts",
  "src/tool-execution/stored-secret-route.ts",
  "src/tools/shell-tool.ts",
  "src/tools/shell-secret-env.ts",
];

/** Words in those messages shaped like a tool name that name something else. */
const NOT_TOOLS: Readonly<Record<string, string>> = {
  save_to: "http_request's argument for a download's path",
  secret_env: "bash's argument naming the secrets a command gets",
  use_secret: "the approval fingerprint's name for a secret's use",
  tool_progress: "the event the shell streams its output on",
  session_id: "the id process_start returns",
};

/** Tools the shell's refusals (or its own description) name that a kind does
 *  not hold, each with why its job does without: the message's other advice,
 *  or reporting the need, is the way out. */
const FOR_THE_USER: Readonly<Record<string, string>> = {
  app_serve_backend: "serves an app's backend for the user; a worker starts its dev server with process_start, the refusal's first advice",
  generate_image: "makes media for the user, not a worker's job",
  generate_video: "makes media for the user, not a worker's job",
  connector_create: "connects an account for the user; a worker reports that it needs one",
  request_secret: "asks the user for a secret; a worker runs unattended and reports that it needs one",
  request_secrets: "asks the user for secrets; a worker runs unattended and reports that it needs them",
};
// A worker works in a worktree of its own, fenced to it, and the merge gate
// checks the base out for it; a scratch checkout is the main chat's.
const OWN_WORKTREE: Readonly<Record<string, string>> = {
  scratch_checkout: "a worker already works in a worktree of its own, and the merge gate checks out the base for it",
};
const DECLINED: Readonly<Record<"code" | "review", Readonly<Record<string, string>>>> = {
  code: { ...FOR_THE_USER, ...OWN_WORKTREE },
  review: {
    ...FOR_THE_USER,
    ...OWN_WORKTREE,
    edit: "a reviewer changes nothing it reviews; a probe it wrote it rewrites with write",
    bulk_replace: "a reviewer changes nothing it reviews",
    http_request: "a reviewer judges the branch on this machine; a local server it reaches with the shell",
    browser: "a spawned reviewer judges the diff and its tests; a build's reviewer, which checks a running UI, holds it (chunk-runner.ts)",
  },
};

/** Text of every string in a source file: literals and template pieces. */
function stringsIn(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
    node.forEachChild(visit);
  };
  visit(source);
  return out;
}

const refusalText = SHELL_REFUSAL_SOURCES.flatMap(stringsIn).join("\n");
const isTool = (name: string) => !!policyRowOf(name);
const KINDS = Object.keys(WORKER_KITS) as WorkerKind[];
const holdsShell = (kind: WorkerKind) => toolsTagged("shell").some((name) => WORKER_KITS[kind].tools.includes(name));

describe("worker kinds", () => {
  it("every tool a kit names is a tool, held once", () => {
    for (const kind of KINDS) {
      const { tools, reach } = WORKER_KITS[kind];
      expect(tools.filter((name) => !isTool(name)), kind).toEqual([]);
      expect(reach.filter((name) => !isTool(name)), kind).toEqual([]);
      expect(new Set(tools).size, kind).toBe(tools.length);
    }
  });

  it("only code changes files beyond notes and probes; only code and review hold the shell", () => {
    expect(KINDS.filter(holdsShell).sort()).toEqual(["code", "review"]);
    const edits = toolsTagged("file-edit");
    expect(KINDS.filter((kind) => WORKER_KITS[kind].tools.some((name) => edits.includes(name)))).toEqual(["code"]);
    expect(WORKER_KITS["read-only"].tools.some((name) => toolsTagged("file-write", "file-delete", "web-search", "web-read").includes(name))).toBe(false);
  });

  it("code holds the whole coding kit; research reaches the web", () => {
    for (const name of CODING_KIT) expect(WORKER_KITS.code.tools).toContain(name);
    expect(WORKER_KITS.research.tools.some((name) => toolsTagged("web-search").includes(name))).toBe(true);
    expect(WORKER_KITS.research.tools.some((name) => toolsTagged("web-read").includes(name))).toBe(true);
  });
});

describe("a shell refusal names only tools that exist, and that a worker with the shell holds", () => {
  it("every tool-shaped name in a shell refusal is a registered tool or a known argument", () => {
    const named = [...new Set([...refusalText.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)].map((m) => m[1]!))];
    // process_stop, named as the way to end a background server, was no tool.
    expect(named.filter((name) => !isTool(name) && !(name in NOT_TOOLS))).toEqual([]);
  });

  for (const kind of ["code", "review"] as const) {
    it(`${kind}: holds or reaches every tool the shell's refusals send it to, or says why not`, () => {
      const held = new Set([...WORKER_KITS[kind].tools, ...WORKER_KITS[kind].reach]);
      const missing = unavailableToolsNamed(refusalText, isTool, (name) => held.has(name) || name in DECLINED[kind]);
      expect(missing).toEqual([]);
    });

    it(`${kind}: every tool it declines is still named by a refusal, and not one it holds`, () => {
      const named = unavailableToolsNamed(refusalText, isTool, () => false);
      const held = new Set([...WORKER_KITS[kind].tools, ...WORKER_KITS[kind].reach]);
      for (const name of Object.keys(DECLINED[kind])) {
        expect(named, name).toContain(name);
        expect(held.has(name), name).toBe(false);
      }
    });
  }
});
