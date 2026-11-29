// Delivery-point taint policy for the sandboxed-execute phase.
//
// THE INVARIANT: a session is tainted iff sensitive bytes actually entered the
// model context. Detection still runs on every sensitive-read result, but the
// taint RECORD is coupled to delivery: when the whole result is replaced by
// the redaction stub before the model sees it, the bytes provably never
// reached context — so the pending taint is dropped and the provisional
// pre-execute floor is withdrawn. Taint commits only on the paths where
// content is actually delivered (an errored result skips the stub, so its
// output — which can echo sensitive content — keeps the taint). Exfil of an
// on-disk secret the model never read is not taint's job on either branch:
// that is covered at send time by the egress guard's outbound scan and by the
// sandbox cage on the read itself.
//
// Previously the record fired on detection alone: a shell probe whose stdout
// held one real key tainted (and shell-bricked) the whole session even though
// the model only ever received the stub. Quarantining bytes the model never
// saw is not security — the invariant is what makes the block trustworthy.

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { ToolResult } from "../types.js";
import {
  recordSensitiveRead,
  retractProvisionalTaint,
  isSensitivePath,
  sensitivePathsReadByCommand,
  detectSecretsInOutput,
  withholdSecretValues,
  secretsMaskedNote,
  isSecretEndpointUrl,
} from "../data-lineage/index.js";
import type { TaintSource, MaskOptions } from "../data-lineage/index.js";
import { recordExternalIngestion, isExternalIngestingTool } from "../data-lineage/external.js";
import { isMintedKey, recordMintedKey } from "../data-lineage/minted-keys.js";
import { workspaceRoot } from "../config.js";
import { shellCreateTargets } from "./create-target-path.js";
import { cwdOf } from "./internal-args.js";
import { MAX_DELIVERED_RESULT_CHARS } from "../context-manager/tool-result-cap.js";
import { hasCapability, outputOf, shellCommandOf, waitsForShellCommand } from "../tool-registry.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { realpathDeep, isSanctionedWorkRootEnvFile } from "../security/layer/index.js";
import { isDotenvFile } from "../security/layer/sensitive-paths.js";
import { recordPrivateReadFromResult } from "./private-read-record.js";
import { createLogger } from "../logger.js";
import { lastBrowserPageUrl, recordLinks, recordResponseTokens } from "../browser/site-provenance.js";
import { withMetadata } from "../tools/result-helpers.js";

const logger = createLogger("tool-execution");

// What a result carries is its row's `output` (tool-policies.types.ts
// OutputKind): a command's output whichever tool hands it back (bash at once,
// the process tools and dev servers a background command's lines — a dev
// server printing its env is the same channel as `cat .env`), a fetched body,
// or file content read by path, whose taint follows the path and whose masking
// is registered values only, preserving read/glob/grep on files that merely
// contain credential-shaped strings.

/** The command whose output IS this call's result: one the tool ran to exit
 *  (bash). Its sensitivity is judged by what the command reads, not by a path. */
function finishedCommandOf(toolName: string, args: Record<string, unknown>): string | undefined {
  return waitsForShellCommand(toolName) ? shellCommandOf(toolName, args) : undefined;
}

/**
 * How much of a delivered output is masked.
 *  - web_fetch / http_request bodies: credential shapes, credential-named
 *    fields, registered values, and every value a secrets endpoint served. The
 *    tools mask before their `find` filter; this is the seam's own guarantee
 *    for a result that reached here another way.
 *  - command output and owned-source records (sql_query, email_read,
 *    memory_search, ari_* reads): the same, without the endpoint rule. No
 *    channel masks on looks alone (secret-values.ts): exfil of a random-looking
 *    token is caught at send time.
 *  - every other tool (file reads, searches, documents): registered values
 *    only. A credential shape in a source file is content the model is working
 *    on; the user's stored secrets and the operator token never are, whichever
 *    tool happens to carry them.
 */
function maskScope(toolName: string, args: Record<string, unknown>, isSensitiveRead: boolean): MaskOptions {
  const output = outputOf(toolName);
  if (output === "http-body") return { endpoint: isSecretEndpointUrl(args.url) };
  if (output === "command" || (isSensitiveRead && output !== "file-content")) return {};
  return { knownOnly: true };
}

/**
 * Mask the secret VALUES in everything the model is shown of a result, in
 * place, and register each as a known secret (secret-values.ts): the model
 * keeps the listing, the rows, the rest of the file, and loses only the
 * values; the registry stops them leaving at every egress sink. Whole-result
 * withholding because one span matched cost the model a `supabase` listing
 * and an inbox it was asked to set up (2026-09-18). The session is NOT
 * tainted: the bytes never entered context.
 *
 * "Shown" is the content AND every string metadata field:
 * renderToolResultForModel prints partial_output, recovery and userHint in
 * full and every other string in its header. A shell timeout carries its
 * output only there (stderr, partial_output), and every shell error repeats
 * stderr in the header. Masking runs before the header's 60-char cut, which
 * would otherwise print a value's first 60 characters.
 */
export function maskDeliveredSecrets(toolName: string, args: Record<string, unknown>, result: ToolResult): ToolResult {
  const scope = maskScope(toolName, args, hasCapability(toolName, "sensitive-read"));
  let masked = 0;
  const kinds = new Set<string>();
  const mask = (text: string): string => {
    const m = withholdSecretValues(text, scope);
    masked += m.masked;
    for (const kind of m.kinds) kinds.add(kind);
    return m.text;
  };
  const content = typeof result.content === "string" ? mask(result.content) : result.content;
  const metadata = Object.fromEntries(
    Object.entries(result.metadata ?? {}).map(([key, value]) => [key, typeof value === "string" ? mask(value) : value]),
  );
  if (masked === 0) return result;
  const note = secretsMaskedNote(masked, [...kinds]);
  // A tool that masked its own body (http_request, web_fetch) already counted
  // those; this pass adds what it found beyond them.
  const prior = typeof metadata.secrets_masked === "number" ? metadata.secrets_masked : 0;
  return withMetadata({ ...result, content: content ? `${content}\n\n${note}` : note }, { ...metadata, secrets_masked: prior + masked });
}

interface TaintPair {
  source: TaintSource;
  target: string;
}

export interface PreExecuteFloor {
  /** This call's own floor: the only one its delivery may retract or supersede. */
  id: string;
  pairs: TaintPair[];
  preTaintedPath: string | null;
  /** A command's sensitive operands that did not exist before it ran: the
   *  agent's own key files if the command makes them (minted-keys.ts). */
  unborn: string[];
  /** The sensitive files its output redirections write that did not exist
   *  before it ran (`cat x.key x.crt > x.pem`), resolved where the shell runs. */
  unbornWrites: string[];
}

/** The sensitive files a command's output redirections create, absent now.
 *  A wrong placement is safe: only a regular file there after the command records. */
function unbornKeyWrites(command: string, args: Record<string, unknown>): string[] {
  try {
    return shellCreateTargets(command, cwdOf(args) || workspaceRoot()).filter((p) => isSensitivePath(p) && !existsSync(p));
  } catch {
    return []; // best-effort, like created-files.ts: an unplaced target stays the user's
  }
}

// Only an absolute operand is judged by where it lives: a relative one
// resolves where the shell runs, which is not followed here, so it stays
// sensitive.
const mintedKey = (sid: string, p: string): boolean => isAbsolute(p) && isMintedKey(sid, p);

/** What is at a path now: a regular file, nothing, or something else (a link,
 *  which reaches bytes this command need not have made). */
function kindNow(p: string): "file" | "none" | "other" {
  try {
    return lstatSync(p).isFile() ? "file" : "other";
  } catch {
    return "none";
  }
}

/**
 * The sensitive operands of a finished command whose output is withheld: every
 * one it reads, less the key files this session's commands made. A key file is
 * this command's own when it did not exist before the command ran and the
 * command read no sensitive file that already existed (`cp ~/.ssh/id_rsa
 * /tmp/x.key` makes nothing of its own): whatever it holds, this command put
 * there. One still there as a regular file is recorded (minted-keys.ts), one
 * the command also removed (TB2's `… > /tmp/key_pub.pem && diff … && rm …`)
 * just isn't withheld, and a link is withheld.
 */
function withheldCommandPaths(sid: string, command: string, floor: PreExecuteFloor, result: ToolResult | undefined): string[] {
  const existing = sensitivePathsReadByCommand(command).filter((p) => !floor.unborn.includes(p) && !mintedKey(sid, p));
  const ownWork = existing.length === 0 && !!result && !result.isError;
  const made = ownWork ? floor.unborn.filter((p) => kindNow(p) !== "other") : [];
  for (const p of ownWork ? [...made, ...floor.unbornWrites] : []) if (kindNow(p) === "file") recordMintedKey(sid, p);
  if (made.length > 0) {
    retractProvisionalTaint(sid, floor.pairs.filter((f) => made.includes(f.target)), floor.id);
    floor.pairs = floor.pairs.filter((f) => !made.includes(f.target));
  }
  return [...existing, ...floor.unborn.filter((p) => !made.includes(p))];
}

// Resolve a path arg the SAME way the file sinks do (project-root anchored,
// session-aware) BEFORE realpath, so a relative arg canonicalizes to the inode
// the tool actually opens — not a cwd-relative miss. realpathDeep follows every
// symlink segment (R4-19: `notes.txt → ~/.ssh/id_rsa` must resolve to the
// sensitive target); ENOENT falls back to the lexical string so a non-existent
// sensitive literal still gets its check.
function resolveTaintPath(rawPath: string, sessionId: string | undefined): string {
  try {
    return realpathDeep(resolveAgentPath(rawPath, sessionId));
  } catch {
    return rawPath;
  }
}

/** Does this call read a secret or credential path, knowable from its args?
 *  The same path detection the taint floor uses, with nothing recorded — what
 *  a "don't read my secrets/credentials" ban actually covers. */
export function callReadsSensitivePath(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string | undefined,
): boolean {
  const command = finishedCommandOf(toolName, args);
  if (command !== undefined) return sensitivePathsReadByCommand(command).length > 0;
  if (!hasCapability(toolName, "sensitive-read") || typeof args.path !== "string" || !args.path) return false;
  return isSensitivePath(resolveTaintPath(args.path, sessionId));
}

/**
 * Pre-execute taint FLOOR-set (R4-09 defense-in-depth).
 *
 * The egress gate (dataLineageGate) CHECKS the taint floor in the policy phase;
 * the sensitive-read taint WRITE happens after execute. Within one Promise.all
 * batch sharing a sessionId, a co-batched egress tool could therefore observe
 * an EMPTY floor. The batcher (executeToolCalls) already keeps egress and
 * sensitive-read tools in SEPARATE sequential batches — this is the second line
 * of defense: when the read is sensitive KNOWABLE FROM ARGS, set the floor
 * synchronously before execute. The entries are PROVISIONAL (content-less):
 * the post-execute policy either upgrades them with content fingerprints
 * (bytes delivered) or retracts them (result fully stubbed — nothing entered
 * context, delivery-point invariant).
 */
export function setPreExecuteTaintFloor(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string | undefined,
): PreExecuteFloor {
  const sid = sessionId || "default";
  const floor: PreExecuteFloor = { id: randomUUID(), pairs: [], preTaintedPath: null, unborn: [], unbornWrites: [] };
  const isSensitiveReadCap = hasCapability(toolName, "sensitive-read");
  const command = finishedCommandOf(toolName, args);
  if (isSensitiveReadCap && command === undefined && typeof args.path === "string" && args.path) {
    const taintPath = resolveTaintPath(String(args.path), sessionId);
    // The sanctioned work-root env file skips the PATH-based pre-taint — the
    // post-execute check taints it CONTENT-conditionally instead, so a
    // placeholder-only .env.local never bricks the shell but a real key
    // pasted into it still gets the redaction stub.
    if (isSensitivePath(taintPath) && !isSanctionedWorkRootEnvFile(sessionId, taintPath)) {
      recordSensitiveRead(sid, "sensitive_file", taintPath, undefined, floor.id);
      floor.pairs.push({ source: "sensitive_file", target: taintPath });
      floor.preTaintedPath = taintPath;
    }
  } else if (command !== undefined) {
    for (const p of sensitivePathsReadByCommand(command)) {
      if (mintedKey(sid, p)) continue;
      if (isAbsolute(p) && !existsSync(p)) floor.unborn.push(p);
      recordSensitiveRead(sid, "sensitive_file", p, undefined, floor.id);
      floor.pairs.push({ source: "sensitive_file", target: p });
    }
    floor.unbornWrites = unbornKeyWrites(command, args);
  }
  return floor;
}

/**
 * Post-execute taint + redaction policy. Returns the result the model may see:
 * either the tool's own result (possibly with inbound secret spans redacted)
 * or the whole-result redaction stub.
 *
 * Detection is unchanged from the pre-invariant behavior; only the COMMIT is
 * moved: each branch stages a pending taint record, and the stub decision at
 * the end either drops them all + retracts the provisional floor (stub
 * delivered → no sensitive byte in context → no taint) or commits them
 * (content delivered → taint as before).
 */
export function applyResultTaintPolicy(
  toolName: string,
  args: Record<string, unknown>,
  sessionId: string | undefined,
  result: ToolResult | undefined,
  floor: PreExecuteFloor,
): ToolResult | undefined {
  const sid = sessionId || "default";
  let redactReason: string | null = null;
  const pending: Array<{ source: TaintSource; target: string; content?: string }> = [];
  const isSensitiveRead = hasCapability(toolName, "sensitive-read");
  const command = finishedCommandOf(toolName, args);

  // Path-carrying sensitive-read sinks (read, ari_file, glob, grep, …): a read
  // of a sensitive path redacts (and, if delivered, taints). Keyed on the
  // REALPATH of the arg, not the raw name (R4-19, see resolveTaintPath).
  if (isSensitiveRead && command === undefined && args.path) {
    const taintPath = resolveTaintPath(String(args.path), sessionId);
    // The sanctioned work-root env file is CONTENT-conditional: a structured
    // secret shape (real API key / JWT / PEM) in its bytes gets the full
    // treatment, but placeholder-only content — the missing-creds recovery
    // path — must not redact the session's own scaffold.
    const fileContent = typeof result?.content === "string" ? result.content : undefined;
    const sanctionedEnv = isSanctionedWorkRootEnvFile(sessionId, taintPath);
    const envHoldsRealSecret = sanctionedEnv && !!fileContent && detectSecretsInOutput(fileContent).structured;
    if (isSensitivePath(taintPath) && isDotenvFile(taintPath) && !sanctionedEnv && result) {
      // Keys only: the file-access gate let the read through for this, and
      // every value goes before delivery, so nothing sensitive enters context
      // and nothing is tainted (the provisional floor is withdrawn as a stub's
      // is). What a secret-shaped value in a comment or a continuation line
      // would leave is masked below with everything else delivered.
      if (floor.pairs.length > 0) retractProvisionalTaint(sid, floor.pairs, floor.id);
      floor.pairs = [];
      result = dotenvKeysOnly(result);
    } else if (isSensitivePath(taintPath) && (!sanctionedEnv || envHoldsRealSecret)) {
      // Content-bearing UPGRADE of the pre-execute floor entry: fingerprints
      // let a later egress block name which tainted bytes are in the payload.
      // Content is fingerprinted (hashed), never stored as plaintext.
      // Idempotency: if the floor already holds this exact path and there is
      // no content to fingerprint, the duplicate adds nothing.
      if (!(floor.preTaintedPath === taintPath && !fileContent)) {
        pending.push({ source: "sensitive_file", target: taintPath, content: fileContent });
      }
      redactReason = `${toolName} of sensitive path ${taintPath}`;
    }
  }

  if (command !== undefined) {
    const withheld = withheldCommandPaths(sid, command, floor, result);
    const keysOnly = withheld.length > 0 ? dotenvCommandKeysOnly(withheld, command, args, result) : null;
    if (keysOnly) {
      // Only dotenv files, and with every value masked the output carries none
      // of their bytes: delivered keys-only and untainted, as the read tool
      // delivers a .env (Peter, 2026-11-01).
      if (floor.pairs.length > 0) retractProvisionalTaint(sid, floor.pairs, floor.id);
      floor.pairs = [];
      result = keysOnly;
    } else if (withheld.length > 0) {
      // The floor for these paths was set pre-execute; whether it stands is
      // decided by the stub branch below (stubbed → retracted, delivered →
      // kept). No content-bearing re-record — these reads carry no per-path
      // content to fingerprint. A command that names a secrets FILE gets the
      // whole-result stub; any other command's output, and one naming only
      // keys this session made, is masked below.
      redactReason = `${toolName} command referenced sensitive path(s): ${withheld.join(", ")}`;
    }
  }

  // What the tool returned, before masking: what an errored delivery would
  // echo of a sensitive file is judged against these bytes.
  const rawOutput = typeof result?.content === "string" ? result.content : "";
  // A result the stub below replaces is never delivered, so it is not masked.
  if (result && !(redactReason && !result.isError)) result = maskDeliveredSecrets(toolName, args, result);

  // What a network response showed the model, after masking, it may send back
  // to that site: an id an API returned is the next request's path, and the
  // outbound scan would otherwise refuse it as a random-looking token.
  if (outputOf(toolName) === "http-body" && typeof result?.content === "string") {
    recordResponseTokens(sessionId ?? "", String(args.url ?? ""), result.content);
  }
  // A whole link any result printed, after masking, vouches its ids for its
  // own site only (site-provenance.ts says why, and what it trades).
  if (typeof result?.content === "string") recordLinks(sessionId ?? "", result.content);

  // External-content ingestion mark (memory-promotion gate, NOT egress taint).
  // TOOL-CLASS keyed (D8): a successful result from an off-box-ingesting tool
  // (web_fetch/http_request/browser/search/mcp_*) means the model is about to
  // SEE external content this turn — mark the session so the memory
  // auto-promotion paths can refuse a durable write that carries its bytes: an
  // LLM paraphrase of injected material erases the content markers
  // checkMemoryTaint keys on (D6). Deliberately NOT content-sniffing the
  // wrapExternalContent boundary — that missed unwrapped browser reads and
  // self-tainted any session that merely read a source file containing the
  // boundary literal. The bytes fingerprinted are what the model can see: the
  // audit phase delivers no result longer than
  // MAX_DELIVERED_RESULT_CHARS, so the head up to that ceiling is the whole
  // delivered content (the spilled tail is reachable only through a later
  // local `read`, which this tool-class axis does not cover).
  if (result && !result.isError && isExternalIngestingTool(toolName)) {
    // A browser read is named by the page it ended on: a snapshot or a click
    // names no address, and a navigation can be redirected off the one it named.
    // So a person sees the site, not "browser", and a trusted site's address
    // that lands somewhere else is named by where it landed.
    const asked = typeof args.url === "string" ? args.url : "";
    const page = outputOf(toolName) === "browser-page" ? lastBrowserPageUrl(sid) || asked : asked;
    recordExternalIngestion(sid, result.content.slice(0, MAX_DELIVERED_RESULT_CHARS), page ? `${toolName} ${page}` : toolName);
  }
  // Private content (an email body, a personal document): recorded so a send
  // to someone new can be put to the user (private-content-gate.ts).
  recordPrivateReadFromResult(sid, toolName, args, result, MAX_DELIVERED_RESULT_CHARS);

  // Policy denial (status:"blocked" per the 5-state envelope): the tool was
  // refused BEFORE producing data — no sensitive byte was read, let alone
  // delivered. Same invariant outcome as the stub: withdraw the provisional
  // floor and drop the pending records. (Only gate-authored denials use this
  // status.)
  if (result?.isError && result.status === "blocked") {
    if (floor.pairs.length > 0) retractProvisionalTaint(sid, floor.pairs, floor.id);
    return result;
  }

  if (redactReason && result && !result.isError) {
    // Whole-result stub: the sensitive bytes never reach the model, so per the
    // delivery-point invariant NOTHING entered context and nothing is tainted.
    // Withdraw the provisional floor and drop the pending records. Not a
    // declassify — no seen bytes are being released, no audit owed. A secret
    // the model tries to send anyway (from some other channel) is still caught
    // by the outbound egress scan at send time.
    if (floor.pairs.length > 0) retractProvisionalTaint(sid, floor.pairs, floor.id);
    logger.info(`sensitive read fully redacted before delivery — session NOT tainted (${redactReason})`);
    return redactionStub(redactReason, command);
  }

  // An errored result is delivered with its output, which can echo the file
  // (a partial read, a key in a stack trace). The taint stands only for the
  // files whose bytes that output carries: a value masked by the command's
  // own `sed`, a key list, or an `ls` error carries none. 2026-10-31: `cat
  // apps/web/.env | sed 's/=.*/=<set>/'; ls apps/mobile/.env` exited 2 on the
  // missing second file, and the taint committed on its masked key list, with
  // no bytes behind it, quarantined every outbound call of the chat until the
  // user clicked Declassify.
  if (result?.isError && floor.pairs.length > 0) {
    const cwd = command === undefined ? undefined : cwdOf(args) || workspaceRoot();
    const carries = (target: string) => outputCarriesFile(rawOutput, isAbsolute(target) || cwd === undefined ? target : resolve(cwd, target));
    const dropped = floor.pairs.filter((f) => f.source === "sensitive_file" && !carries(f.target));
    if (dropped.length > 0) {
      retractProvisionalTaint(sid, dropped, floor.id);
      floor.pairs = floor.pairs.filter((f) => !dropped.includes(f));
      const kept = new Set(floor.pairs.map((f) => f.target));
      pending.splice(0, pending.length, ...pending.filter((p) => p.source !== "sensitive_file" || kept.has(p.target)));
    }
  }

  // No stub — whatever the tool returned (including an errored result's
  // output, which can echo sensitive content) is delivered. Commit the taint.
  if (pending.length > 0) {
    for (const p of pending) recordSensitiveRead(sid, p.source, p.target, p.content, floor.id);
    logger.warn(
      `${toolName} result delivered without the redaction stub — session tainted for egress (${pending.map(p => p.target.slice(0, 60)).join(", ")})`,
    );
  }
  // The taint this delivery committed, on the result's metadata: the floor's
  // pairs (kept, not retracted) and the content-bearing records. The tool
  // message carries it, so a session whose op resumes after a restart is
  // tainted again from its rows (canonical-loop/recovery-taint.ts); the
  // in-memory registry alone forgot every read at the restart.
  const committed = taintSourcesOf([...floor.pairs, ...pending]);
  if (result && committed.length > 0) result = withMetadata(result, { taint_sources: committed });
  return result;
}

/** What the model gets in place of a sensitive source's bytes: what happened
 *  and the way to what it wanted. A command has already run by now: whatever
 *  it wrote or changed is done, and only its output is withheld. Telling the
 *  model it "did NOT complete" sent it to redo work that had happened (TB2,
 *  2026-10-27: `openssl req -keyout /etc/nginx/ssl/x.key` made the key, and
 *  the model was told not). */
function redactionStub(redactReason: string, command: string | undefined): ToolResult {
  const outcome = command !== undefined
    ? "The command RAN — anything it created or changed is done — but its output was withheld, so whatever you meant to learn from that output is unverified; report it as not checked, never as done. "
    : "This read did NOT complete: none of this source's content is available to you, so whatever you meant to check with it is unverified — report it as not checked, never as done. ";
  return {
    content:
      `[redacted by data-lineage gate — ${redactReason}. ` +
      outcome +
      "The raw bytes were withheld from the model context, so nothing sensitive entered this session and no tools are blocked. " +
      "Do not re-read this source from the shell; if a credential is needed, use a {{SECRET_NAME}} placeholder or ask the user. " +
      "To learn which keys an app expects, open its .env with the read tool, which shows the keys with every value masked; list_secrets names what the vault holds.]",
    isError: false,
    status: "blocked",
    metadata: {
      layer: "data-lineage", redacted: true, reason: redactReason,
      recovery: "Do not re-read this source from the shell. Report what it was for as not checked, and continue with the rest of the request. For an app's key names open its .env with the read tool (values come back masked); for the vault's names call list_secrets.",
    },
  };
}

// A dotenv assignment anywhere on a line, after whatever a tool put in front
// of it (`12\t`, `path:12:`, `export `): the name, then the value to the end
// of the line.
const DOTENV_ASSIGNMENT = /^(.*?)([A-Za-z_][A-Za-z0-9_.-]*\s*=)(.*)$/;
const VALUE_MASK = "<set>";
const KEYS_ONLY_NOTE =
  "[values masked: this is a secrets file, so its keys are shown and its values never are. " +
  "list_secrets names what the vault holds; a {{NAME}} placeholder in http_request, or secret_env for a command, uses one.]";

/** The dotenv file with every value masked: each assignment keeps its name
 *  and loses what follows `=` (an empty value stays empty); every other line
 *  stays. The note tells the model what it is looking at and the way to use
 *  a value without seeing it. */
export function dotenvKeysOnly(result: ToolResult): ToolResult {
  if (typeof result.content !== "string") return result;
  let values = 0;
  const content = result.content.split("\n").map((line) => {
    const m = DOTENV_ASSIGNMENT.exec(line);
    if (!m || m[3].trim() === "") return line;
    values++;
    return `${m[1]}${m[2]}${/^\s*/.exec(m[3])![0]}${VALUE_MASK}`;
  }).join("\n");
  return withMetadata({ ...result, content: `${content}\n${KEYS_ONLY_NOTE}` }, { values_masked: values, keys_only: true });
}

/**
 * A finished command whose only sensitive operands are dotenv files (`cat
 * .env`, the model's own sed over it blanking each value, a `grep KEY .env`):
 * its output with every assignment's value masked, when what is left carries
 * none of those files' bytes. Null otherwise — a value printed bare (`cut -d=
 * -f2 .env`), an errored run, another sensitive file — and the stub stands.
 * The masking is this harness's own, never the command's.
 */
function dotenvCommandKeysOnly(
  withheld: string[], command: string, args: Record<string, unknown>, result: ToolResult | undefined,
): ToolResult | null {
  if (!result || result.isError || typeof result.content !== "string") return null;
  if (!withheld.every((p) => isDotenvFile(p))) return null;
  const masked = dotenvKeysOnly(result);
  const cwd = cwdOf(args) || workspaceRoot();
  const carried = withheld.some((p) => outputCarriesFile(String(masked.content), isAbsolute(p) ? p : resolve(cwd, p)));
  if (carried) {
    logger.info(`dotenv command output still carries file bytes after masking — withheld (${command.slice(0, 80)})`);
    return null;
  }
  return masked;
}

/** Above this size the file is not read to judge an echo: taken as carried. */
const FILE_OVERLAP_CAP = 1 << 20;

/** Does delivered `output` carry bytes of the file at `path`: one of its
 *  non-comment lines, or a value after `=`, of eight characters or more. A
 *  file this process cannot read gave the shell, which runs as this user,
 *  nothing to echo. */
function outputCarriesFile(output: string, path: string): boolean {
  let text: string;
  try {
    if (statSync(path).size > FILE_OVERLAP_CAP) return true;
    text = readFileSync(path, "utf-8");
  } catch {
    return false; // absent or unreadable: no bytes to have echoed
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length < 8 || line.startsWith("#")) continue;
    if (output.includes(line)) return true;
    const eq = line.indexOf("=");
    const value = eq < 0 ? "" : line.slice(eq + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
    if (value.length >= 8 && output.includes(value)) return true;
  }
  return false;
}

/** The persisted shape of a taint record: source and target only, deduped.
 *  Never the fingerprints — a resumed session re-records these content-less,
 *  which the egress check treats as unclearable until declassified. */
export interface PersistedTaintSource { source: TaintSource; target: string }

function taintSourcesOf(pairs: ReadonlyArray<{ source: TaintSource; target: string }>): PersistedTaintSource[] {
  const seen = new Set<string>();
  const out: PersistedTaintSource[] = [];
  for (const { source, target } of pairs) {
    const key = `${source}:${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source, target });
  }
  return out;
}
