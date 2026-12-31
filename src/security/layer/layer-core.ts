import { resolve, relative, isAbsolute } from "node:path";
import type { SecurityDecision } from "../../types.js";
import { getRuntimeConfig } from "../../config.js";
import { USER_HINTS } from "../../types.js";
import {
  CONTEXT_RESTRICTED_TOOLS,
  WORKER_CONTEXTS,
  type FileAccessMode,
  type InlineEvalPolicy,
  type ToolCallContext,
} from "./types.js";
import { evaluateFileAccess, realpathDeep, pathIsWithin, canonicalAllowForms } from "./file-access.js";
import { evaluateShellCommandAndPaths } from "./shell-path-guard.js";
import { commandedShellFor } from "./commanded-shell-turn.js";
import { getSandboxStatus } from "../../sandbox/index.js";
import { evaluateWebFetch, validateUrlWithDns } from "./network-policy.js";
import { evaluateBrowser as evaluateBrowserAction } from "./browser-egress-eval.js";
import { TOOL_PATH_ARGS, declaredPaths, destinationSpecsOf, hasCapability, ioClassOf, pathSpecsForCall, type IoClass, type PathArgSpec } from "../../tool-registry.js";
import { filesNamedInSql } from "../../tools/sql-statement-files.js";
import { sessionWorkRootOf } from "../../workspace/paths.js";
import { evaluateByIoClass as evaluateIoClassPolicy } from "./io-class-policy.js";
import { configuredLocalServicePorts, loadLocalServicePorts, liveLocalServicePorts, loadFileAccessMode, loadInlineEvalPolicy, manualRuntimeHostPorts } from "./security-config.js";
import { EgressPolicyState, updateSecurityJson } from "./egress-policy-state.js";
import { fingerprintSecurityPolicy, restoreSecurityAllowedPaths, restoreSecurityFences, snapshotSecurityRuntime, type SecurityRuntimeIdentity } from "./runtime-state.js";
import { fenceCallRefusal, type WorktreeFence } from "./worktree-fence.js";
import { holdoutCallRefusal } from "./holdout-seal.js";
import { namesAnotherComputer, notOnThisComputer, otherComputerRefusal } from "./other-computer.js";
import { evaluateDelegatedWorktreeGate } from "./delegated-worktree-gate.js";
import { selfPort, setSelfPort } from "./loopback-grant.js";

import { createLogger } from "../../logger.js";
const logger = createLogger("security.layer-core");

/**
 * Security layer that evaluates tool calls before execution.
 * Principles:
 * - Fail closed: ambiguity → block
 * - Defense in depth: multiple validation stages
 * - DNS pinning: resolve hostname, then validate resolved IP
 * - No shell metacharacters: reject, don't escape
 * - Path normalization: realpath before checking
 */
export class SecurityLayer {
  /** Port the server is running on — set at startup so SSRF can whitelist
   *  self-calls. Held by loopback-grant.ts, which the shell rules read too. */
  static get _selfPort(): string { return selfPort(); }
  static set _selfPort(port: string) { setSelfPort(port); }

  private workspace: string;
  /** The web-access policy (mode + allowlist); its setters persist and every reader shares it. */
  readonly egress = new EgressPolicyState();
  // Loopback ports the operator trusts the agent to HTTP-health-check (e.g. a
  // bridge or dev server it started). Loaded from ~/.lax/security.json. Only
  // applies to literal loopback hosts — see evaluateWebFetch.
  private localServicePorts: Set<string> = new Set();
  private sessionAllowedPaths = new Map<string, Set<string>>();
  /** Sessions working in a git worktree: the repo it was cut from is read-only to them (worktree-fence.ts). */
  private sessionFences = new Map<string, WorktreeFence>();
  fileAccessMode: FileAccessMode = "common";
  /** Pinned confinement for a hermetic evaluation (the startup self-test asserts host rules on any box); null = live. */
  private sandboxConfinedPin: boolean | null = null;
  setSandboxConfined(pin: boolean | null): void { this.sandboxConfinedPin = pin; }
  // Inline-eval (R4-11/R4-13) escape-hatch policy — independent of
  // fileAccessMode so a permissive file default can't silently open it.
  inlineEvalPolicy: InlineEvalPolicy = "refuse";

  /** Allow a path for a session (agent worktree); stored in both lexical + realpathDeep forms (canonicalAllowForms). */
  addAllowedPath(p: string, sessionId?: string): void {
    const key = sessionId || "_global";
    if (!this.sessionAllowedPaths.has(key)) this.sessionAllowedPaths.set(key, new Set());
    for (const form of canonicalAllowForms(p)) this.sessionAllowedPaths.get(key)!.add(form);
  }
  removeAllowedPath(p: string, sessionId?: string): void {
    const set = this.sessionAllowedPaths.get(sessionId || "_global");
    for (const form of canonicalAllowForms(p)) set?.delete(form);
  }
  /** Fence a session to its worktree: from now on it may read `fence.repoRoot`
   *  but change files only inside `fence.worktree`. */
  fenceToWorktree(sessionId: string, fence: WorktreeFence): void { this.sessionFences.set(sessionId, fence); }
  releaseFence(sessionId: string): void { this.sessionFences.delete(sessionId); }
  fenceOf(sessionId: string | undefined): WorktreeFence | undefined { return sessionId ? this.sessionFences.get(sessionId) : undefined; }
  /** Check if a path is in the allowed set for a session */
  private isInAllowedPaths(realPath: string, sessionId?: string): boolean {
    const check = (key: string) => {
      const paths = this.sessionAllowedPaths.get(key);
      // pathIsWithin (not bare relative().startsWith("..")): a C:-allowed path
      // must not treat a Windows D:\ / UNC target as "inside" (SC-4).
      return paths ? [...paths].some(p => pathIsWithin(p, realPath)) : false;
    };
    return check(sessionId || "_global") || check("_global");
  }

  /** Does this session own a worktree (a non-empty allowed-path set)? The
   *  isolation half of the delegated-shell containment gate. */
  private hasSessionWorktree(sessionId: string | undefined): boolean {
    const key = sessionId || "";
    return this.sessionAllowedPaths.has(key) && this.sessionAllowedPaths.get(key)!.size > 0;
  }

  /** The host half of the delegated-shell gate, as the sandbox status gives
   *  it (sandbox/index.ts delegatedShellAllowed: a worker's shell runs where
   *  the owner's chat's does, 2026-12-13). A registered work root is NOT
   *  containment: it anchors paths and the shell's cwd, and nothing fences a
   *  command's children on an unconfined host. This is the
   *  SAME allow-condition the downstream unattended-shell gate uses
   *  (unattended-shell-gate.ts), read from the same primitive, so moving the
   *  check earlier here can never block a shell the later gate would allow. */
  private delegatedShellOsContained(): boolean {
    return getSandboxStatus().delegatedShellAllowed;
  }

  /** Is a worker run's shell (delegated agent or scheduled job) effectively
   *  contained enough to run its own build/test (self-verify)? Worktree
   *  isolation AND OS containment — the exact AND enforced by the delegated-shell
   *  gate in evaluate(). Exposed so the SELF_VERIFY redirect only fires when
   *  shell is genuinely unavailable to the run (no worktree /
   *  unconfined-unacknowledged) and stays silent when it CAN run its verify. */
  delegatedShellContained(sessionId: string | undefined): boolean {
    return this.hasSessionWorktree(sessionId) && this.delegatedShellOsContained();
  }

  /**
   * Returns true if the target path is "user content" — either inside the
   * workspace/ subdir, or outside the repo entirely (e.g., ~/Documents,
   * ~/Desktop, /tmp, anywhere). Returns false if it's inside the repo but
   * outside workspace/ (= source code).
   *
   * Used by the worktree-isolation gate to allow content-creation workers
   * to write user artifacts (a powerpoint to workspace/, a doc to
   * ~/Documents) without requiring a sandbox — while still requiring one
   * for any write that would touch the agent's own running source.
   */
  private isUserContentPath(targetPath: string): boolean {
    if (!targetPath) return false;
    // Canonicalize BOTH sides before comparing. Two live failure modes:
    // (1) `startsWith(root + "/")` never matched Windows backslash paths,
    // so every repo source file classified as "user content" and delegated
    // write/edit bypassed the worktree gate; (2) a junction/symlink gives
    // one physical dir two spellings (e.g. <repo>/workspace → ~/Documents
    // junction) and classification must not depend on the spelling used.
    const abs = realpathDeep(resolve(targetPath));
    const isUnder = (root: string, p: string) => {
      const rel = relative(root, p);
      return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
    };
    // Inside workspace/ → user content
    if (isUnder(realpathDeep(this.workspace), abs)) return true;
    // Outside the repo root entirely → user content (Documents, Desktop, /tmp, etc.)
    const repoRoot = realpathDeep(resolve(this.workspace, ".."));
    if (!isUnder(repoRoot, abs)) return true;
    // Inside repo but not workspace/ → source code (src/, packages/, scripts/, ...)
    return false;
  }

  constructor(workspace: string, fileAccessMode?: FileAccessMode, inlineEvalPolicy?: InlineEvalPolicy) {
    this.workspace = resolve(workspace);
    this.fileAccessMode = fileAccessMode || loadFileAccessMode();
    this.inlineEvalPolicy = inlineEvalPolicy || loadInlineEvalPolicy();
    this.localServicePorts = loadLocalServicePorts();
    if (this.localServicePorts.size > 0) logger.info(`[security] Local service ports loaded: ${this.localServicePorts.size} ports`);
    logger.info(`[security] File access mode: ${this.fileAccessMode}`);
  }

  /** The constructor-cached ports UNION the dev-server ports read fresh from
   *  disk UNION the ports live process_start sessions hold. Fresh matters:
   *  localServicePorts loads once, so a dev server the agent starts DURING a
   *  session (app_serve_frontend → ~/.lax/dev-servers/<id>.json, or a
   *  process_start of `langgraph dev`) was invisible here for the rest of the
   *  process — it served an app and was then blocked from fetching it, same
   *  turn. Same read-per-decision rule the manualRuntimeHostPorts() call sites
   *  follow. Deliberately NOT in runtimePolicyFingerprint: that seals the
   *  OPERATOR's policy surface, and a container must not fail closed because a
   *  dev server came up on one side. */
  private effectiveLocalServicePorts(): ReadonlySet<string> {
    // The user's own grants are read fresh too: one allowed from a block's
    // notice (loopback-grant.ts allowLocalServicePort) applies to the retry.
    return liveLocalServicePorts(new Set([...this.localServicePorts, ...configuredLocalServicePorts()]));
  }

  runtimeIdentity(sessionId?: string): SecurityRuntimeIdentity {
    return snapshotSecurityRuntime(this.workspace, this.fileAccessMode, this.inlineEvalPolicy, this.sessionAllowedPaths, sessionId, this.sessionFences); }

  runtimePolicyFingerprint(): string {
    // Kill-switches + local-only/supervised toggles are sealed into the policy surface:
    // a container reading different toggles (schema-default fallback or a tampered projected
    // config) recomputes a divergent fingerprint → fails CLOSED (see rehydrateAgentRuntimeSurface).
    const { enableShell, enableHttp, enableBrowser, localOnlyMode, supervisedBrowser } = getRuntimeConfig();
    return fingerprintSecurityPolicy(this.fileAccessMode, this.inlineEvalPolicy, this.egress.mode,
      this.egress.configured, [...this.egress.allowlist], [...this.localServicePorts], String(SecurityLayer._selfPort || "7007"),
      { enableShell, enableHttp, enableBrowser, localOnlyMode, supervisedBrowser });
  }

  restoreAllowedPaths(entries: Array<{ sessionId: string; path: string }>): void {
    restoreSecurityAllowedPaths(entries, () => this.sessionAllowedPaths.clear(), (path, sessionId) => this.addAllowedPath(path, sessionId)); }

  restoreFences(entries: SecurityRuntimeIdentity["fences"]): void {
    restoreSecurityFences(entries, () => this.sessionFences.clear(), (sessionId, fence) => this.fenceToWorktree(sessionId, fence)); }

  setFileAccessMode(mode: FileAccessMode): void {
    this.fileAccessMode = mode;
    try { updateSecurityJson({ fileAccessMode: mode }); } catch { /* the runtime value stands; the file is retried on the next change */ }
    logger.info(`[security] File access mode changed to: ${mode}`);
  }

  evaluate(ctx: ToolCallContext): SecurityDecision {
    const { toolName, args } = ctx;

    // Context-based tool tiering: block tools in restricted contexts
    const callCtx = ctx.callContext || "local";
    const restricted = CONTEXT_RESTRICTED_TOOLS[toolName];
    if (restricted && restricted.includes(callCtx)) {
      return {
        allowed: false,
        reason: `Blocked: tool "${toolName}" is not allowed in ${callCtx} context`,
        userHint: USER_HINTS.policy,
      };
    }

    // Before anything below asks the disk about a path.
    const elsewhere = otherComputerRefusal(toolName, args, this.workspace, ctx.sessionId);
    if (elsewhere) return elsewhere;

    // A file a SQL statement has the database open is judged as the write tool's would be.
    if (ioClassOf(toolName) === "database" && typeof args.query === "string") {
      const opens = filesNamedInSql(args.query);
      if ("refused" in opens) return { allowed: false, reason: `Blocked: ${opens.refused}`, userHint: USER_HINTS.policy };
      for (const path of opens.files) {
        const decision = this.evaluate({ ...ctx, toolName: "write", args: { path } });
        if (!decision.allowed) return decision;
      }
    }

    // A worker run (delegated agent or scheduled job) modifying repo SOURCE (or
    // running an uncontained shell) must be worktree-isolated; user-content
    // writes and doubly-contained shells pass through. Full rationale lives in
    // the extracted gate. Judged per call: a spreadsheet read writes nothing.
    if (WORKER_CONTEXTS.has(callCtx) && (hasCapability(toolName, "shell") || hasCapability(toolName, "workspace-write", args))) {
      const blocked = evaluateDelegatedWorktreeGate(ctx, {
        hasSessionWorktree: (s) => this.hasSessionWorktree(s),
        delegatedShellOsContained: () => this.delegatedShellOsContained(),
        sandboxProofPending: () => getSandboxStatus().proofPending,
        isUserContentPath: (p) => this.isUserContentPath(p),
      });
      if (blocked) return blocked;
    }

    const fence = this.fenceOf(ctx.sessionId);
    const fenced = fence && fenceCallRefusal(fence, toolName, args, this.workspace, ctx.sessionId!);
    if (fenced) return fenced;

    // A build's sealed test suite is out of every tool call's reach, in every
    // file-access mode (holdout-seal.ts): only the harness's judge reads it.
    const sealed = holdoutCallRefusal(toolName, args, this.workspace, ctx.sessionId);
    if (sealed) return sealed;

    // File sinks are gated DECLARATIVELY: any tool opening a caller path
    // declares it in TOOL_PATH_ARGS, and every declared arg runs the same
    // evaluateFileAccess gate — covering the raw fs tools AND the structured-
    // document tools (spreadsheet/document/presentation/pdf/ocr/image/search)
    // under ONE boundary, closing the bypass where office tools (classed
    // "internal") reached the filesystem without ever hitting the file-access
    // mode. The path check is a pre-check, not a route: a tool with paths AND
    // another routing signal (extract_site_assets' url, a shell tool's
    // command) still reaches its class gate below. Only a file-class tool has
    // nothing further to judge.
    const pathArgs = TOOL_PATH_ARGS[toolName];
    const ioClass = ioClassOf(toolName);
    if (pathArgs) {
      const gated = this.evaluatePathArgs(pathArgs, args, ctx);
      if (!gated.allowed || ioClass === "file") return gated;
    }

    let decision: SecurityDecision;
    // An http-class tool addressed by URL (its row's site destination) is
    // judged by where the URL points, and a call naming none is refused: the
    // gate cannot judge a destination it cannot see. (An optional site the
    // call leaves out is not among its specs: destinationSpecsOf.)
    const site = ioClass === "http" ? destinationSpecsOf(toolName, args)?.find((d) => d.to === "site") : undefined;

    // Tools whose ARGUMENTS carry the routing signal (command, url) get an
    // explicit case; everything else falls to io-class dispatch.
    if (toolName === "browser") {
      decision = this.evaluateBrowser(args);
    } else if (toolName === "bash") {
      const command = String(args.command || "");
      // 1) command-shape vetting (denylist / obfuscation / metachars), then
      // 2) confine bash to the file-access mode — the same boundary the file
      //    tools obey — so "workspace only" means bash too. Best-effort on
      //    Windows (parses the command); the planned POSIX path adds a kernel
      //    hard-wall. Both steps live in the shared evaluateShellCommandAndPaths
      //    helper so the shell-class path (process_start) gets the identical
      //    confinement. See shell-path-guard.ts.
      decision = evaluateShellCommandAndPaths(command, {
        workspace: this.workspace,
        fileAccessMode: this.fileAccessMode,
        inlineEvalPolicy: this.inlineEvalPolicy,
        // EFFECTIVE confinement of the spawn this decision gates: bash wraps
        // its spawn via wrapSpawnForSandbox, so .confined (which folds in
        // fallback — a guarded selection that fell back to host reports
        // false) is exactly what will hold at execution time. Read fresh per
        // call so a runtime mode change takes effect without a restart.
        sandboxConfined: this.sandboxConfinedPin ?? getSandboxStatus().confined,
        allowedPathCheck: (rp, sid) => this.isInAllowedPaths(rp, sid),
        sessionId: ctx.sessionId,
        commanded: commandedShellFor(ctx),
      });
    } else if (site?.to === "site") {
      // manualRuntimeHostPorts() is read fresh per call (like the connect-time
      // re-check path) so a Settings add/remove takes effect without a restart.
      decision = evaluateWebFetch(
        this.egress.allowlist,
        this.egress.configured,
        String(SecurityLayer._selfPort || "7007"),
        String(args[site.arg] || ""),
        this.egress.mode,
        this.effectiveLocalServicePorts(),
        manualRuntimeHostPorts(),
      );
    } else {
      // ioClassOf, not the raw TOOLS table, so dynamic MCP tools resolve
      // to the http class and flow through the http gate (SSRF-checked if they
      // carry a url arg, allowed-internal otherwise) instead of the
      // not-in-registry deny.
      decision = this.evaluateByIoClass(toolName, ioClass, args, ctx);
    }

    return decision;
  }

  /** The file gate's answer for one path as `sessionId`'s own file tools get it,
   *  for a route that acts on a path a tool call of that session named. */
  evaluateFilePath(action: PathArgSpec["action"], path: string, sessionId?: string): SecurityDecision {
    if (namesAnotherComputer(path, this.workspace, sessionId)) return { allowed: false, reason: `Blocked: ${notOnThisComputer(path)}`, userHint: USER_HINTS.otherComputer };
    return evaluateFileAccess(this.workspace, this.fileAccessMode, (rp, sid) => this.isInAllowedPaths(rp, sid), action, path, sessionId);
  }

  /**
   * Gate every declared file-path argument through the file-access mode — the
   * single confinement boundary for ALL file sinks (raw fs tools and structured-
   * document tools alike), so the mode means the same thing whichever tool opens
   * the file. One blocked path blocks the call. No TOCTOU: the tools resolve the
   * raw arg via resolveAgentPath and evaluateFileAccess re-derives the identical
   * absolute path, so the validated path is byte-for-byte the opened path.
   */
  private evaluatePathArgs(
    specs: readonly PathArgSpec[],
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): SecurityDecision {
    // Collapsed family tools declare action-conditional specs (forActions).
    // Fail closed: when any conditional spec exists, the call's args.action
    // must appear in some spec's forActions — otherwise an action added to
    // the tool but not to the policy table would open paths ungated.
    let applicable: readonly PathArgSpec[] = specs;
    if (specs.some((s) => s.forActions)) {
      const action = String(args.action ?? "");
      if (!specs.some((s) => s.forActions?.includes(action))) {
        return {
          allowed: false,
          reason: `Blocked: action "${action}" has no declared path gating for this tool — add it to pathArgs in the policy table`,
          userHint: USER_HINTS.policy,
        };
      }
      applicable = pathSpecsForCall(ctx.toolName, args);
    }
    for (const spec of applicable) {
      const paths = declaredPaths(args, spec);
      if (paths === null) {
        return {
          allowed: false,
          reason: `Blocked: "${spec.arg}" holds a non-string element — every path must be a string`,
          userHint: USER_HINTS.fileSystem,
        };
      }
      for (const p of paths) {
        const decision = this.evaluateFilePath(spec.action, p, ctx.sessionId);
        if (!decision.allowed) return decision;
      }
    }
    return { allowed: true, reason: "File access allowed" };
  }

  // Browser navigate/new_tab egress pre-flight (incl. the urls[] deny-wins
  // batch) — pure logic in ./browser-egress-eval.ts; layer supplies egress state.
  private evaluateBrowser(args: Record<string, unknown>): SecurityDecision {
    return evaluateBrowserAction(args, this.egressCtx());
  }

  /** The layer's egress state as the pure policy functions read it. */
  private egressCtx() {
    return {
      egressAllowlist: this.egress.allowlist,
      egressAllowlistConfigured: this.egress.configured,
      egressMode: this.egress.mode,
      selfPort: String(SecurityLayer._selfPort || "7007"),
      localServicePorts: this.effectiveLocalServicePorts(),
      manualHostPorts: manualRuntimeHostPorts(),
    };
  }

  // Class-based dispatch for tools without a named case above (./io-class-policy.ts).
  private evaluateByIoClass(
    toolName: string,
    ioClass: IoClass | undefined,
    args: Record<string, unknown>,
    ctx: ToolCallContext,
  ): SecurityDecision {
    return evaluateIoClassPolicy(toolName, ioClass, args, ctx, {
      ...this.egressCtx(),
      workspace: this.workspace,
      fileAccessMode: this.fileAccessMode,
      inlineEvalPolicy: this.inlineEvalPolicy,
      isInAllowedPaths: (rp, sid) => this.isInAllowedPaths(rp, sid),
    });
  }

  /**
   * Async SSRF check with DNS pinning.
   * Resolves hostname to IP and validates the resolved address.
   * Call this for actual network requests (not just policy check).
   */
  async validateUrlWithDns(url: string): Promise<SecurityDecision> {
    return validateUrlWithDns(
      this.egress.allowlist,
      this.egress.configured,
      String(SecurityLayer._selfPort || "7007"),
      url,
      this.egress.mode,
      this.effectiveLocalServicePorts(),
      manualRuntimeHostPorts(),
    );
  }
}
