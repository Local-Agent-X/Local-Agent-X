import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { USER_HINTS } from "./types.js";
import { AGENT_DENIED_ENDPOINTS, COMMANDED_DENIED_ENDPOINTS, agentDeniedRouteFor, endpointUnder } from "./rbac-agent-denials.js";
import { selectTools } from "./tools/tool-kits.js";

/**
 * Basic RBAC (Role-Based Access Control)
 *
 * Replaces the single shared bearer token with scoped tokens that have
 * explicit permissions. Each token is tied to a role with defined capabilities.
 *
 * Roles:
 * - operator: Full access (all tools, secrets management, audit)
 * - user: Chat + safe tools only (no secrets management, limited shell)
 * - readonly: Read-only access (view sessions, audit logs, health)
 * - agent: In-process agent self-call principal — chat + benign self-calls,
 *   but denied every sensitive sink and self-gating control (rbac-agent-denials.ts)
 *
 * Tokens are stored in ~/.lax/tokens.json with hashed values.
 * The original shared token from config.json becomes the "operator" token.
 */

export type Role = "operator" | "user" | "readonly" | "agent";

export interface TokenEntry {
  id: string;          // Short identifier
  name: string;        // Human label (e.g., "Laptop token", "CI token")
  role: Role;
  tokenHash: string;   // SHA-256 hash of the actual token (never store plaintext)
  createdAt: number;
  lastUsed?: number;
  expiresAt?: number;  // Optional expiry (epoch ms)
}

export interface RBACDecision {
  allowed: boolean;
  role: Role;
  reason: string;
  /** Plain-English user-facing summary; see SecurityDecision.userHint. */
  userHint?: string;
}

// Permissions per role
const ROLE_PERMISSIONS: Record<Role, {
  canChat: boolean;
  canManageSecrets: boolean;
  canViewAudit: boolean;
  canManageTokens: boolean;
  allowedTools: string[] | "*";    // "*" = all tools
  deniedEndpoints: readonly string[];  // API paths that are denied
}> = {
  operator: {
    canChat: true,
    canManageSecrets: true,
    canViewAudit: true,
    canManageTokens: true,
    allowedTools: "*",
    deniedEndpoints: [],
  },
  user: {
    canChat: true,
    canManageSecrets: false,
    canViewAudit: false,
    canManageTokens: false,
    // No egress tools, no secrets, no browser — operator only
    // Users can read/write local files and use memory, but can't send data externally
    // bash is allowed but SecurityLayer blocks network tools within it
    allowedTools: selectTools({
      tags: ["file-read", "file-write", "file-edit", "shell", "memory-search", "memory-facts"],
      plus: {
        memory_save: "appends to the daily log",
        memory_reflect: "refreshes what memory concludes from what it holds",
      },
    }),
    deniedEndpoints: ["/api/secrets", "/api/audit", "/api/tokens"],
  },
  readonly: {
    canChat: false,
    canManageSecrets: false,
    canViewAudit: true,
    canManageTokens: false,
    allowedTools: [],
    deniedEndpoints: ["/api/chat", "/api/secrets"],
  },
  agent: {
    canChat: true,
    canManageSecrets: false,
    canViewAudit: false,
    canManageTokens: false,
    // HTTP endpoint gating is the control here; tool dispatch is governed
    // elsewhere, so "*" keeps the agent loop's benign self-calls working.
    allowedTools: "*",
    deniedEndpoints: AGENT_DENIED_ENDPOINTS,
  },
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Whether `role` may call `method pathname`: the check the server runs before
 * any route handler (RBACManager.checkEndpoint), and what the App Map uses to
 * leave out the routes the agent would only be refused on. A refusal for the
 * agent names where in Settings the user can make the change instead.
 */
export function checkEndpointAccess(role: Role, method: string, pathname: string, as: { commanded?: boolean } = {}): RBACDecision {
  const perms = ROLE_PERMISSIONS[role];
  // A chat turn the owner is commanding under Agent in Command calls with the
  // commanded-agent token, which opens the owner's own controls to it
  // (rbac-agent-denials.ts `commanded`); the agent's leash stays closed.
  const deniedEndpoints = role === "agent" && as.commanded ? COMMANDED_DENIED_ENDPOINTS : perms.deniedEndpoints;

  if (deniedEndpoints.some((denied) => endpointUnder(denied, pathname))) {
    const route = role === "agent" ? agentDeniedRouteFor(pathname) : undefined;
    if (route?.tool) {
      return { allowed: false, role, reason: `Role "agent" cannot send through ${pathname}: use the ${route.tool} tool, which checks who the message goes to.`, userHint: USER_HINTS.policy };
    }
    if (route?.commanded === "open") {
      return { allowed: false, role, reason: `Role "agent" can reach ${pathname} only in a chat turn the owner is commanding with Agent in Command on; otherwise the user does it in ${route.place}.`, userHint: `That's yours to do, in ${route.place}, or ask for it in your chat with Agent in Command on.` };
    }
    return route?.place
      ? { allowed: false, role, reason: `Role "agent" cannot access ${pathname}: only the user can, in ${route.place}.`, userHint: `That's yours to change, in ${route.place}.` }
      : { allowed: false, role, reason: `Role "${role}" cannot access ${pathname}`, userHint: USER_HINTS.policy };
  }

  // Check chat permission for POST /api/chat
  if (pathname === "/api/chat" && method === "POST" && !perms.canChat) {
    return { allowed: false, role, reason: `Role "${role}" cannot send chat messages`, userHint: USER_HINTS.policy };
  }

  return { allowed: true, role, reason: "Endpoint allowed" };
}

export class RBACManager {
  private tokens: Map<string, TokenEntry> = new Map();
  private filePath: string;
  private operatorTokenHash: string;
  private authCallCount = 0;
  private internalAgentToken: string;
  // Ephemeral per-process entry for the in-process agent self-call principal.
  // Deliberately kept OUT of `this.tokens` so it is never persisted by save().
  private internalAgentEntry: TokenEntry;
  // The same principal for a chat turn the owner commands under Agent in
  // Command (checkEndpointAccess `commanded`). Ephemeral too, and never handed
  // to an execution worker: a worker's run is never such a turn.
  private commandedAgentToken: string;
  private commandedAgentEntry: TokenEntry;

  constructor(dataDir: string, operatorToken: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.filePath = join(dataDir, "tokens.json");
    this.operatorTokenHash = hashToken(operatorToken);
    this.load();

    // Ensure the operator entry exists, and that it never expires. The
    // operator token is the app's own identity (config.authToken): the desktop
    // loads the UI with it and nothing in the product rotates it on a
    // schedule, so an expiry here is a cliff, not a control. On 2026-09-30 an
    // install minted 2026-07-02 crossed the 90-day window it used to carry and
    // every REST call from the UI 401'd ("Couldn't save … (Unauthorized)")
    // while chat, whose WS upgrade compares the same token with no expiry
    // (ws-operator-auth.ts), kept working — and a restart could not heal it,
    // because a present-but-expired entry was left as found. Rotation
    // (rotateOperatorToken) is the operator's control; tokens issued through
    // createToken keep their expiry.
    const existingOp = this.findByHash(this.operatorTokenHash);
    if (!existingOp) {
      // Remove any previous operator-default entries (prevents duplication on token change)
      if (this.tokens.has("operator-default")) {
        this.tokens.delete("operator-default");
      }
      this.tokens.set("operator-default", {
        id: "operator-default",
        name: "Default operator token",
        role: "operator",
        tokenHash: this.operatorTokenHash,
        createdAt: Date.now(),
      });
      this.save();
    } else if (existingOp.expiresAt !== undefined) {
      // A file written by a build that minted the window: heal it on load,
      // whether the window is still open or already past.
      delete existingOp.expiresAt;
      this.save();
    }

    // Mint a per-process ephemeral internal token for the in-process agent's
    // own self-calls. Never persisted — lives only as a private field for the
    // lifetime of this process.
    const token = randomBytes(32).toString("hex");
    this.internalAgentToken = token;
    this.internalAgentEntry = {
      id: "internal-agent",
      name: "In-process agent self-call",
      role: "agent",
      tokenHash: hashToken(token),
      createdAt: Date.now(),
    };
    const commanded = randomBytes(32).toString("hex");
    this.commandedAgentToken = commanded;
    this.commandedAgentEntry = {
      id: "commanded-agent",
      name: "In-process agent self-call, in a turn the owner commands",
      role: "agent",
      tokenHash: hashToken(commanded),
      createdAt: Date.now(),
    };
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as TokenEntry[];
      for (const entry of raw) {
        this.tokens.set(entry.id, entry);
      }
    } catch {
      // Corrupt file — start fresh
    }
  }

  private save(): void {
    const entries = Array.from(this.tokens.values());
    writeFileSync(this.filePath, JSON.stringify(entries, null, 2), { encoding: "utf-8", mode: 0o600 });
  }

  private findByHash(hash: string): TokenEntry | undefined {
    for (const entry of this.tokens.values()) {
      if (entry.tokenHash === hash) return entry;
    }
    return undefined;
  }

  /** Authenticate a bearer token and return the role. Timing-safe. */
  authenticate(bearerToken: string): { valid: boolean; entry?: TokenEntry } {
    // Auto-prune expired tokens periodically (every 100 auth calls)
    if (++this.authCallCount % 100 === 0) this.pruneExpired();

    const incomingHash = hashToken(bearerToken);

    // Ephemeral in-process agent tokens: timing-safe match, never persisted.
    for (const ephemeral of [this.internalAgentEntry, this.commandedAgentEntry]) {
      const a = Buffer.from(incomingHash);
      const b = Buffer.from(ephemeral.tokenHash);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        return { valid: true, entry: ephemeral };
      }
    }

    for (const entry of this.tokens.values()) {
      // Timing-safe comparison of hashes
      const a = Buffer.from(incomingHash);
      const b = Buffer.from(entry.tokenHash);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        // Check expiry — never for the operator credential (see the
        // constructor): REST and the WS upgrade must agree on it.
        if (entry.expiresAt && Date.now() > entry.expiresAt && entry.tokenHash !== this.operatorTokenHash) {
          return { valid: false };
        }
        // Update last used
        entry.lastUsed = Date.now();
        this.save();
        return { valid: true, entry };
      }
    }
    return { valid: false };
  }

  /** Check if a role is allowed to access an API endpoint. `entry` is the
   *  authenticated token's, which says whether it is the commanded-agent one. */
  checkEndpoint(role: Role, method: string, pathname: string, entry?: TokenEntry): RBACDecision {
    return checkEndpointAccess(role, method, pathname, { commanded: entry === this.commandedAgentEntry });
  }

  /** Check if a role is allowed to use a specific tool */
  checkTool(role: Role, toolName: string): RBACDecision {
    const perms = ROLE_PERMISSIONS[role];
    if (perms.allowedTools === "*") {
      return { allowed: true, role, reason: "Operator: all tools allowed" };
    }
    if (perms.allowedTools.includes(toolName)) {
      return { allowed: true, role, reason: `Tool "${toolName}" allowed for role "${role}"` };
    }
    return { allowed: false, role, reason: `Role "${role}" cannot use tool "${toolName}"`, userHint: USER_HINTS.policy };
  }

  /** Create a new scoped token. Returns the raw token (show once). */
  createToken(name: string, role: Role, expiresInMs?: number): { token: string; entry: TokenEntry } {
    const token = randomBytes(32).toString("hex");
    const id = `token-${randomBytes(4).toString("hex")}`;
    const entry: TokenEntry = {
      id,
      name,
      role,
      tokenHash: hashToken(token),
      createdAt: Date.now(),
      expiresAt: expiresInMs ? Date.now() + expiresInMs : undefined,
    };
    this.tokens.set(id, entry);
    this.save();
    return { token, entry };
  }

  /** Revoke a token by ID */
  revokeToken(id: string): boolean {
    const existed = this.tokens.delete(id);
    if (existed) this.save();
    return existed;
  }

  /** List all tokens (never exposes hashes) */
  listTokens(): Array<Omit<TokenEntry, "tokenHash">> {
    return Array.from(this.tokens.values()).map(({ tokenHash, ...rest }) => rest);
  }

  /** Get permissions for a role */
  static getPermissions(role: Role) {
    return ROLE_PERMISSIONS[role];
  }

  /** Raw per-process internal agent token (for wiring into the agent's self-calls). */
  getInternalAgentToken(): string {
    return this.internalAgentToken;
  }

  /** Raw per-process token for a commanded turn's self-calls (this process only). */
  getCommandedAgentToken(): string {
    return this.commandedAgentToken;
  }

  /** Rotate the operator token in place. Re-hashes the operator-default entry
   *  and updates operatorTokenHash. Leaves the per-process internal agent token
   *  untouched (it is unrelated to the operator credential). */
  rotateOperatorToken(newToken: string): void {
    this.operatorTokenHash = hashToken(newToken);
    const existing = this.tokens.get("operator-default");
    if (existing) {
      existing.tokenHash = this.operatorTokenHash;
      existing.createdAt = Date.now();
      existing.lastUsed = undefined;
      delete existing.expiresAt; // the operator credential never expires (constructor)
    } else {
      this.tokens.set("operator-default", {
        id: "operator-default",
        name: "Default operator token",
        role: "operator",
        tokenHash: this.operatorTokenHash,
        createdAt: Date.now(),
      });
    }
    this.save();
  }

  /**
   * Rotate a token: revoke the old one and issue a new one with the same role/name.
   * Returns the new raw token (show once to the user).
   */
  rotateToken(id: string): { token: string; entry: TokenEntry } | null {
    const old = this.tokens.get(id);
    if (!old) return null;

    // Don't allow rotating the default operator token (it comes from config)
    if (id === "operator-default") {
      // Generate a new operator token and replace
      const newToken = randomBytes(32).toString("hex");
      old.tokenHash = hashToken(newToken);
      old.createdAt = Date.now();
      old.lastUsed = undefined;
      this.save();
      return { token: newToken, entry: old };
    }

    // For other tokens: revoke old, create new with same role/name
    // Preserve the original absolute expiry time (not shrinking relative window)
    const role = old.role;
    const name = old.name;
    const originalExpiresAt = old.expiresAt;
    this.tokens.delete(id);
    const result = this.createToken(name, role);
    // Restore original absolute expiry if set
    if (originalExpiresAt && originalExpiresAt > Date.now()) {
      result.entry.expiresAt = originalExpiresAt;
      this.save();
    }
    return result;
  }

  /** Prune all expired tokens */
  pruneExpired(): number {
    let pruned = 0;
    const now = Date.now();
    for (const [id, entry] of this.tokens) {
      if (entry.expiresAt && entry.expiresAt < now && id !== "operator-default") {
        this.tokens.delete(id);
        pruned++;
      }
    }
    if (pruned > 0) this.save();
    return pruned;
  }
}

// Module-level holder for the per-process internal agent token. Set at server
// boot from the RBACManager instance so tool code (which isn't wired with the
// manager) can read the token without re-threading it. Same pattern as
// getSecretsStoreSingleton() in secrets.ts.
let _internalAgentToken: string | null = null;
export function setInternalAgentToken(t: string | null): void {
  _internalAgentToken = t;
}
export function getInternalAgentToken(): string | null {
  return _internalAgentToken;
}

// The commanded-agent token, set at server boot only. An execution worker
// never gets it (process-execution-backend.ts hands over the agent token
// alone), so a worker's self-calls are the agent's whatever they claim.
let _commandedAgentToken: string | null = null;
export function setCommandedAgentToken(t: string | null): void {
  _commandedAgentToken = t;
}
export function getCommandedAgentToken(): string | null {
  return _commandedAgentToken;
}
