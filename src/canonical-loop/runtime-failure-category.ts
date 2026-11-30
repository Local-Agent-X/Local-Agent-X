/**
 * Which kind of runtime failure an op hit, in the vocabulary runtime failover
 * (runtime-failover.ts) decides by: whether to try another target, and whether
 * the failure says something about the target worth routing on.
 */
import { classify, type ErrorCategory } from "../resilience-policy.js";

/** A failure the op's own controls raised: never a reason to try another target. */
const NOT_A_RUNTIME_FAILURE = /\b(approval|policy|security|verification|cancel\w*|abort\w*)\b/;
/**
 * Failover reads a bare 402 or 404 and any billing or payment word more
 * loosely than classify() does for every caller ("got 404 from upstream",
 * "billing issue on your account"): this text is a runtime's own failure,
 * not a tool's, and these have always failed over.
 */
const FAILOVER_LOOSE_SIGNALS: ReadonlyArray<[string, RegExp]> = [
  ["billing", /\b(402|billing|payment|credit.*exhausted)\b/],
  ["model_not_found", /\b(404|model not found|invalid model|unknown model)\b/],
];
/** Failure codes the runtime reports for itself, by the failover word each means. */
const FAILOVER_BY_CODE: Readonly<Record<string, string>> = {
  // A delegated runtime that cannot be rebuilt yet (runtime-reconstruction-failure.ts).
  runtime_reconstruction_unavailable: "timeout",
};
const SERVER_ERROR = /\b(500|502|server error|internal server error|bad gateway|upstream error)\b/;
const FAILOVER_BY_CATEGORY: Partial<Record<ErrorCategory, string>> = {
  rateLimit: "rate_limit", auth: "auth", billing: "billing", modelNotFound: "model_not_found",
  timeout: "timeout", network: "timeout",
};

/**
 * The failover category of a runtime failure, read through classify() in
 * resilience-policy.ts, the one owner of what kind of failure this is; this
 * file maps its categories to failover's words, after the loose signals and
 * the runtime's own codes above. Its own regex used to disagree:
 * `content_filter` could never match once underscores became spaces, a plain
 * quota error did not fail over, and any "capacity" did.
 */
export function normalizeRuntimeFailure(code: string, message = ""): string | null {
  const text = `${code} ${message}`;
  const words = text.toLowerCase().replace(/[_-]+/g, " ");
  if (NOT_A_RUNTIME_FAILURE.test(words)) return null;
  for (const [failure, signal] of FAILOVER_LOOSE_SIGNALS) if (signal.test(words)) return failure;
  const byCode = FAILOVER_BY_CODE[code.toLowerCase()];
  if (byCode) return byCode;
  const status = Number(/^(?:http[_ ]?)?([1-5]\d\d)\b/i.exec(code)?.[1]) || undefined;
  const category = classify({ message: text, ...(status ? { statusCode: status } : {}) });
  if (category === "overload") return SERVER_ERROR.test(words) ? "server_error" : "overloaded";
  return FAILOVER_BY_CATEGORY[category] ?? null;
}
