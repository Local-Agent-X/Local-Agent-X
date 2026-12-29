/**
 * What a session has read follows a request from one personal agent to another,
 * and the answer back (personal-tools.ts ask_agent). Without this, an agent
 * that may not send something could hand it to another agent that may, or an
 * agent that read a planted instruction could have a clean one act for it.
 *
 * Carried each way, to the session that receives the text:
 *   - taint labels and the outside-content mark (data-lineage), the same two a
 *     spawned run inherits from its parent (delegated-session-lineage.ts);
 *   - the private content the sender read (data-lineage/private-content.ts),
 *     so forwarding it on asks the user there too;
 *   - the pages where a payment was begun (browser/payment-memory.ts), so the
 *     next press there asks whoever makes it;
 *   - back with the answer only: the numbers the run's commands printed
 *     (data-lineage/command-numbers.ts), so a write-up of them is not sent
 *     to the web to be checked;
 *   - having read a planted-looking instruction (injection-exposure.ts): the
 *     run started for an exposed asker is exposed from its first call, and an
 *     asker whose answer came from an exposed run is exposed by it.
 */
import { passOnPaymentSites } from "../browser/payment-memory.js";
import { propagateTaint } from "../data-lineage/index.js";
import { propagateExternalIngestion } from "../data-lineage/external.js";
import { propagatePrivateContent } from "../data-lineage/private-content.js";
import { propagateCommandNumbers } from "../data-lineage/command-numbers.js";
import { inheritInjectionExposure, sessionExposed } from "../tool-execution/injection-exposure.js";

/** The asker's request reaches the asked run: what the asker read goes with it. */
export function carryRequestLineage(askerSessionId: string, runSessionId: string): void {
  propagateTaint(askerSessionId, runSessionId);
  propagateExternalIngestion(askerSessionId, runSessionId);
  propagatePrivateContent(askerSessionId, runSessionId);
  passOnPaymentSites(askerSessionId, runSessionId);
  inheritInjectionExposure(askerSessionId, runSessionId);
}

/** The asked run's answer reaches the asker: what the run read goes with it.
 *  True when the run had read a planted-looking instruction, which the tool
 *  result then reports so the asker's session is marked by the pipeline. */
export function carryAnswerLineage(runSessionId: string, askerSessionId: string): boolean {
  propagateTaint(runSessionId, askerSessionId);
  propagateExternalIngestion(runSessionId, askerSessionId);
  propagatePrivateContent(runSessionId, askerSessionId);
  passOnPaymentSites(runSessionId, askerSessionId);
  propagateCommandNumbers(runSessionId, askerSessionId);
  return sessionExposed(runSessionId);
}
