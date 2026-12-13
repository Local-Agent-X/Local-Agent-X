/**
 * `scratch_checkout` — a scratch checkout of any commit or branch of a git repository,
 * for running a suite on another commit, combining branches, or trying
 * something away from the user's folder (scratch-checkout.ts). The shell's
 * `git worktree add` is refused and points here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ToolDefinition, ToolResult } from "../types.js";
import { operationIdOf, sessionIdOf } from "../tool-execution/internal-args.js";
import { resolveAgentPath, sessionWorkRootOf } from "../workspace/paths.js";
import { installLockfileDependencies } from "./worktree-deps.js";
import { createScratchCheckout, removeScratchCheckout, scratchCheckoutsOf, type ScratchCheckout } from "./scratch-checkout.js";

function err(content: string): ToolResult { return { content, isError: true }; }

const LIFETIME =
  "It is yours for this chat: remove it with action \"remove\" when you are done. "
  + "Removing is refused while it would lose work (uncommitted changes, or commits no branch holds). "
  + "One left at a restart is removed then if that loses nothing, and otherwise kept and reported to the user.";

function describe(c: ScratchCheckout): string {
  return `${c.path.replace(/\\/g, "/")}: ${c.branch ? `branch ${c.branch}` : "detached"} at ${c.commit.slice(0, 10)} (${c.ref})`;
}

async function create(args: Record<string, unknown>, sessionId: string, signal?: AbortSignal): Promise<ToolResult> {
  const repoArg = typeof args.repo === "string" && args.repo.trim() ? args.repo.trim() : null;
  const repoDir = repoArg ? resolveAgentPath(repoArg, sessionId) : sessionWorkRootOf(sessionId);
  if (!repoDir) return err("Name the repository with `repo`: a folder inside a git checkout.");
  const made = createScratchCheckout({
    sessionId, repoDir,
    ref: typeof args.ref === "string" ? args.ref : undefined,
    branch: typeof args.branch === "string" ? args.branch : undefined,
  });
  if (!made.ok) return err(made.error);
  const c = made.checkout;
  let deps = "";
  if (args.install !== false && existsSync(join(c.path, "package-lock.json"))) {
    const r = await installLockfileDependencies(c.path, operationIdOf(args) ?? sessionId, signal, "worktree-deps");
    deps = r.ok
      ? " `npm ci` installed its own node_modules."
      : ` Its dependencies are NOT installed: \`npm ci\` failed (${r.why}). Never link another checkout's node_modules into it: tests would run the other checkout's code.`;
  }
  return { content: `Checked out ${describe(c)}.${deps} ${LIFETIME}` };
}

export const scratchCheckoutTool: ToolDefinition = {
  name: "scratch_checkout",
  description:
    "Make a scratch checkout of any commit or branch of a git repository, to run tests on another commit, put branches "
    + "together, or try something without touching the user's folder. action \"create\" checks out `ref` (default HEAD) of "
    + "the repository `repo` is in (default your work folder), detached, or on a new branch named by `branch`, and installs "
    + "its npm dependencies from its lockfile (install=false skips that). \"list\" shows this chat's checkouts; \"remove\" "
    + "removes one by `path`, refused while that would lose work. Use this instead of `git worktree add`.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "list", "remove"] },
      repo: { type: "string", description: "create: a folder inside the git repository to check out (default: your work folder)." },
      ref: { type: "string", description: "create: the commit, branch or tag to check out (default HEAD)." },
      branch: { type: "string", description: "create: cut this new branch at `ref` and check it out, instead of a detached checkout." },
      install: { type: "boolean", description: "create: run `npm ci` when the checkout has a package-lock.json (default true)." },
      path: { type: "string", description: "remove: the checkout's folder, as create or list gave it." },
    },
    required: ["action"],
  },
  async execute(args, signal) {
    const sessionId = sessionIdOf(args);
    if (!sessionId) return err("scratch_checkout needs a session.");
    if (args.action === "create") return create(args, sessionId, signal);
    if (args.action === "list") {
      const list = scratchCheckoutsOf(sessionId);
      return { content: list.length ? list.map(describe).join("\n") : "This chat has no checkouts." };
    }
    if (args.action === "remove") {
      if (typeof args.path !== "string" || !args.path.trim()) return err("remove needs `path`.");
      const r = await removeScratchCheckout(sessionId, args.path.trim());
      return r.ok ? { content: `Removed ${args.path.trim()}.` } : err(r.error);
    }
    return err("action must be create, list or remove.");
  },
};
