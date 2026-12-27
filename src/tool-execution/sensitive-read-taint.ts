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
import { existsSync, lstatSync, readFileSync } from "node:fs";
import type { ToolResult } from "../types.js";
import {
  recordSensitiveRead,
  retractProvisionalTaint,
  isSensitivePath,
  sensitivePathsReadByCommand,
  isPlacedPath,
  detectSecretsInOutput,
  withholdSecretValues,
  secretsMaskedNote,
  isSecretEndpointUrl,
} from "../data-lineage/index.js";
import type { CommandRead, TaintSource, MaskOptions } from "../data-lineage/index.js";
import { recordExternalIngestion, isExternalIngestingTool } from "../data-lineage/external.js";
import { isMintedKey, recordMintedKey } from "../data-lineage/minted-keys.js";
import { workspaceRoot } from "../config.js";
import { shellCreateTargets } from "./create-target-path.js";
import { cwdOf } from "./internal-args.js";
import { MAX_DELIVERED_RESULT_CHARS } from "../context-manager/tool-result-cap.js";
import { hasCapability, outputOf, shellCommandOf, waitsForShellCommand } from "../tool-registry.js";
import { resolveAgentPath } from "../workspace/paths.js";
import { realpathDeep, isSanctionedWorkRootEnvFile } from "../security/layer/index.js";
import { isDotenvFile, isEnvTemplate } from "../security/layer/sensitive-paths.js";
import { commandFilesBefore, isDotenvByAnotherName, letGoOfDropped, maskOf, templateMask, type CommandFiles } from "./command-files.js";
import { dotenvKeysOnly, outputCarriesFile } from "./dotenv-view.js";
import { outsideAddressesShown, recordOutsideFile } from "./outside-files.js";
import { maskPrintedFiles } from "./printed-files.js";
import type { EnvMask } from "./env-mask.js";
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
 *    and exact vendor key formats only. A looser credential shape in a source file is content the model is working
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
export function maskDeliveredSecrets(toolName: string, args: Record<string, unknown>, result: ToolResult, floor?: PreExecuteFloor): ToolResult {
  try {
    return maskedResult(toolName, args, result, floor);
  } catch (e) {
    // The command has run, and what it printed could not be judged: withheld,
    // never delivered unmasked.
    logger.error(`a result could not be masked, so it is withheld: ${(e as Error).name}`);
    return redactionStub(`${toolName} printed something this check could not read`, finishedCommandOf(toolName, args));
  }
}

function maskedResult(toolName: string, args: Record<string, unknown>, result: ToolResult, floor: PreExecuteFloor | undefined): ToolResult {
  const env = envOf(toolName, args, result, floor);
  const scope = { ...maskScope(toolName, args, hasCapability(toolName, "sensitive-read")), ordinary: env?.ordinary, vendorShapes: isTemplateRead(toolName, args) };
  let masked = 0;
  const kinds = new Set<string>();
  const mask = (text: string): string => {
    const m = withholdSecretValues(env ? env.mask.mask(text) : text, scope);
    masked += m.masked;
    for (const kind of m.kinds) kinds.add(kind);
    return m.text;
  };
  const content = typeof result.content === "string" ? mask(result.content) : result.content;
  const metadata = Object.fromEntries(
    Object.entries(result.metadata ?? {}).map(([key, value]) => [key, typeof value === "string" ? mask(value) : value]),
  );
  env?.mask.register();
  const envNote = env?.mask.note();
  if (masked === 0 && !envNote) return result;
  const note = [envNote, masked > 0 ? secretsMaskedNote(masked, [...kinds]) : null].filter(Boolean).join("\n");
  // A tool that masked its own body (http_request, web_fetch) already counted
  // those; this pass adds what it found beyond them.
  const prior = typeof metadata.secrets_masked === "number" ? metadata.secrets_masked : 0;
  return withMetadata({ ...result, content: content ? `${content}\n\n${note}` : note }, { ...metadata, ...(masked > 0 ? { secrets_masked: prior + masked } : {}), ...(envNote ? { env_values_masked: env!.mask.count } : {}) });
}

/** The files a finished command read, and the mask they put over its output;
 *  null for any other call. */
function envOf(toolName: string, args: Record<string, unknown>, result: ToolResult, floor: PreExecuteFloor | undefined): { mask: EnvMask; ordinary: ReadonlySet<string> } | null {
  const command = finishedCommandOf(toolName, args);
  if (command === undefined) return null;
  const files = floor ? floor.files : commandFilesBefore(command, shellFolder(args), "default");
  if (!files) return null;
  return { mask: maskOf(files, typeof result.content === "string" ? result.content : ""), ordinary: files.ordinary };
}

/** Does this call read one dotenv template by path? */
function isTemplateRead(toolName: string, args: Record<string, unknown>): boolean {
  return outputOf(toolName) !== "command" && typeof args.path === "string" && isEnvTemplate(args.path);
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
  /** The credential files the command names, as they stood before it ran. */
  files: CommandFiles | null;
}

/** The folder a command's shell starts in. */
const shellFolder = (args: Record<string, unknown>): string => cwdOf(args) || workspaceRoot();

/** The sensitive files a command's output redirections create, absent now.
 *  A wrong placement is safe: only a regular file there after the command records. */
function unbornKeyWrites(command: string, args: Record<string, unknown>): string[] {
  try {
    return shellCreateTargets(command, shellFolder(args)).filter((p) => isSensitivePath(p) && !existsSync(p));
  } catch {
    return []; // best-effort, like created-files.ts: an unplaced target stays the user's
  }
}

// Only an operand that was placed is judged by where it lives; one that could
// not be stays sensitive.
const mintedKey = (sid: string, p: string): boolean => isPlacedPath(p) && isMintedKey(sid, p);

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
function withheldCommandPaths(sid: string, reads: readonly CommandRead[], floor: PreExecuteFloor, result: ToolResult | undefined): string[] {
  const existing = reads.map((r) => r.path).filter((p) => !floor.unborn.includes(p) && !mintedKey(sid, p));
  const ownWork = existing.length === 0 && !!result && !result.isError;
  const made = ownWork ? floor.unborn.filter((p) => kindNow(p) !== "other") : [];
  for (const p of ownWork ? [...made, ...floor.unbornWrites] : []) if (kindNow(p) === "file") recordMintedKey(sid, p);
  if (made.length > 0) {
    retractProvisionalTaint(sid, floor.pairs.filter((f) => made.includes(f.target)), floor.id);
    floor.pairs = floor.pairs.filter((f) => !made.includes(f.target));
  }
  const output = typeof result?.content === "string" ? result.content : "";
  if (output.trim() === "") return []; // nothing came back to withhold
  const read = new Map(reads.map((r) => [r.path, r]));
  return [...existing, ...floor.unborn.filter((p) => !made.includes(p))].filter((p) => !showsNothingOf(read.get(p), output));
}

/** Is it a fact that `output` holds nothing secret of this file: it holds only
 *  certificates, or a command that uses the file rather than showing it (`curl
 *  --key client.key`) printed none of its lines? The second is asked only of a
 *  bare name, which nothing but its extension marks. */
function showsNothingOf(read: CommandRead | undefined, output: string): boolean {
  if (!read || !isPlacedPath(read.path)) return false;
  return isPublicPem(read.path) || (read.bare && !read.prints && !outputCarriesFile(output, read.path));
}

/** A PEM file of certificates and public keys alone: `cat fullchain.pem`. */
function isPublicPem(path: string): boolean {
  if (!/\.pem$/i.test(path)) return false;
  try {
    const labels = [...readFileSync(path, "utf-8").matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((m) => m[1]);
    return labels.length > 0 && labels.every((l) => /^(?:(?:X509 |TRUSTED )?CERTIFICATE|CERTIFICATE REQUEST|(?:RSA )?PUBLIC KEY|(?:DH|EC) PARAMETERS)$/.test(l));
  } catch {
    return false;
  }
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
  if (command !== undefined) return sensitivePathsReadByCommand(command, shellFolder(args)).length > 0;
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
  const floor: PreExecuteFloor = { id: randomUUID(), pairs: [], preTaintedPath: null, unborn: [], unbornWrites: [], files: null };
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
    floor.files = commandFilesBefore(command, shellFolder(args), sid);
    for (const { path: p } of floor.files?.keyFiles ?? []) {
      if (mintedKey(sid, p)) continue;
      if (isPlacedPath(p) && !existsSync(p)) floor.unborn.push(p);
      recordSensitiveRead(sid, "sensitive_file", p, undefined, floor.id);
      floor.pairs.push({ source: "sensitive_file", target: p });
    }
    floor.unbornWrites = unbornKeyWrites(command, args);
  }
  return floor;
}

/** The browser's gates whose refusals hold only this app's words: the user has
 *  the browser, the user took the site away, a download was not released, an
 *  action on a sensitive page. */
const BROWSER_GATES_IN_OWN_WORDS: ReadonlySet<unknown> = new Set(["browser-held-by-user", "browser-agent-site", "browser-download", "browser-sensitive-page"]);

/** A browser refusal that `layer` says came from one of those gates. Not the
 *  stub put in place of a sensitive page: it names the page's address. */
function refusedInOwnWords(result: ToolResult): boolean {
  const meta = result.metadata ?? {};
  return (result.status === "blocked" || result.status === "declined")
    && BROWSER_GATES_IN_OWN_WORDS.has(meta.layer) && meta.browserStatus !== "sensitive-content-withheld";
}

/**
 * Does an outside tool's failed result hold text the other side wrote? Read
 * off the result's fields, never its words: a failure no field speaks for is
 * taken as this app's own message ("no mailbox is set up"), and marking on it
 * would cost a session that ingested nothing its memory promotion.
 *  - `metadata.remote_text: true`: the tool says so. Any tool may set it.
 *  - the browser: every action is ingestion by policy, so a failure counts
 *    unless its fields say it is a refusal in this app's own words
 *    (refusedInOwnWords). Every other refusal counts, `blocked` or not: the
 *    order and commit gates quote the page's button, a secret on screen its
 *    selector, a human check its site, and an upload's says nothing either
 *    way. So does a failure with no field, a missing argument or an unknown
 *    engine included: it looks the same as one that hands back the page.
 *  - any other tool's `blocked`: refused, so nothing came back.
 *  - web_fetch / http_request: a server answered (a numeric `status`), or
 *    the refused address is a redirect's, which the server chose.
 */
function errorHoldsOutsideText(toolName: string, result: ToolResult): boolean {
  const meta = result.metadata ?? {};
  if (meta.remote_text === true) return true;
  const output = outputOf(toolName);
  if (output === "browser-page") return !refusedInOwnWords(result);
  if (result.status === "blocked" || output !== "http-body") return false;
  return typeof meta.status === "number" || (meta.blocked_url !== undefined && meta.blocked_url !== meta.url);
}

/**
 * External-content ingestion mark (memory-promotion gate, NOT egress taint).
 * TOOL-CLASS keyed (D8): a result from an off-box-ingesting tool
 * (web_fetch/http_request/browser/search/mcp_*) means the model is about to
 * SEE external content this turn — mark the session so the memory
 * auto-promotion paths can refuse a durable write that carries its bytes: an
 * LLM paraphrase of injected material erases the content markers
 * checkMemoryTaint keys on (D6). A failed result marks when its fields say
 * outside text is in it (errorHoldsOutsideText). So does a read of a file
 * such a tool saved, known by its path (outside-files.ts). Deliberately NOT
 * content-sniffing the wrapExternalContent boundary — that missed unwrapped
 * browser reads and self-tainted any session that merely read a source file
 * containing the boundary literal. The bytes fingerprinted are what the model
 * can see: the audit phase delivers no result longer than
 * MAX_DELIVERED_RESULT_CHARS, so the head up to that ceiling is the whole
 * delivered content. The tail it spills to disk is written after this runs and
 * is not known here: the session that got the head is marked by it, another
 * session that reads the spill file is not. `result` is what the model sees,
 * `built` what the tool returned, before masking could change a path in it.
 */
function recordOutsideContent(toolName: string, args: Record<string, unknown>, sessionId: string | undefined, result: ToolResult, built: ToolResult): void {
  const sid = sessionId || "default";
  const shown = result.content.slice(0, MAX_DELIVERED_RESULT_CHARS);
  const mark = (text: string, page: string) => recordExternalIngestion(sid, text, page ? `${toolName} ${page}` : toolName);
  if (isExternalIngestingTool(toolName)) {
    if (result.isError && !errorHoldsOutsideText(toolName, result)) return;
    // A browser read is named by the page it ended on: a snapshot or a click
    // names no address, and a navigation can be redirected off the one it named.
    // So a person sees the site, not "browser", and a trusted site's address
    // that lands somewhere else is named by where it landed.
    const asked = typeof args.url === "string" ? args.url : "";
    mark(shown, outputOf(toolName) === "browser-page" ? lastBrowserPageUrl(sid) || asked : asked);
    const saved = built.metadata?.saved_to;
    if (!result.isError && typeof saved === "string") recordOutsideFile(saved, asked);
    return;
  }
  // The registry keeps one entry per text, so each further site a search
  // printed from leads its own: without that only the first would be named.
  outsideAddressesShown(toolName, args, sessionId, built).forEach((page, i) => mark(i === 0 ? shown : `${page}\n${shown}`, page));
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
  const built = result;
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
    const envHoldsRealSecret = sanctionedEnv && !!fileContent && detectSecretsInOutput(fileContent, "withhold:work-root-env").structured;
    const template = isEnvTemplate(taintPath) && typeof result?.content === "string";
    if (template && !isDotenvByAnotherName(taintPath)) {
      const mask = templateMask(taintPath);
      const text = mask.mask(String(result!.content));
      if (mask.count > 0) result = withMetadata({ ...result!, content: `${text}\n[${mask.count} value${mask.count === 1 ? "" : "s"} of this template masked: the dotenv file beside it holds the same.]` }, { values_masked: mask.count });
    } else if ((template || (isSensitivePath(taintPath) && isDotenvFile(taintPath))) && !sanctionedEnv && result) {
      // Keys only: the file-access gate let the read through for this, and
      // every value goes before delivery, so nothing sensitive enters context
      // and nothing is tainted (the provisional floor is withdrawn as a stub's
      // is).
      if (floor.pairs.length > 0) retractProvisionalTaint(sid, floor.pairs, floor.id);
      floor.pairs = [];
      letGoOfDropped(taintPath);
      result = dotenvKeysOnly(result, taintPath);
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

  // Lines a search printed out of files under the folder it was given: each is
  // judged by its own file, since the argument names only the folder.
  if (result && !redactReason) result = maskPrintedFiles(result, sessionId);

  if (command !== undefined) {
    // The floor for these paths was set pre-execute; whether it stands is
    // decided by the stub branch below (stubbed → retracted, delivered →
    // kept). No content-bearing re-record — these reads carry no per-path
    // content to fingerprint. A command that names a secrets FILE gets the
    // whole-result stub; any other command's output, one that read a dotenv
    // file, and one naming only keys this session made, is masked below.
    const withheld = withheldCommandPaths(sid, floor.files?.keyFiles ?? [], floor, result);
    if (withheld.length > 0) redactReason = `${toolName} command referenced sensitive path(s): ${withheld.join(", ")}`;
    else if (!result?.isError && floor.pairs.length > 0) {
      retractProvisionalTaint(sid, floor.pairs, floor.id);
      floor.pairs = [];
    }
  }

  // What the tool returned, before masking: what an errored delivery would
  // echo of a sensitive file is judged against these bytes.
  const rawOutput = typeof result?.content === "string" ? result.content : "";
  // A result the stub below replaces is never delivered, so it is not masked.
  if (result && !(redactReason && !result.isError)) result = maskDeliveredSecrets(toolName, args, result, floor);

  // What a network response showed the model, after masking, it may send back
  // to that site: an id an API returned is the next request's path, and the
  // outbound scan would otherwise refuse it as a random-looking token.
  if (outputOf(toolName) === "http-body" && typeof result?.content === "string") {
    recordResponseTokens(sessionId ?? "", String(args.url ?? ""), result.content);
  }
  // A whole link any result printed, after masking, vouches its ids for its
  // own site only (site-provenance.ts says why, and what it trades).
  if (typeof result?.content === "string") recordLinks(sessionId ?? "", result.content);

  if (result && built) recordOutsideContent(toolName, args, sessionId, result, built);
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
    // One that could not be placed has no bytes to compare: an error's own words
    // ("not a git repository") are no evidence that it was read.
    const carries = (target: string) => outputCarriesFile(rawOutput, target);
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
