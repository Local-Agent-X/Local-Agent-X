/**
 * The pre-publish review's vocabulary: its op type, the outcome the gate acts
 * on, and the STRICT parser for the reviewer's answer.
 *
 * Strict because the gate blocks on it. The reviewer must answer
 *
 *     VERDICT: RED|AMBER|GREEN
 *     SEVERITY | path:line | problem | why it matters | fix
 *     ...
 *
 * and anything else — a missing or malformed verdict line, a line that is not
 * a well-formed finding, an empty answer — is FAILED, never GREEN. A lenient
 * parser that skipped an unrecognized line could skip the one red finding that
 * was written slightly off-format. The verdict is also never LOWER than the
 * worst finding: "VERDICT: GREEN" above a red finding is RED.
 *
 * When the reviewer was also given what earlier publishes left open, it answers
 *
 *     FOLLOWUP | number | FIXED or OPEN | path:line | why
 *
 * for each. Those lines decide nothing about this publish, so one that is off-format
 * or missing leaves its follow-up open and the verdict stands.
 *
 * Light on purpose (one leaf import): verification-trigger.ts reads the op type
 * for its recursion guard on every terminal event.
 */

import { OP_TYPE } from "../ops/op-types.js";

/** The review op's type — the persisted marker the recursion guards key on.
 *  Dispatch is not type-keyed (runtime.ts resolves adapters per op id). */
export const REVIEW_PUBLISH_OP_TYPE = OP_TYPE.reviewPublish;

export type ReviewSeverity = "red" | "amber" | "yellow";
export type PublishReviewVerdict = "RED" | "AMBER" | "GREEN";

export interface ReviewFinding {
  severity: ReviewSeverity;
  /** path:line as the reviewer wrote it. */
  location: string;
  problem: string;
  why: string;
  fix: string;
  /** Added by the key scan (tool-execution/publish-key-findings.ts), not the
   *  reviewer: the user answers it on the card, so it is not a follow-up. */
  fromKeyScan?: true;
  /** In a file outside this folder, the one the deploy runs in, so it may be no
   *  part of what ships (tool-execution/publish-outside-findings.ts). */
  outside?: string;
}

/** The reviewer's answer about one follow-up an earlier publish left. */
export interface FollowUpAnswer {
  /** Its number in the brief, from 1. */
  number: number;
  fixed: boolean;
  /** path:line that shows it. */
  evidence: string;
}

/**
 * What the gate knows about a publish:
 *   RED / AMBER / GREEN  the reviewer's verdict
 *   FAILED               a review ran but produced no usable verdict (timeout,
 *                        provider failure, unparseable answer) — never a pass
 *   UNKNOWN              what would ship could not be determined, so nothing
 *                        was reviewed
 *   EMPTY                nothing new would ship; no review was needed
 */
export type PublishReviewStatus = PublishReviewVerdict | "FAILED" | "UNKNOWN" | "EMPTY";

export interface PublishReview {
  status: PublishReviewStatus;
  findings: ReviewFinding[];
  /** The repository the reviewed change set publishes from (its first part). */
  repoRoot?: string;
  /** FAILED / UNKNOWN: why there is no verdict. */
  reason?: string;
  /** The review op, when one ran. */
  opId?: string;
  /** Change-set fingerprint the verdict belongs to. */
  fingerprint: string;
  /** One line: what was reviewed. */
  summary: string;
  /** Publishing commands whose change set could not be determined. */
  unknown: Array<{ label: string; reason: string; unsafe?: true; unrecognized?: true }>;
  /** What the reviewer said of the follow-ups it was given, by their ids. */
  followUps?: Array<{ id: string; fixed: boolean; evidence: string }>;
  /** Served from the per-session cache rather than a fresh review. */
  cached?: boolean;
}

export type ParsedReview =
  | { ok: true; verdict: PublishReviewVerdict; findings: ReviewFinding[]; followUps?: FollowUpAnswer[] }
  | { ok: false; reason: string };

const VERDICT_LINE = /^VERDICT:\s*(RED|AMBER|GREEN)$/;
const FOLLOW_UP_LINE = /^FOLLOWUP\s*\|/;
const RANK: Record<ReviewSeverity, number> = { yellow: 0, amber: 1, red: 2 };
const VERDICT_FOR_RANK: PublishReviewVerdict[] = ["GREEN", "AMBER", "RED"];

function followUpAnswer(line: string): FollowUpAnswer[] {
  const [, number, state, evidence] = line.split("|").map((c) => c.trim());
  if (!/^\d+$/.test(number ?? "") || !(state === "FIXED" || state === "OPEN") || !evidence) return [];
  return [{ number: Number(number), fixed: state === "FIXED", evidence }];
}

export function parseReviewAnswer(text: string): ParsedReview {
  const lines = (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    // A fenced answer is the same answer; the fence lines carry nothing.
    .filter((l) => l && !/^```\w*$/.test(l));
  if (lines.length === 0) return { ok: false, reason: "the reviewer returned no answer" };
  const head = VERDICT_LINE.exec(lines[0]);
  if (!head) return { ok: false, reason: `the reviewer's first line is not "VERDICT: RED|AMBER|GREEN" (got: ${lines[0].slice(0, 80)})` };
  const findings: ReviewFinding[] = [];
  const followUps: FollowUpAnswer[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (FOLLOW_UP_LINE.test(lines[i])) { followUps.push(...followUpAnswer(lines[i])); continue; }
    const cells = lines[i].split("|").map((c) => c.trim());
    const severity = cells[0]?.toLowerCase();
    if (cells.length !== 5 || !(severity === "red" || severity === "amber" || severity === "yellow") || cells.some((c) => !c)) {
      return { ok: false, reason: `line ${i + 1} of the reviewer's answer is not a finding (SEVERITY | path:line | problem | why it matters | fix): ${lines[i].slice(0, 80)}` };
    }
    findings.push({ severity, location: cells[1], problem: cells[2], why: cells[3], fix: cells[4] });
  }
  const stated = VERDICT_FOR_RANK.indexOf(head[1] as PublishReviewVerdict);
  const worst = findings.reduce((max, f) => Math.max(max, RANK[f.severity]), 0);
  return { ok: true, verdict: VERDICT_FOR_RANK[Math.max(stated, worst)], findings, ...(followUps.length ? { followUps } : {}) };
}
