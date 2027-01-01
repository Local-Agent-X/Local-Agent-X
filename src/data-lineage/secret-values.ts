/**
 * Data Lineage — secret VALUES in tool output.
 *
 * The model must never see a secret's bytes, and it must never lose the rest
 * of the output that carried them. Both halves of that used to fail in
 * opposite directions: an http_request body had each secret-shaped span
 * replaced by a marker (so the model could not tell WHICH names it had just
 * fetched), while a shell command whose output held one real key had the
 * WHOLE output replaced by a stub (the "eyes turned off" failure — a
 * `supabase secrets list` vanished because one row matched).
 *
 * This module is the one seam that does it right, for every output channel:
 *   - mask each secret VALUE in place (`gho_****`) and keep every name, digest,
 *     label and line around it;
 *   - REGISTER each masked value as a known secret, so the outbound scan
 *     (secret-scanner.ts scanKnownValues — raw, base64/hex/percent-encoded and
 *     unicode-normalized views) blocks it at every egress sink even though the
 *     session is not tainted. The model never saw the bytes, so under the
 *     delivery-point invariant nothing entered context and nothing else is
 *     locked; the registry, not session taint, is what stops the value leaving.
 *     A key recognised only by its vendor's exact format (an `exact` entry of credential-patterns.ts)
 *     is masked and not registered: the format finds it again wherever it goes.
 *
 * Detection is the canonical catalog: credential formats, registered values,
 * fields whose NAME is a credential's (credential-patterns.ts
 * namesCredential), and a store's `{name, value}` records whose name or type
 * says the value is a credential. Never the entropy pass: on the web a random-looking string
 * is almost always an identifier (a Drive file id, a Twilio Account SID, a
 * pagination cursor), and masking one both blinded the model to it and
 * registered it, so every later call carrying that id was refused, in every
 * session, until restart. A secret of no known format under no credential
 * name can reach the model; it still cannot leave for any site that did not
 * show it (the outbound scan keeps the entropy pass, site-provenance.ts).
 */

import {
  scanForSecrets,
  scanHeldValues,
  scanKnownSecretValues,
  GUESSED_SOURCE, registerRedactedSecretValue,
  isSecretShaped,
  maskForDisplay,
  isMaskedDisplay,
  namesCredential,
  knownKeyFormatSpans,
  isShownInFiles,
  hasSecretEffect, isVendorsKey,
  restsAlsoOn,
  canClearSecret,
  readsShapes,
  type SecretFinding,
} from "../security/secrets/index.js";
import { SECRET_SCAN_CAP } from "./paths.js";
import { createLogger } from "../logger.js";

const logger = createLogger("data-lineage");

// An endpoint that SERVES secrets — a vault, a project's secrets/credentials
// listing, a key set. The run rules used to quarantine the run on this URL shape
// followed by any POST (pure sequence, no data flow); LAX now uses the same
// shape for what actually protects the values: treating every value the
// endpoint returns as a secret, whether or not it looks like one.
// Judged by a host label (vault.example.com, myvault.vault.azure.net,
// secretsmanager.…amazonaws.com) or a whole path segment (/secrets, /secret/,
// /credentials): a substring anywhere in the URL also caught repositories and
// pages that merely carry the word (github.com/acme/vault-ui).
const SECRET_HOST_LABEL_RE = /vault|secrets|credentials/;
const SECRET_PATH_SEGMENTS: ReadonlySet<string> = new Set(["vault", "secret", "secrets", "credentials"]);

export function isSecretEndpointUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  const path = parsed.pathname.toLowerCase();
  return parsed.hostname.toLowerCase().split(".").some((label) => SECRET_HOST_LABEL_RE.test(label)) ||
    path.split("/").some((segment) => SECRET_PATH_SEGMENTS.has(segment)) ||
    path.includes("/.well-known/keys");
}

// A JSON string field, key and value. A secrets endpoint answers with the
// `{name, value}` record shape (Supabase, Vercel, Doppler, Vault's data map), so
// there every `value` is a secret; anywhere else a field is one when its key
// names a credential (access_token, client_secret, apiKey, password).
const JSON_STRING_FIELD_RE = /"((?:[^"\\]|\\.){1,64})"\s*:\s*"((?:[^"\\]|\\.)*)"/g;

// A secrets store lists each entry as a record — Vercel `{key, value, type}`,
// AWS SSM `{Name, Type, Value}`, Supabase `{name, value}`. The value's own key
// names nothing; its siblings do: a name that names a credential, or a type the
// store itself declares secret. Judged from the response, per innermost
// object, so it holds whatever URL served it (a URL list never covers every
// store). An object with braces inside its strings is not split this way.
const RECORD_NAME_KEYS: ReadonlySet<string> = new Set(["name", "key"]);
const SECRET_RECORD_TYPES: ReadonlySet<string> = new Set(["securestring", "secret", "sensitive", "encrypted"]);
const FLAT_OBJECT_RE = /\{[^{}]*\}/g;

/** Where each credential record's `value` string starts in `head`. */
function credentialRecordValueStarts(head: string): Set<number> {
  const starts = new Set<number>();
  for (const obj of head.matchAll(FLAT_OBJECT_RE)) {
    let credential = false;
    let valueStart = -1;
    for (const m of obj[0].matchAll(JSON_STRING_FIELD_RE)) {
      const [field, key, raw] = m;
      const k = key.toLowerCase();
      if (RECORD_NAME_KEYS.has(k) && namesCredential(raw)) credential = true;
      else if (k === "type" && SECRET_RECORD_TYPES.has(raw.toLowerCase())) credential = true;
      else if (k === "value") valueStart = (obj.index ?? 0) + (m.index ?? 0) + field.length - 1 - raw.length;
    }
    if (credential && valueStart >= 0) starts.add(valueStart);
  }
  return starts;
}

// A value that names a place, not a credential: a URL, a host[:port], an
// address. Secrets stores hold these next to real keys (SUPABASE_URL, a DB
// host). They are masked like every other value the endpoint returned, but
// NOT registered — a registered value is refused at every egress sink, and
// refusing every later request to the project's own URL would brick the work
// the secrets exist for.
const LOCATOR_VALUE_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|[\w.+-]+@[\w-]+(?:\.[\w-]+)+$|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/|$))/i;

// An endpoint value shorter than this is masked but not registered. The
// registry matches unanchored substrings, so a short value (`us-east-1`,
// `production`) would refuse every later payload that happens to contain it.
// Twelve is the catalog's own bar for a Key-Value credential (credential-
// patterns.ts); a value the scanner itself recognised is registered regardless.
const MIN_REGISTERED_ENDPOINT_VALUE = 12;

export interface MaskOptions {
  /** Mask only registered values (the user's stored secrets, the operator
   *  token, values an earlier mask withheld) and exact vendor key formats. For a file read or search, where
   *  a credential-SHAPED string is the content being worked on — a test
   *  fixture's example key — and masking it would break the edit after. */
  knownOnly?: boolean;
  /** With `knownOnly`, a dotenv template's text: the catalog's vendor shapes
   *  are masked in it too. It is committed for others to read, so a real key
   *  there is a leak and not the content being worked on. */
  vendorShapes?: boolean;
  /** Values a credential file's own judge found to be no credential (a public
   *  key under a public name, an identifier) or a template publishes: a label
   *  beside one, or a public key's format, is no reason to mask it here. */
  ordinary?: ReadonlySet<string>;
  /** The text came from a secrets-serving endpoint (isSecretEndpointUrl):
   *  every JSON `"value"` that could be a secret is one, shape or not. */
  endpoint?: boolean;
}

export interface MaskedSecrets {
  text: string;
  /** How many values were masked. */
  masked: number;
  /** Catalog names of what was masked — never the values. */
  kinds: string[];
  /** The plaintext values to register, for registration only. Never log or return to the model. */
  values: string[];
  /** Those of them that only a guess took for a secret, wherever they stood. */
  guessed: string[];
  /** Each value hidden and what stands in its place. Never log or return to the model. */
  hidden: Array<{ value: string; shown: string }>;
}

/** `value`: what registering the span would register; null when it is a value no
 *  registry should match on, whatever the span rests on. */
interface Span { start: number; end: number; replacement: string; value: string | null; kind: string; finding: SecretFinding }

/** Which rows of evidence.ts this text answers to. */
function lanesOf(opts: MaskOptions): { hide: "hide:output" | "hide:file" | "hide:template"; remember: "remember:output" | "remember:file" | "remember:template" } {
  return {
    hide: !opts.knownOnly ? "hide:output" : opts.vendorShapes ? "hide:template" : "hide:file",
    remember: opts.vendorShapes ? "remember:template" : opts.knownOnly ? "remember:file" : "remember:output",
  };
}

/** Is `value` nothing to hide here: public by design, or its own file's setting? */
function isCleared({ evidence }: SecretFinding, value: string, opts: MaskOptions): boolean {
  const ordinary = opts.ordinary?.has(value) === true;
  if (ordinary && canClearSecret(evidence, "ordinary-setting")) return true;
  return (ordinary || opts.knownOnly === true) && canClearSecret(evidence, "public") && isShownInFiles(value);
}

function jsonFieldSpans(head: string, endpoint: boolean): Span[] {
  const spans: Span[] = [];
  const recordValues = credentialRecordValueStarts(head);
  for (const m of head.matchAll(JSON_STRING_FIELD_RE)) {
    const [, key, raw] = m;
    const start = (m.index ?? 0) + m[0].length - 1 - raw.length;
    const fromEndpoint = endpoint && key === "value";
    const fromRecord = recordValues.has(start);
    if (!raw || !(fromEndpoint || fromRecord || namesCredential(key))) continue;
    let value: string;
    try { value = JSON.parse(`"${raw}"`); } catch { continue; }
    // A value this masker already rendered (`corr****`) is shaped enough to
    // pass isSecretShaped; masking it again to `****` would throw the prefix
    // away on the seam's second pass and make the pass non-idempotent.
    if (isMaskedDisplay(value) || !isSecretShaped(value)) continue;
    spans.push({
      start, end: start + raw.length, replacement: maskForDisplay(value),
      value: LOCATOR_VALUE_RE.test(value) || value.length < MIN_REGISTERED_ENDPOINT_VALUE ? null : value,
      kind: fromEndpoint ? "Secrets Endpoint Value" : fromRecord ? "Credential Record" : "Credential Field",
      finding: { evidence: "field" },
    });
  }
  return spans;
}

function scannerSpans(head: string, opts: MaskOptions): Span[] {
  const spans: Span[] = [];
  const { hide } = lanesOf(opts);
  for (const m of readsShapes(hide) ? scanForSecrets(head).matches : scanKnownSecretValues(head)) {
    // In a template only what it rests on first counts, as it did before a match
    // said what else it rests on: there a labelled value is shown, and one that
    // is an encoded key as well is not told apart.
    if (!hasSecretEffect(hide === "hide:template" ? m.evidence : m, hide)) continue;
    if (m.valueStart !== undefined && m.valueEnd !== undefined) {
      const value = head.slice(m.valueStart, m.valueEnd);
      if (isCleared(m, value, opts)) continue;
      spans.push({ start: m.valueStart, end: m.valueEnd, replacement: maskForDisplay(value), value, kind: m.pattern, finding: m });
      continue;
    }
    // No nameable value (a PEM block, an encoded or normalized view, a
    // registered value): the whole span is the secret, and an encoded blob is
    // registered as-is so its verbatim form is caught too.
    const value = head.slice(m.startIndex, m.endIndex);
    spans.push({ start: m.startIndex, end: m.endIndex, replacement: `[redacted-secret:${m.pattern}]`, value, kind: m.pattern, finding: m });
  }
  return spans;
}

const EXACT = { evidence: "exact" } as const satisfies SecretFinding;

/** Keys in an exact vendor format, for a text that gets no scan for shapes (the
 *  scan reports them itself). A format its vendor publishes stays in a file being
 *  read (public-values.ts). */
function keyFormatSpans(head: string, opts: MaskOptions): Span[] {
  const { hide } = lanesOf(opts);
  if (readsShapes(hide) || !hasSecretEffect("exact", hide)) return [];
  return knownKeyFormatSpans(head)
    .map(({ start, end, name }) => ({ start, end, replacement: maskForDisplay(head.slice(start, end)), value: head.slice(start, end), kind: name, finding: { ...EXACT } }))
    .filter(({ value }) => !isCleared(EXACT, value, opts));
}

/**
 * Mask every secret value in `text` in place. Pure: registers nothing. The
 * scan is capped like detectSecretsInOutput (the tail past the cap passes
 * through unchanged — the accepted edge for a >256KB output).
 */
export function maskSecretValues(text: string, opts: MaskOptions = {}): MaskedSecrets {
  if (!text || typeof text !== "string") return { text: text ?? "", masked: 0, kinds: [], values: [], guessed: [], hidden: [] };
  const head = text.length > SECRET_SCAN_CAP ? text.slice(0, SECRET_SCAN_CAP) : text;
  const tail = text.length > SECRET_SCAN_CAP ? text.slice(SECRET_SCAN_CAP) : "";

  const { hide, remember } = lanesOf(opts);
  const spans = [...(!hasSecretEffect("field", hide) ? [] : jsonFieldSpans(head, !!opts.endpoint)), ...scannerSpans(head, opts), ...keyFormatSpans(head, opts)];
  const { text: out, kept, beside } = replaceSpans(head, spans);
  const kinds = new Set<string>();
  const values = new Set<string>();
  const facts = new Set<string>();
  for (const s of [...kept, ...beside]) {
    kinds.add(s.kind);
    if (s.value === null || !hasSecretEffect(s.finding, remember)) continue;
    values.add(s.value);
    if (hasSecretEffect(s.finding, "seen:for-a-fact")) facts.add(s.value);
  }
  return { text: out + tail, masked: kept.length, kinds: [...kinds], values: [...values], guessed: [...values].filter((v) => !facts.has(v)), hidden: kept.map((s) => ({ value: head.slice(s.start, s.end), shown: s.replacement })) };
}

/** `text` with each span replaced. Earliest start first, longest first on a
 *  tie. A span inside one already kept is dropped (the full PEM block wins over
 *  its BEGIN line, the endpoint value over the shape match inside it). One that
 *  reaches past it is hidden to its own end by the same mask: dropped, it left
 *  its end in sight. That one comes back in `beside`, to be remembered by itself,
 *  and so does a vendor's key a labelled value or an address took in from behind
 *  a space (`secret=…;token: ghp_…`). A span over the very same text rests on that
 *  as well: a key's exact format does not take back what the label before it says. */
function replaceSpans(text: string, spans: Span[]): { text: string; kept: Span[]; beside: Span[] } {
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: Span[] = [];
  const beside: Span[] = [];
  let coveredTo = -1;
  let space = -1; // the first behind the last kept span's start, once asked for
  const takenIn = (s: Span, by: Span): boolean => {
    if (!isVendorsKey(s.finding.evidence) || (by.finding.evidence !== "label" && by.finding.evidence !== "connection")) return false;
    if (space === -1) space = by.start + text.slice(by.start, by.end).search(/\s|$/);
    return space < s.start;
  };
  for (const s of spans) {
    const last = kept[kept.length - 1];
    if (last && s.start === last.start && s.end === last.end) restsAlsoOn(last.finding, [s.finding.evidence, ...(s.finding.also ?? [])]);
    if (s.start < coveredTo) {
      if (s.end > coveredTo || takenIn(s, last)) beside.push(s);
      if (s.end > coveredTo) last.end = coveredTo = s.end;
      continue;
    }
    kept.push(s);
    space = -1;
    coveredTo = s.end;
  }
  let out = text;
  for (const s of [...kept].reverse()) out = out.slice(0, s.start) + s.replacement + out.slice(s.end);
  return { text: out, kept, beside };
}

/**
 * Mask every occurrence of `values` in `text` in place — raw, encoded or
 * normalized, through the known-value pass — for secrets that belong to one
 * result only (what a page held while an evaluate script ran). Registers
 * nothing: they are the page's, not the user's, and would refuse the page's
 * own traffic at every egress sink.
 */
export function maskHeldValues(text: string, values: readonly string[], kind: string): { text: string; masked: number } {
  if (!text || values.length === 0) return { text, masked: 0 };
  const spans: Span[] = scanHeldValues(text, values, kind).filter((m) => hasSecretEffect(m, "hide:output")).map((m) => ({
    start: m.startIndex, end: m.endIndex, replacement: `[redacted-secret:${kind}]`, value: null, kind, finding: m,
  }));
  const { text: out, kept } = replaceSpans(text, spans);
  return { text: out, masked: kept.length };
}

/**
 * Mask every secret value in a tool output AND register each one as a known
 * secret (but a key known only by its vendor's format), so the outbound scan blocks it at every egress sink. The one call
 * every output channel makes (http_request / web_fetch before their `find`
 * filter, and the delivery seam over every tool result). Idempotent: masked
 * text scans clean, so a second pass changes nothing.
 */
export function withholdSecretValues(text: string, opts: MaskOptions = {}): { text: string; masked: number; kinds: string[] } {
  const r = maskSecretValues(text, opts);
  const guessed = new Set(r.guessed);
  for (const v of r.values) {
    if (guessed.has(v)) registerRedactedSecretValue(v, GUESSED_SOURCE);
    else registerRedactedSecretValue(v);
  }
  if (r.masked > 0) {
    logger.info(`${r.masked} secret value(s) masked before delivery, ${r.values.length} registered as known secrets (${r.kinds.join(", ")})`);
  }
  return { text: r.text, masked: r.masked, kinds: r.kinds };
}

/** Whether a text a person wrote names a credential. A name is a word of it, or two in a row ("api key"), in the catalogue's sense
 *  (namesCredential), whatever else is said beside it. For a caller that keeps a copy of
 *  the text and can do without it: "the password is 4821" shows no value to mask. */
export function mentionsCredential(text: string): boolean {
  const words = text.normalize("NFKC").match(/[A-Za-z]+/g) ?? [];
  return words.some((word, i) => namesCredential(word) || (i > 0 && namesCredential(`${words[i - 1]}_${word}`)));
}

/** The one-line note appended to an output whose values were masked. */
export function secretsMaskedNote(masked: number, kinds: string[]): string {
  return (
    `[${masked} secret value${masked === 1 ? "" : "s"} masked (${kinds.join(", ")}): the values were withheld from the model context ` +
    `and must not be sent off-box. Names and everything else are shown as-is. ` +
    `If a credential is needed, use a {{SECRET_NAME}} placeholder or ask the user.]`
  );
}
