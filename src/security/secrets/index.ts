// Barrel for the secret-detection cluster (scanning, known-secret registry,
// credential patterns, outbound-payload decomposition). Exports only what
// external callers actually import — surveyed 2026-07-11. Must not import
// from ../layer (dep direction is layer -> secrets, one-way).
export { isAnyBase64Char } from "./char-runs.js";
export { decodedFromAnyStart } from "./secret-decode-engine.js";
export { scanForSecrets, secretsWithEffect, scanKnownSecretValues, scanHeldValues, redactSecrets, decodedPayloadViews, matchTier, secretMatchPhrase, isSecretScannedFile } from "./secret-scanner.js";
export {
	isSecretShaped,
	isEmailAddress,
	knownSecretValues,
	GUESSED_SOURCE, registerRedactedSecretValue,
	unregisterRedactedSecretValue,
	isHeldSecret,
	knownEvidence,
	envSecretSource,
	heldSecretsIn,
	knownSecretsIn,
	keepOnlyFromSource,
	sessionOutputSource,
	vaultNameOf,
	appSecretSource,
	vaultSecretSource,
	isAppAtRestSecretBasename,
	APP_AT_REST_SECRET_BASENAMES,
	isProjectedSecretsRelPath,
	isContainerSecretsMountPath,
	PROJECTION_ROOT_DIRNAME,
	PROJECTION_SECRETS_DIRNAME,
	CONTAINER_SECRETS_MOUNT,
} from "./known-secrets.js";
export { CREDENTIAL_ENV_PREFIXES, CREDENTIAL_KEY_PATTERNS, CREDENTIAL_KEY_NAMES, CREDENTIAL_PATTERNS, catalogMatches, isVendorsKey, redact, maskForDisplay, isMaskedDisplay, namesCredential, knownKeyFormatSpans } from "./credential-patterns.js";
export { credentialNameClass, nameHoldsCredential } from "./credential-name-words.js";
export { forAnyLength, jwtSearch } from "./token-search.js";
export { hasSecretEffect, restsAlsoOn, sendVerdict, canClearSecret, readsShapes, hasEffectWhateverFound } from "./evidence.js";
export type { SecretEvidence, SecretEffect, SecretFinding } from "./evidence.js";
export type { SecretMatch } from "./secret-scanner.js";
export { encodesItsWords } from "./encoded-file-spans.js";
export { redactCredentials, redactEventCredentials, redactLeaves } from "./credentials.js";
export { maskErrorText } from "./error-text-mask.js";
export { isReferenceField, redactReference } from "./reference-fields.js";
export { outboundPayloadParts } from "./outbound-payload.js";
export { isShownInFiles } from "./public-values.js";
export { envCredentials, envSecretEvidence } from "./env-secrets.js";
export { isStoredSetting } from "./stored-setting.js";
export { carriesOnly, guessedSecretsIn, holdsLargerSecret, recordUserGiven, userGaveSecret, vaultEntriesNote } from "./user-given.js";
export type { EnvCredential, EnvSecret, Setting } from "./env-secrets.js";
export { parseEnvFile, assignmentIn, maskFrom, ValueReader, ENV_VALUE_MASK } from "./env-file.js";
export type { EnvAssignment, EnvFile, EnvLine } from "./env-file.js";
export { isPlainValue, isStrongValue } from "./plain-value.js";
