// Who gets hold of a secret, and on whose say it acts. Every file outside this
// folder that uses a finder (what produces findings, or answers "is this a
// secret") is listed here with the finders it uses, the rows of evidence.ts it
// asks for, and why, when it asks for none. A new user, a new finder used by an
// old one, a row asked for that is not listed, or a finding's own label read
// and not listed, fails. The compiler answers who uses what
// (finder-uses.test-helper.ts), so a rename or a barrel hides nothing.
//
// What it cannot see: a listed file that puts a finder's answer in a variable
// and then decides by that, and a pattern built from a template.
import { beforeAll, describe, expect, it } from "vitest";
import { exportsOfOwners, programOf, rowsAskedByOwners, usesOf, type FileUse } from "./finder-uses.test-helper.js";

/** This folder's exports that find a secret or say whether something is one. */
const FINDERS = [
  "scanForSecrets", "scanKnownSecretValues", "scanHeldValues", "scanKnownValues", "scanNormalizedView", "scanEncodedViews", "secretsWithEffect", "redactSecrets",
  "CREDENTIAL_PATTERNS", "INSIDE_WORD", "INSIDE_BYTES", "CREDENTIAL_KEY_PATTERNS", "CREDENTIAL_KEY_NAMES", "CREDENTIAL_KEY_TERMS", "CREDENTIAL_ENV_PREFIXES", "catalogMatches", "patternEvidence", "isVendorsKey",
  "namesCredential", "namesWhereCredentialLives", "isPlaceholderValue", "isCodeForCredential", "isStandInValue", "excuseOf", "isDocumentedSignIn", "isFiller", "credentialNameClass", "nameHoldsCredential", "redact", "redactCredentials", "redactEventCredentials", "redactLeaves", "redactReference", "maskErrorText",
  "knownKeyFormatSpans", "maskKnownKeyFormats", "replacePemBlocks", "detectHighEntropyTokens", "looksRandom", "looksLikeKeyMaterial",
  "envCredentials", "isStrongValue", "isPlainValue", "isStoredSetting", "identifierStanding",
  "isPublicName", "isPublicSetting", "isPublicValue", "isShownInFiles",
  "isSecretShaped", "isHeldSecret", "knownEvidence", "knownSecretsIn", "knownSecretValues", "hasKnownSecretValues", "heldSecretsIn", "redactKnownSecrets",
  "carriesOnly", "guessedSecretsIn", "holdsLargerSecret", "userGaveSecret", "addsNothingTo",
];
/** Its other exports: the table, text mechanics, sources, names of files. */
const NOT_FINDERS = [
  "forAnyLength",
  "EXCUSES",
  "SECRET_EFFECTS", "SECRET_CLEARANCES", "hasSecretEffect", "canClearSecret", "sendVerdict", "matchTier", "readsShapes", "hasEffectWhateverFound", "restsAlsoOn", "envSecretEvidence", "disguisedEvidence",
  "hexWordRuns", "isAnyBase64Char", "isDigit", "isHexDigit", "isStdBase64Char", "isUrlBase64Char", "isWordChar", "maximalRuns", "paddedClassRuns", "encodedFileSpans", "encodesItsWords", "integrityDigestSpans", "isNameWithCode", "isCamelIdentifier", "kindChanges", "jwtSearch", "blockSearch", "readsAsWords", "isWrittenName", "hasRandomTexture",
  "ENV_VALUE_MASK", "isMaskedDisplay", "maskForDisplay", "maskSecret", "maskValue", "isPlainNumber", "isPath", "isSwitchOrNumber", "isUrl", "isEmailAddress", "jwtRole",
  "ValueReader", "assignmentIn", "maskFrom", "parseEnvFile", "outboundPayloadParts", "isReferenceField", "isSecretScannedFile", "secretMatchPhrase",
  "ENCODED_SCHEMES", "decodeBudgetFor", "decodedFromAnyStart", "peelEncodedRuns", "decodedPayloadViews", "buildNormalizedView", "uninspectedMatch",
  "renderingsOf", "replaceStanding", "standsIn", // where a value they are given stands
  "APP_AT_REST_SECRET_BASENAMES", "CONTAINER_SECRETS_MOUNT", "PROJECTION_ROOT_DIRNAME", "PROJECTION_SECRETS_DIRNAME", "isAppAtRestSecretBasename", "isContainerSecretsMountPath", "isProjectedSecretsRelPath",
  "GUESSED_SOURCE", "appSecretSource", "envSecretSource", "sessionOutputSource", "vaultNameOf", "vaultSecretSource", "vaultEntriesNote", "keepOnlyFromSource", "registerRedactedSecretValue", "unregisterRedactedSecretValue", "recordUserGiven",
];
/** Finders built on them elsewhere, and where. */
const FINDERS_ELSEWHERE: Record<string, string> = {
  detectSecretsInOutput: "src/data-lineage/paths.ts", isCredentialShapedFile: "src/data-lineage/paths.ts", isSensitiveAttachmentPath: "src/data-lineage/paths.ts",
  maskSecretValues: "src/data-lineage/secret-values.ts", withholdSecretValues: "src/data-lineage/secret-values.ts", maskHeldValues: "src/data-lineage/secret-values.ts",
  unvouchedSecretMatches: "src/browser/site-provenance.ts", classifyData: "src/threat/classification.ts",
};

interface Listed {
  uses: readonly string[];
  /** Rows of evidence.ts, and `send`. */
  asks?: readonly string[];
  /** What of a finding it reads for itself, and patterns of its own. */
  reads?: readonly string[];
  ownPatterns?: number;
  why?: string;
}

const NAMES_IT = ["SecretMatch.pattern"]; // a message or a log line says what was found

/** Acts on a finding by the table. */
const ASKS: Record<string, Listed> = {
  "src/browser/evaluate-held-secrets.ts": { uses: ["isSecretShaped", "maskHeldValues", "namesCredential", "secretsWithEffect"], asks: ["hide:page-storage"], why: "a cookie, a password field or a storage entry named for a credential is the page's secret by where it stands" },
  "src/browser/secret-on-screen.ts": { uses: ["namesCredential", "secretsWithEffect"], asks: ["refuse:screenshot", "refuse:screenshot-credential-field"], reads: NAMES_IT, why: "the field's name picks which of the two rows it asks" },
  "src/browser/site-provenance.ts": { uses: ["detectHighEntropyTokens", "scanForSecrets", "unvouchedSecretMatches"], asks: ["shown-by-site", "user-typed"], why: "records the random-looking text a site showed; the caller asks for the effect" },
  "src/data-lineage/paths.ts": { uses: ["detectSecretsInOutput", "envCredentials", "isCredentialShapedFile", "isSensitiveAttachmentPath", "scanForSecrets", "secretsWithEffect"], asks: ["refuse:template-file", "seal:undo-copy"], reads: NAMES_IT, why: "detectSecretsInOutput asks for the row its caller names" },
  "src/data-lineage/secret-values.ts": { uses: ["isSecretShaped", "isShownInFiles", "isVendorsKey", "knownKeyFormatSpans", "maskHeldValues", "maskSecretValues", "namesCredential", "scanForSecrets", "scanHeldValues", "scanKnownSecretValues", "withholdSecretValues"], asks: ["hide:output", "ordinary-setting", "public", "seen:for-a-fact"], reads: ["SecretFinding.evidence", "SecretFinding.evidence compared", "SecretFinding.also", ...NAMES_IT], why: "the lane's row is worked out from the result (lanesOf); two findings over one text are one, that rests on both; a template, and what clears a value, go by what it rests on first" },
  "src/net/egress-send.ts": { uses: ["holdsLargerSecret", "scanKnownSecretValues", "userGaveSecret"], asks: ["refuse:wire", "user-typed"], why: "a secret with an approved one inside it is looked for before the approved one is taken out" },
  "src/net/egress-user-channel.ts": { uses: ["scanForSecrets"], asks: ["refuse:user-channel"], reads: ["ScanResult.clean"], why: "`clean` is the answer only while the row covers whatever is found (hasEffectWhateverFound)" },
  "src/ops/redacted-ends.ts": { uses: ["secretsWithEffect"], asks: ["hide:record"], why: "where a cut may come without halving what redactor.ts then masks" },
  "src/self-edit/exfil-scan.ts": { uses: ["secretsWithEffect"], asks: ["hold:self-edit"], reads: NAMES_IT },
  "src/threat/classification.ts": { uses: ["CREDENTIAL_KEY_NAMES", "CREDENTIAL_PATTERNS", "catalogMatches", "classifyData", "isVendorsKey"], asks: ["restrict:result"], reads: ["CredentialPattern.type compared"], ownPatterns: 1, why: "scores every key shape of the catalog, and shorter JWTs than it takes; what stands after a label has a guard of its own here, stricter than the catalog's, since a false alarm costs the chat its network" },
  "src/threat/tool-chain.ts": { uses: ["unvouchedSecretMatches"], asks: ["restrict:sent"], reads: NAMES_IT },
  "src/tool-execution/typed-passwords.ts": { uses: ["isPlainValue", "isStrongValue"], asks: [], ownPatterns: 1, why: "in a chat restricted after a leak, what the owner typed as a password stays in, and what could be one is said on the card" },
  "src/tool-execution/carried-private.ts": { uses: ["knownSecretValues", "namesCredential", "scanForSecrets", "secretsWithEffect"], asks: ["refuse:bytes", "send"], why: "in a chat restricted after a leak, a field named for a password stays in whatever its value rests on" },
  "src/tool-execution/command-files.ts": { uses: ["envCredentials"], asks: ["hide:beside-template", "withhold:reshaped"] },
  "src/tool-execution/env-mask.ts": { uses: ["nameHoldsCredential"], asks: ["hide:output", "remember:env-file"], why: "a name beside a file's own value says where that value is printed" },
  "src/tool-execution/held-secret-write-gate.ts": { uses: ["heldSecretsIn", "isStoredSetting", "knownEvidence"], asks: ["refuse:write"], why: "a vault entry that is plainly a setting may be written" },
  "src/tool-execution/printed-files.ts": { uses: ["detectSecretsInOutput", "maskSecretValues"], asks: ["withhold:work-root-env"] },
  "src/tool-execution/publish-key-findings.ts": { uses: ["secretsWithEffect"], asks: ["hold:publish", "hold:publish-outside"] },
  "src/tool-execution/sensitive-read-taint.ts": { uses: ["detectSecretsInOutput", "withholdSecretValues"], asks: ["withhold:work-root-env"] },
  "src/tool-execution/shell-block-guidance.ts": { uses: ["carriesOnly", "detectSecretsInOutput", "guessedSecretsIn", "knownSecretsIn", "scanKnownSecretValues"], asks: ["refuse:command", "refuse:tainted-command", "user-typed"], why: "knownSecretsIn reads what the owner typed" },
  "src/tool-execution/taint-scope.ts": { uses: ["detectSecretsInOutput"], asks: ["keep-taint"] },
  "src/tools/http-egress-guard.ts": { uses: ["classifyData", "isSensitiveAttachmentPath", "secretsWithEffect", "unvouchedSecretMatches"], asks: ["refuse:attachment", "send"], reads: NAMES_IT, why: "classifyData finds card numbers here, not credentials" },
};

/** Hands a text to a masker that hides whatever it finds, and decides nothing. */
const MASKS: Record<string, readonly string[]> = {
  "src/agents/scheduled-run.ts": ["redactCredentials"],
  "src/anthropic-client/warm-pool/spawn.ts": ["maskErrorText"],
  "src/app-runtime/app-description.ts": ["redactKnownSecrets"],
  "src/canonical-loop/adapters/transport-retry.ts": ["maskErrorText"],
  "src/canonical-loop/middlewares/external-change-diff.ts": ["withholdSecretValues"],
  "src/canonical-loop/turn-loop/op-steps.ts": ["redactKnownSecrets"],
  "src/canonical-loop/turn-loop/op-transcript.ts": ["redactKnownSecrets"],
  "src/chat-ws/frames.ts": ["redactEventCredentials"],
  "src/cron/cron-service-types.ts": ["redactCredentials"],
  "src/cron/mission-report.ts": ["redactCredentials"],
  "src/cron/run-history.ts": ["redactCredentials"],
  "src/mcp-client/oauth-bearer.ts": ["redactCredentials"],
  "src/mcp-client/oauth-discovery.ts": ["redactCredentials"],
  "src/mcp-client/remote-tools.ts": ["redactKnownSecrets"],
  "src/mcp-client/remote-transport-base.ts": ["redactCredentials"],
  "src/mcp-serve/peer-turn.ts": ["redactCredentials", "redactKnownSecrets"],
  "src/mcp-serve/watch-names.ts": ["redactCredentials", "redactKnownSecrets"],
  "src/memory/curate-classifier.ts": ["redactKnownSecrets"],
  "src/memory/end-of-turn-write.ts": ["redactKnownSecrets"],
  "src/memory/owner-judged.ts": ["redactKnownSecrets"],
  "src/memory/tools/search/search-past-sessions.ts": ["withholdSecretValues"],
  "src/memory/utils.ts": ["redact"],
  "src/memory/write-safely.ts": ["redact", "redactKnownSecrets"],
  "src/protocols/vendor-drift.ts": ["redactSecrets"],
  "src/provider-error.ts": ["maskErrorText"],
  "src/self-edit/bypass-runner.ts": ["redactSecrets"],
  "src/self-edit/sandbox.ts": ["redactSecrets"],
  "src/server-utils.ts": ["redactCredentials", "redactEventCredentials"],
  "src/server/voice-tool-steps.ts": ["redactEventCredentials"],
  "src/session/display-copy.ts": ["redactCredentials", "redactLeaves"],
  "src/session/stored-offer.ts": ["redactKnownSecrets", "redactLeaves"],
  "src/threat/audit-trail.ts": ["redactCredentials", "redactKnownSecrets"],
  "src/tool-execution/dotenv-view.ts": ["redact"],
  "src/tool-execution/mask-over-value.ts": ["maskSecretValues"],
  "src/tool-execution/tool-message-carry.ts": ["redact", "redactKnownSecrets", "redactReference"],
  "src/tools/image-tools/generate-video.ts": ["maskErrorText"],
  "src/tools/image-tools/shared.ts": ["maskErrorText"],
  "src/tools/web-fetch.ts": ["withholdSecretValues"],
  "src/update-from-phone.ts": ["redactCredentials"],
  "src/voice/audio-ws.ts": ["maskErrorText"],
  "src/voice/realtime/openai-realtime-client.ts": ["maskErrorText"],
};

/** Decides by something other than the table, or decides nothing, and why. */
const OTHERWISE: Record<string, Listed & { why: string }> = {
  "src/agency/agent-workspace.ts": { uses: ["isSensitiveAttachmentPath"], why: "refuses a credential folder as a workspace: a rule about its path" },
  "src/anthropic-client/stream-cli/stream-parse.ts": { uses: [], ownPatterns: 1, why: "masks a tool call's arguments in one log line" },
  "src/security/benchmarks.ts": { uses: ["scanForSecrets"], reads: ["ScanResult.clean"], why: "measures the scanner: whether it found anything is the result reported" },
  "src/data-lineage/index.ts": { uses: ["detectSecretsInOutput", "isSensitiveAttachmentPath", "maskHeldValues", "maskSecretValues", "withholdSecretValues"], why: "a barrel" },
  "src/hooks/hook-engine.ts": { uses: ["CREDENTIAL_ENV_PREFIXES"], why: "leaves credential-named variables out of a hook's environment: a rule about names" },
  "src/logger.ts": { uses: ["maskErrorText", "namesCredential"], why: "masks a log line" },
  "src/ops/redactor.ts": { uses: ["redactSecrets"], ownPatterns: 2, why: "masks what goes to disk: the scanner's finds, and by field names and auth-header patterns of its own whatever stands there. Masking a log costs nothing, so it asks nobody" },
  "src/routes/security.ts": { uses: ["scanForSecrets"], why: "returns the scan of a text the owner typed to the owner" },
  "src/sanitize.ts": { uses: ["isSecretShaped", "redactKnownSecrets"], why: "re-exports them, and masks what wraps outside content" },
  "src/security-tests.ts": { uses: ["classifyData"], why: "checks the classifier itself" },
  "src/threat/threat-engine.ts": { uses: ["classifyData"], why: "scores the labels classification.ts let through (restrict:result)" },
  "src/tool-execution/capture-rollback.ts": { uses: ["isCredentialShapedFile"], why: "seals the copy when paths.ts says so (seal:undo-copy)" },
  "src/tool-execution/egress-gates.ts": { uses: ["userGaveSecret"], why: "hands the guard what the user typed" },
  "src/tools/http-request.ts": { uses: ["userGaveSecret", "withholdSecretValues"], why: "hands the guard what the user typed; masks the response" },
};

/** This folder's own modules that ask, the maskers for display, memory and logs
 *  among them. `(given)`: the caller names the row. */
const OWN_ASKS: Record<string, readonly string[]> = {
  "credential-patterns.ts": ["(given)"], // redact: hide:display, or hide:error-text
  "error-text-mask.ts": ["hide:error-text"],
  "known-secrets.ts": ["(given)"], // redactKnownSecrets: hide:known, or hide:error-text
  "secret-scanner.ts": ["(given)", "hide:record", "send"],
  "user-given.ts": ["hold:known-guess", "outlive:cleared-part", "user-typed"],
};

const LISTED: Record<string, Listed> = {
  ...ASKS, ...OTHERWISE,
  ...Object.fromEntries(Object.entries(MASKS).map(([file, uses]) => [file, { uses }])),
};

const summary = (use: FileUse) => ({ uses: [...use.finders].toSorted(), asks: [...use.asks].toSorted(), reads: [...use.reads].toSorted(), ownPatterns: use.ownPatterns.size });
const listed = (l: Listed) => ({ uses: l.uses.toSorted(), asks: (l.asks ?? []).toSorted(), reads: (l.reads ?? []).toSorted(), ownPatterns: l.ownPatterns ?? 0 });

// Each of these decides for itself what to do with a secret.
const imports = (names: string, from = "./security/secrets/index.js") => `import { ${names} } from "${from}";\n`;
const scan = imports("scanForSecrets, hasSecretEffect");
const PLANTED: Record<string, string> = {
  "a match's type": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.type !== "high-entropy-token");`,
  "a set of types": `${scan}const G = new Set(["generic"]); export const f = (t: string) => scanForSecrets(t).matches.filter((m) => G.has(m.type));`,
  "a pattern's name": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.pattern === "JWT");`,
  "a marker": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => !m.marker);`,
  "the clean flag": `${scan}export const f = (t: string) => !scanForSecrets(t).clean;`,
  "a type taken apart": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some(({ type }) => type === "generic");`,
  "a clean flag taken apart": `${scan}export const f = (t: string) => { const { clean } = scanForSecrets(t); return !clean; };`,
  "a type in a variable": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => { const k = m.type; return k === "generic"; });`,
  "a type by its key": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => m["type"] === "generic");`,
  "the evidence itself": `${scan}export const f = (t: string) => scanForSecrets(t).matches.some((m) => m.evidence === "random");`,
  "a count, beside a question about something else": `${scan}export const f = (t: string) => { hasSecretEffect("held", "refuse:write"); return scanForSecrets(t).matches.length > 0; };`,
  "a summary's matched": `${imports("detectSecretsInOutput", "./data-lineage/index.js")}export const f = (t: string) => detectSecretsInOutput(t, "keep-taint").matched;`,
  "isHeldSecret": `${imports("isHeldSecret")}export const f = (t: string) => isHeldSecret(t);`,
  "knownSecretsIn": `${imports("knownSecretsIn")}export const f = (t: string) => knownSecretsIn(t).length > 0;`,
  "whether a masker changed it": `${imports("redact")}export const f = (t: string) => redact(t) !== t;`,
  "the entropy pass": `${imports("detectHighEntropyTokens", "./security/secrets/entropy-detector.js")}export const f = (t: string) => detectHighEntropyTokens(t).length > 0;`,
  "a pattern of its own": String.raw`export const f = (t: string) => /\bghp_[A-Za-z0-9]{36}/.test(t);`,
  "a label's pattern of its own": String.raw`export const f = (t: string) => new RegExp("(?:password|secret)\\s*[:=]\\s*\\S{8,}", "i").test(t);`,
  "a finder under another name": `${imports("scanForSecrets as look")}export const f = (t: string) => look(t).matches.length;`,
  "a finder loaded when needed": `export const f = async (t: string) => (await import("./security/secrets/index.js")).scanForSecrets(t).matches.length;`,
};
const plantedAt = (what: string) => `src/zz-planted-${what.replace(/\W+/g, "-")}.ts`;
/** The same, inside files already listed: only what they read gives them away. */
const IN_LISTED: Record<string, { file: string; add: string }> = {
  "a type taken apart": { file: "src/net/egress-send.ts", add: `export const zz = (t: string) => scanKnownSecretValues(t).some(({ type }) => type === "x");` },
  "a type by its key": { file: "src/browser/site-provenance.ts", add: `export const zz = (t: string) => scanForSecrets(t).matches.some((m) => m["type"] === "x");` },
  "the evidence itself": { file: "src/threat/tool-chain.ts", add: `export const zz = (t: string) => unvouchedSecretMatches(t).some((m) => m.evidence === "random");` },
  "a count": { file: "src/net/egress-user-channel.ts", add: `export const zz = (t: string) => scanForSecrets(t).matches.length > 0;` },
  "a pattern's name": { file: "src/self-edit/exfil-scan.ts", add: `export const zz = (t: string) => secretsWithEffect(t, "hold:self-edit").some((m) => m.pattern === "JWT");` },
  "whether a masker changed it": { file: "src/memory/utils.ts", add: `export const zz = (t: string) => redact(t) !== t;` },
  "a summary's matched": { file: "src/tool-execution/taint-scope.ts", add: `export const zz = (t: string) => detectSecretsInOutput(t, "keep-taint").matched;` },
  "a row it is not listed for": { file: "src/tool-execution/publish-key-findings.ts", add: `export const zz = (t: string) => secretsWithEffect(t, "refuse:write");` },
};

describe("every reader of a finding is listed, with what it asks", () => {
  let exported: Map<string, string>;
  let uses: Map<string, FileUse>;
  let edited: Map<string, FileUse>;
  let ownRows: Record<string, string[]>;
  const names = new Set([...FINDERS, ...Object.keys(FINDERS_ELSEWHERE)]);
  const owned = (name: string, file: string) => (FINDERS_ELSEWHERE[name] ?? exported.get(name)) === file;

  beforeAll(async () => {
    const { readFileSync } = await import("node:fs");
    const program = programOf(Object.fromEntries(Object.entries(PLANTED).map(([what, text]) => [plantedAt(what), text])));
    exported = exportsOfOwners(program);
    uses = usesOf(program, names, owned);
    ownRows = rowsAskedByOwners(program);
    edited = usesOf(programOf(Object.fromEntries(Object.values(IN_LISTED).map(({ file, add }) => [file, `${readFileSync(file, "utf-8")}\n${add}\n`]))), names, owned);
  }, 180_000);

  it("knows each export of this folder for a finder or not one", () => {
    expect([...exported.keys()].toSorted()).toEqual([...FINDERS, ...NOT_FINDERS].toSorted());
  });

  it("in this folder's own modules", () => {
    expect(ownRows).toEqual(OWN_ASKS);
  });

  it("in every source file", () => {
    const found = Object.fromEntries([...uses].filter(([file]) => !file.includes("zz-planted")).map(([file, use]) => [file, summary(use)]));
    expect(found).toEqual(Object.fromEntries(Object.entries(LISTED).map(([file, l]) => [file, listed(l)])));
  });

  it.each(Object.keys(PLANTED))("catches a new file that decides by %s", (what) => {
    expect(uses.has(plantedAt(what))).toBe(true);
  });

  it.each(Object.keys(IN_LISTED))("catches a listed file that starts to decide by %s", (what) => {
    const { file } = IN_LISTED[what];
    expect(summary(edited.get(file)!)).not.toEqual(listed(LISTED[file]));
  });
});
