/**
 * Data Lineage — per-session EXTERNAL-CONTENT ingestion registry.
 *
 * Sibling of the sensitive-read taint registry (taint.ts), but
 * for the OTHER trust axis. That registry answers "did this session touch OUR
 * secrets?" and gates EGRESS. This one answers "did this session ingest
 * UNTRUSTED off-box content (web fetch / http / browser / search / MCP)?" and
 * gates DURABLE MEMORY PROMOTION (decision D6): an LLM paraphrase of injected
 * material erases every content-based taint marker checkMemoryTaint could
 * catch, so the session mark is what a promotion path has to reason from.
 * It is a COMPLEMENTARY signal UNDER the capability-based promotion gate
 * (promotion-gate.ts), which stays primary. Consumers: the auto-extract gate
 * (per-fact, see externalContentVerdict), the end-of-turn profile pass's
 * decline, and the approval phase's downgrade of trusted-user-evidence
 * promotions to interactive approval. Explicit remember/memory_save tool calls
 * stay allowed — gated + provenance-marked.
 *
 * Detection is TOOL-CLASS based (D8), not content-sniffing: a SUCCESSFUL
 * result from an off-box-ingesting tool marks the session (hook in
 * run-sandboxed.ts). Sniffing the wrapExternalContent boundary in result
 * bodies was rejected — it missed unwrapped browser paths (observe /
 * evaluate / post-action snapshots return raw page text) and false-positived
 * when a session merely READ a file containing the boundary literal (this
 * repo's own sanitize.ts), permanently self-tainting dev sessions.
 *
 * The mark also carries CONTENT FINGERPRINTS of what was delivered (the same
 * shingle hashes the sensitive-read registry keeps; no plaintext is stored) so
 * a promotion path can ask the narrower question the boolean cannot: do THESE
 * bytes come from the external content? Blocking every fact from a session
 * that touched the web was measured as unusable — an evening of browsing-led
 * setup work left no durable memory at all — so the gate is now per fact:
 * a fact that overlaps the delivered content is refused, one that provably
 * does not is saved with a provenance mark, and one we cannot adjudicate
 * (content never captured, or too long to fully cover) is skipped as before.
 *
 * Deliberately NOT recordSensitiveRead(source:"web"): inbound web bytes are
 * untrusted, not secret — tainting them for egress would brick outbound tools
 * after any routine fetch (run-sandboxed.ts explicitly does not taint on
 * web_fetch/http_request for exactly that reason).
 *
 * Lifecycle mirrors sessionTaint: in-memory, STICKY for the session's life
 * (the model can't "un-see" injected instructions; no production caller
 * clears it — clearExternalIngestion exists for tests, like clearSessionTaint),
 * propagated parent←child alongside propagateTaint (handler-completion.ts).
 */

import { createHash } from "node:crypto";
import { type TaintEntry, MAX_ENTRY_FINGERPRINTS, MAX_FINGERPRINT_CONTENT, computeFingerprints, payloadFingerprints } from "./fingerprint.js";
import { adjudicatePayload, type PayloadVerdict } from "./payload-overlap.js";
import { heldReads } from "./taint.js";
import { policyRowOf } from "../tool-registry.js";
import { declareProcessLocalState } from "../session/process-local-state.js";

interface ExternalIngestState {
	entries: TaintEntry[];
	/** sha256 of each recorded content — a re-read of the same page adds nothing. */
	seen: Set<string>;
	/** Fingerprints held so far, against EXTERNAL_HASH_BUDGET. */
	hashes: number;
	/** When each source was last read, by the name a person recognizes ("" for
	 *  a read that named none). Every read counts, a repeat of a page already
	 *  fingerprinted included: the question it answers is when, not what. */
	lastRead: Map<string, number>;
}

// Per-session ceiling on stored fingerprints: 64 reads of the largest size one
// entry can have, or 143 of the longest pages a tool returns (about 11,000
// each). ~50 bytes each with its key (measured) → ≤ ~80MB. Past it, further
// content is recorded content-LESS: the session stays marked and every later
// verdict is "unknowable" — the pre-fingerprint behavior — rather than an
// unbounded map.
const EXTERNAL_HASH_BUDGET = 64 * MAX_ENTRY_FINGERPRINTS;

const externalIngestSessions = new Map<string, ExternalIngestState>();
declareProcessLocalState("external ingestion", (sessionId) => externalIngestSessions.has(sessionId));

function stateFor(sessionId: string): ExternalIngestState {
	let state = externalIngestSessions.get(sessionId);
	if (!state) {
		state = { entries: [], seen: new Set(), hashes: 0, lastRead: new Map() };
		externalIngestSessions.set(sessionId, state);
	}
	return state;
}

function contentlessEntry(sessionId: string, target: string): TaintEntry {
	return { source: "web", target, timestamp: Date.now(), runId: sessionId, fingerprints: [], complete: false };
}

/**
 * Tools whose SUCCESSFUL results place off-box (untrusted external) content
 * into the model context: the policy row's `externalContent`. No other
 * classification is exactly this axis: the egress class includes non-ingesting
 * exfil sinks (email_send, clipboard_write, process_start, send_image,
 * computer, ...) and `offBoxFetch` marks payload-ships-off-box tools
 * (view_image, generate_image, telegram_send) whose results are not external
 * content. Why each declaring row declares it:
 *  - web_fetch / http_request / ari_http — fetched bodies
 *  - browser — ALL actions: even a bare navigate ingests the page via any
 *    subsequent read/snapshot/observe result, wrapped or not
 *  - web_search / image_search — off-box result snippets enter context
 *  - extract_site_assets / compare_pages / youtube_analyze — off-box GETs
 *    returning content
 *  - email_read / email_search — third-party-authored sender/subject/body
 *    content over IMAP (email-read-tools.ts), returned with NO wrap; inbound
 *    email is a primary injection channel
 *  - email_read_message — the LARGEST untrusted surface of any email tool: its
 *    siblings return a snippet, this returns one message's whole body plus
 *    attachment filenames, all authored by whoever sent the mail, all unwrapped.
 *    Absent from this set, that body escapes the axis entirely and a turn that
 *    read it could auto-promote an LLM paraphrase of injected instructions
 *    straight into USER.md / the Facts DB — the exact D6 failure.
 *  - email_folders — folder PATHS and names, which are strings chosen by the
 *    IMAP server or by anyone who can create a folder in the mailbox (a shared
 *    or delegated account, a hostile/compromised server). Small, but this
 *    registry is TOOL-CLASS keyed (D8), not payload-volume keyed — `browser` is
 *    enrolled for a bare navigate on the same reasoning — and every byte of the
 *    result is off-box-authored text the model reads verbatim. The only cost of
 *    membership is that the turn cannot AUTO-promote durable memory, which a
 *    turn that just walked a third-party mailbox should not be doing; explicit
 *    remember/memory_save stays allowed and provenance-marked.
 *  - email_delete / email_mark — enrolled for the SAME reason as email_folders,
 *    not a weaker one. Their results deliberately carry no message content
 *    (counts, uids and folder paths only), but a folder path IS off-box-authored
 *    text: email_delete echoes the Trash folder's server-chosen path back into
 *    context on every call, and both echo the server's own spelling of the
 *    source folder. Leaving them out would make the axis depend on a payload
 *    decision inside a tool file rather than on the tool's class — precisely the
 *    coupling D8 rejected — so a later change that added a subject line to a
 *    delete confirmation would silently escape the axis. The cost is one
 *    session's memory AUTO-promotion, and a turn that just deleted mail on a
 *    third party's instruction is the last turn that should be writing durable
 *    facts.
 * Local file reads and sql over local DBs deliberately do not declare it (owned
 * sources — covered by the sensitive-read taint axis instead).
 */

/** Names another system reports for its own web tools when it runs out of
 *  process (the provider's server-side search and fetch). Not LAX tools, so no
 *  policy row says what they return; their results are fetched web content. */
const PROVIDER_NATIVE_EXTERNAL_TOOLS: ReadonlySet<string> = new Set(["WebSearch", "WebFetch"]);

/** Does a successful result from this tool constitute external-content
 *  ingestion? A tool with a policy row says so itself (`externalContent`) —
 *  mcp_add_server, a local management tool, declares nothing. A tool with no
 *  row is an MCP server's (mcp_<server>_<tool>, registered at runtime), which
 *  per the campaign's trust model is external — its results come from an
 *  out-of-process server this system doesn't own — or a provider's own. */
export function isExternalIngestingTool(toolName: string): boolean {
	const row = policyRowOf(toolName);
	if (row) return row.externalContent === true;
	return toolName.startsWith("mcp_") || PROVIDER_NATIVE_EXTERNAL_TOOLS.has(toolName);
}

/**
 * Mark the session as having ingested external (untrusted) content, and
 * fingerprint what was DELIVERED so a later verdict can prove a fact free of
 * it. `content` is the delivered result text; `target` names the read for the
 * skip log. Without `content` the mark is content-less: the session is marked
 * and stays unknowable (the caller could not say what came in).
 *
 * A result too short to hold a single shingle window records only the mark:
 * nothing a fact could overlap exists in it, so it neither blocks nor makes
 * the session unknowable.
 */
export function recordExternalIngestion(sessionId: string, content?: string, target = "external"): void {
	if (!sessionId) return;
	const state = stateFor(sessionId);
	state.lastRead.set(sourceName(target), Date.now());
	if (content === undefined) {
		state.entries.push(contentlessEntry(sessionId, target));
		return;
	}
	const fp = computeFingerprints(content, MAX_FINGERPRINT_CONTENT);
	if (fp.fingerprints.length === 0) return;
	const digest = createHash("sha256").update(content).digest("hex");
	if (state.seen.has(digest)) return;
	state.seen.add(digest);
	if (state.hashes + fp.fingerprints.length > EXTERNAL_HASH_BUDGET) {
		state.entries.push(contentlessEntry(sessionId, target));
		return;
	}
	state.hashes += fp.fingerprints.length;
	state.entries.push({
		source: "web",
		target,
		timestamp: Date.now(),
		runId: sessionId,
		fingerprints: fp.fingerprints,
		complete: fp.complete,
	});
}

/** Has this session ingested external content? STICKY for the session's life. */
export function hasExternalIngestion(sessionId: string): boolean {
	return externalIngestSessions.has(sessionId);
}

/**
 * What this session read from outside, in words a person recognizes: each
 * read's site (`ods.od.nih.gov`), or the tool that brought it in when it named
 * no URL (`email_read`), deduped in reading order. Empty for a clean session.
 * For the memory-approval card, which says why it is asking.
 */
export function externalSourcesOf(sessionId: string): string[] {
	const state = externalIngestSessions.get(sessionId);
	if (!state) return [];
	const names = new Set<string>();
	for (const { target } of state.entries) {
		const name = sourceName(target);
		if (name) names.add(name);
	}
	return [...names];
}

/** A read's target (`<tool> <url>`) as a person recognizes it: the site, or
 *  the tool that brought it in when it named no URL; "" when it named neither. */
function sourceName(target: string): string {
	const [tool, url] = target.split(" ", 2);
	let name = tool === "external" ? "" : tool;
	if (url) {
		try { name = new URL(url).hostname || name; } catch { /* not a URL: keep the tool's name */ }
	}
	return name;
}

/**
 * What this session read from outside at or after `since` (epoch ms): the
 * sources by name, in reading order, or null when it read nothing then. An
 * empty list is a read that named no source. For the gates that ask only
 * about content that arrived after the user last spoke (who-asked.ts).
 */
export function externalReadsSince(sessionId: string, since: number): string[] | null {
	const state = externalIngestSessions.get(sessionId);
	if (!state) return null;
	const recent = [...state.lastRead].filter(([, at]) => at >= since).sort((a, b) => a[1] - b[1]);
	return recent.length === 0 ? null : recent.map(([name]) => name).filter(Boolean);
}

/**
 * Does `text` carry bytes from the external content this session ingested?
 * The memory-promotion twin of the browser/http write adjudicators
 * (tool-execution/taint-scope.ts) — the same verdict core over this
 * registry's entries:
 *  - a session that ingested nothing → "clean" (nothing to overlap);
 *  - text too short to hold a shingle window → "unknowable" (absence of
 *    evidence is not evidence of absence at that size);
 *  - otherwise adjudicatePayload: "overlap" names the reads whose bytes are
 *    in the text; "unknowable" means some ingested content was never captured
 *    or not fully covered; "clean" means every read is fully fingerprinted
 *    and none overlaps.
 */
export function externalContentVerdict(sessionId: string, text: string): PayloadVerdict {
	const state = externalIngestSessions.get(sessionId);
	if (!state) return { verdict: "clean", evidence: [] };
	if (payloadFingerprints(text).size === 0) return { verdict: "unknowable", evidence: [] };
	return adjudicatePayload(state.entries, text);
}

/** Clear the mark — test hook, the silent counterpart of clearSessionTaint.
 *  No production caller: the mark lives exactly as long as the session. */
export function clearExternalIngestion(sessionId: string): void {
	externalIngestSessions.delete(sessionId);
}

/**
 * Propagate the mark from a child (sub-agent) session to its parent, mirroring
 * propagateTaint: a sub-agent's fetched content flows back in its result, so
 * the parent's persist path must see the same block. The child's entries are
 * carried whole (fingerprints and completeness included) so the parent's
 * verdicts adjudicate the same bytes. Returns true when a mark was propagated
 * (for logging / tests). No-op when the child is clean.
 */
export function propagateExternalIngestion(fromSessionId: string, toSessionId: string): boolean {
	if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return false;
	const from = externalIngestSessions.get(fromSessionId);
	if (!from) return false;
	const to = stateFor(toSessionId);
	// An entry the target already holds is not added again (heldReads, taint.ts).
	const held = heldReads(to.entries);
	for (const entry of from.entries) {
		if (held.has(entry.fingerprints)) continue;
		to.entries.push({ ...entry, timestamp: Date.now(), runId: toSessionId });
		to.hashes += entry.fingerprints.length;
	}
	for (const digest of from.seen) to.seen.add(digest);
	// The parent takes the child's reads in now, with its result.
	for (const name of from.lastRead.keys()) to.lastRead.set(name, Date.now());
	return true;
}
