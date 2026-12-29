/**
 * Browser tool — aggregator + dispatcher.
 *
 * One tool (`browser`) with an `action` discriminator. The per-action handlers
 * live in src/tools/browser-tools/:
 *   shared.ts        — ok/err helpers, post-action snapshot,
 *                      input-ref lister, VALID_ENGINES
 *   description.ts   — static tool name + description + parameters schema
 *   action-tables.ts — action classification tables (reset / tracked /
 *                      read-only / human-verification-blocked)
 *   gates.ts         — pre-dispatch approval gates, human-verification block,
 *                      post-dispatch progress guard
 *   money-press-gate.ts — the one gate for a press that can pay: by name before
 *                      the action, by page facts at the press (money-ask.ts is
 *                      its card, purchase-guard.ts its order button,
 *                      stated-payment.ts what the page says of the payment)
 *   judged-press.ts  — what the gates judged, for the check at the press
 *   wedge-recovery.ts — an action that hung, and what the agent is told
 *   navigation.ts    — navigate, new_tab, snapshot
 *   interact.ts      — click, click_text, fill, select, scroll
 *   upload.ts        — upload (a local file into the page's file chooser)
 *   page.ts          — extract, screenshot, evaluate, info, tabs, switch_tab,
 *                      dialog_accept, dialog_dismiss, close
 *   act.ts           — act (natural-language)
 *   emulate.ts       — emulate (device/viewport/UA)
 *   layout-report.ts — layout_report (raw layout JSON, no verdict)
 *   observe.ts       — observe (role-bucketed, diff-aware view)
 */

import type { DurableRef } from "../../browser/observation-types.js";
import type { ToolDefinition, ToolResult } from "../../types.js";
import { getBrowserManager, getSecretBrowserOps, closeBrowser, withBrowserLock, BrowserWedgeError } from "../../browser/index.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import type { BrowserBackend, BrowserEngine } from "../../browser/index.js";
import { getToolTimeout } from "../../tool-execution/tool-timeout.js";
import { boundAgentBrowser } from "../../session/agent-binding.js";
import { NotPressed, runAsPressingCall, unseenPress } from "../../browser/single-press.js";
import { BridgeUnavailableError } from "../../browser/bridge-client-contract.js";
import { withBridgeDeadline } from "../../browser/bridge-deadline.js";
import { endWedge, recoverFromWedge } from "./wedge-recovery.js";
import { VALID_ENGINES, withheld } from "./shared.js";
import { ok, err, blocked, withNote } from "../result-helpers.js";
import {
  BROWSER_TOOL_NAME,
  BROWSER_TOOL_DESCRIPTION,
  BROWSER_TOOL_COMPACT_DESCRIPTION,
  BROWSER_TOOL_PARAMETERS,
  browserCallSays,
  describeBrowserCall,
} from "./description.js";
import { READ_ONLY_ACTIONS } from "./action-tables.js";
import { applyProgressGuard, humanVerificationBlock, runPreDispatchGates } from "./gates.js";
import { handleNavigate, handleNewTab, handleSnapshot } from "./navigation.js";
import {
  handleClick,
  handleClickText,
  handleFill,
  handleSelect,
  handleScroll,
  handlePress,
} from "./interact.js";
import {
  handleExtract,
  handleScreenshot,
  handleEvaluate,
  handleInfo,
  handleTabs,
  handleSwitchTab,
  handleCloseTab,
  handleDialogAccept,
  handleDialogDismiss,
  handleClose,
  handleDownloads,
  handleReleaseDownload,
} from "./page.js";
import { handleAct } from "./act.js";
import { handleUpload } from "./upload.js";
import { handleEmulate } from "./emulate.js";
import { withEmulationNotice } from "./emulation-banner.js";
import { handleLayoutReport } from "./layout-report.js";
import { handlePageImages } from "./page-images.js";
import { handleHistory, handleBookmarkAdd, handleBookmarks } from "./library.js";
import { handleObserve } from "./observe.js";
import { handleReadConsole, handleReadNetwork, handleReadResponse } from "./perception.js";
import { runWithSensitiveReadGrant, secrecyOpenWarning, sensitivePageStub } from "../../browser/guards.js";
import { recordSiteTokens } from "../../browser/site-provenance.js";
import { onEventOf, sessionIdOf, unattendedCall } from "../../tool-execution/internal-args.js";
import { handOffHumanCheck } from "./human-check-handoff.js";
import { userHoldBlock } from "./user-hold-gate.js";
import { askByName, calledFor, runWithPressesJudged } from "./money-press-gate.js";
import { controlOfCall, pressesByKey } from "./pressed-control.js";
import { pressingKey } from "../../browser/press-guard.js";
import { parseKeyPress } from "../../browser/key-press.js";
import { judgeWhatIsPressed } from "./judged-press.js";
import { statedPayment } from "./stated-payment.js";
import { currentApprovalWaitMs } from "../../approval-wait.js";
import { agentCommitGate, blockedSiteBlock, blockedSiteResult } from "./agent-gates.js";
import { loopbackTwinNote } from "../../net/loopback-twin.js";

/**
 * Creates the browser tool for web interaction via Playwright.
 * Single tool with an "action" parameter to keep token costs low.
 * Supports Chromium, Firefox, and WebKit engines.
 * @param getSessionId - Returns the current session ID (thread-safe, no global state)
 */
export function createBrowserTools(getSessionId?: () => string): ToolDefinition[] {
  const browserTool: ToolDefinition = {
    name: BROWSER_TOOL_NAME,
    effect: (args) => READ_ONLY_ACTIONS.has(String(args.action || ""))
      ? { class: "read-only" }
      : { class: "non-idempotent" },
    description: BROWSER_TOOL_DESCRIPTION,
    compactDescription: BROWSER_TOOL_COMPACT_DESCRIPTION,
    parameters: BROWSER_TOOL_PARAMETERS,
    describeCall: describeBrowserCall,
    describeCallSays: browserCallSays,
    async execute(args, signal) {
      const action = String(args.action || "");
      // Use session ID from tool executor (per-request, no global state) or fall back to getter
      const sessionId = sessionIdOf(args) ?? (getSessionId ? getSessionId() : "default");
      const onEvent = onEventOf(args) as ((e: { type: string; [k: string]: unknown }) => void) | undefined;
      // Before the lock: the owner's own tab changes take it too.
      const held = await userHoldBlock(sessionId);
      if (held) return held;
      // The call starts here for whoever waits for it, the wait for the lock included.
      return runAsPressingCall(getToolTimeout(BROWSER_TOOL_NAME), signal, (pressed) => withBrowserLock(sessionId, async () => {
        const manager = getBrowserManager(sessionId);

        // Validate engine if provided
        const engine = args.engine ? String(args.engine) as BrowserEngine : undefined;

        // The standing emulation notice is applied ONCE, here, over EVERY exit
        // of this dispatcher — the pre-dispatch gate halt, the human-verification
        // block, the wedge branch, the sensitive-page stub, the normal result AND
        // the whole catch block below (timeouts, crashes, BrowserWedgeError). It
        // used to be prefixed at one point inside the happy path, which left all
        // of those silent while a profile was installed. See emulation-banner.ts.
        /** A press that was sent is never reported as an action to retry. */
        const failed = (message: string): ToolResult => (pressed() === "none" ? err(message) : ok(unseenPress(null, "The page was pressed.", "unanswered")));
        /** A personal agent's money card says what the page says of the payment. */
        const stated = boundAgentBrowser(sessionId) ? statedPayment(manager) : undefined;
        const dispatched = await (async (): Promise<ToolResult> => {
        if (engine && !VALID_ENGINES.includes(engine)) {
          return err(`Invalid engine: "${engine}". Must be one of: ${VALID_ENGINES.join(", ")}`);
        }
        try {
          // The gates judge the control a click by words takes; it is looked for once.
          let taken: Promise<ControlFacts | null> | null = null;
          // Null when the page cannot say: then the words of the call are judged.
          const asked = async <T>(read: () => Promise<T>): Promise<T | null> => { try { return await read(); } catch (e) { if (e instanceof NotPressed) throw e; return null; /* gone, or moving on */ } };
          const find = (selector: string) => asked(() => manager.controlAt(selector));
          const take = (words: string, refs?: readonly DurableRef[]) => asked(() => manager.controlAt({ text: words, ...(refs ? { refs } : {}) }));
          const focus = async () => { const how = pressesByKey(action, args) ? pressingKey(parseKeyPress(args.key)) : null; return how && asked(() => manager.controlAt({ focus: how })); };
          const payment = stated ?? statedPayment(manager, false);
          const gated = await runPreDispatchGates(action, args, manager, sessionId, onEvent, stated, { look: () => manager.observe(), reads: { find, take, focus }, payment });
          if (gated.kind === "halt") return gated.result;
          const grantedReadUrl = gated.grantedReadUrl;
          // Everything from dispatch through the post-dispatch stub backstop
          // and the open-warning runs as ONE unit so an approved read grant
          // can scope to exactly this call's async context.
          const runGated = async (): Promise<ToolResult> => {
          // One page read shared by the gates that need it.
          let observed: ReturnType<BrowserBackend["observe"]> | null = null;
          const look = () => (observed ??= manager.observe());
          const verificationBlock = await humanVerificationBlock(action, manager, args, look);
          if (verificationBlock) return verificationBlock;
          const asker = { args, sessionId, onEvent, stated: gated.yesIsBound ? payment : stated };
          const reads = { find, focus, take: async (words: string) => { const { currentRefs } = await look(); return (taken ??= take(words, currentRefs)); } };
          const named = await askByName(action, manager.getCurrentUrl(), asker, look, reads, gated.moneyPress);
          if (named.kind === "halt") return named.result;
          // A personal agent's own rules (agent-gates.ts): a site the user took
          // away from it, and a send, post, delete or submit it must ask for. The
          // money card said that too, where there was one.
          const agentHalt = blockedSiteBlock(action, manager.getCurrentUrl(), sessionId)
            ?? (named.kind === "none" ? await agentCommitGate(action, args, manager.getCurrentUrl(), sessionId, onEvent, look, reads.find, reads.take, reads.focus) : null);
          if (agentHalt) return agentHalt;
          await judgeWhatIsPressed(action, args, { url: manager.getCurrentUrl(), sessionId }, look, reads);
          const toolMs = getToolTimeout(BROWSER_TOOL_NAME);
          // ONE budget for every bridge op this action issues. A screenshot
          // makes three round trips to the desktop, each with its own fixed
          // ceiling; unbudgeted, their sum ran 31.9s past the tool's 30s and
          // the model was handed the innermost op's "10000ms" (live
          // 2026-09-20). Set 3s under the tool timeout so the action can
          // RETURN the deadline error instead of being abandoned by it, and
          // under the wedge deadline below so a slow bridge reports as slow
          // rather than as a wedged session. See bridge-deadline.ts.
          const dispatch = (usedMs: number) => withBridgeDeadline(toolMs > 0 ? Math.max(1_000, toolMs - 3_000 - usedMs) : 0, action, async (): Promise<ToolResult> => {
          switch (action) {
            case "navigate": return await handleNavigate(manager, args, engine);
            case "new_tab": return await handleNewTab(manager, args);
            case "snapshot": return await handleSnapshot(manager, args);
            case "click": return await handleClick(manager, args);
            case "click_text": return await handleClickText(manager, args, (await look()).currentRefs);
            case "fill": return await handleFill(manager, args);
            case "select": return await handleSelect(manager, args);
            case "upload": return await handleUpload(manager, args, sessionId);
            case "extract": return await handleExtract(manager, args);
            case "screenshot": return await handleScreenshot(manager, getSecretBrowserOps(sessionId));
            case "evaluate": return await handleEvaluate(manager, args, getSecretBrowserOps(sessionId));
            case "scroll": return await handleScroll(manager, args);
            case "press": return await handlePress(manager, args);
            case "tabs": return await handleTabs(manager);
            case "switch_tab": return await handleSwitchTab(manager, args);
            case "close_tab": return await handleCloseTab(manager, args);
            case "info": return await handleInfo(manager);
            case "downloads": return await handleDownloads(manager);
            case "release_download": return await handleReleaseDownload(manager, args);
            case "history": return handleHistory(args);
            case "bookmark_add": return await handleBookmarkAdd(manager, args);
            case "bookmarks": return handleBookmarks(args);
            case "dialog_accept": return await handleDialogAccept(manager, args);
            case "dialog_dismiss": return await handleDialogDismiss(manager);
            case "close": return await handleClose(sessionId);
            case "act": return await handleAct(manager, args);
            case "observe": return await handleObserve(manager);
            case "emulate": return await handleEmulate(manager, args, sessionId);
            case "layout_report": return await handleLayoutReport(manager, sessionId);
            case "images": return await handlePageImages(manager);
            case "read_console": return await handleReadConsole(manager);
            case "read_network": return await handleReadNetwork(manager);
            case "read_response": return await handleReadResponse(manager, args);
            default:
              return err(
                `Unknown action: "${action}". Valid actions: navigate, click, fill, select, upload, extract, screenshot, evaluate, act, observe, emulate, layout_report, tabs, switch_tab, info, close`
              );
          }
          });

          // An action run again after a card has what the first run left of the
          // tool's time; the wait for the card is not its own.
          const startedAt = Date.now();
          const waitedBefore = currentApprovalWaitMs();
          let wedged = false;
          const judged = { url: () => manager.getCurrentUrl(), named, yesOnSite: gated.yesOnSite, yesIsBound: gated.yesIsBound, called: async () => calledFor(action, args, await controlOfCall(action, args, look, reads)), pressed, look };
          const result = await runWithPressesJudged(action, asker, judged, async () => {
            const used = (Date.now() - startedAt) - (currentApprovalWaitMs() - waitedBefore);
            const deadlineMs = toolMs > 0 ? Math.max(1_000, toolMs - 1_000 - used) : 0;
            try {
              const done = await endWedge(action, sessionId, deadlineMs, dispatch(used));
              if (done.hung) { wedged = true; return failed(done.message); }
              // A page whose content is withheld below is not read here either.
              const withheldNow = blockedSiteResult(manager.getCurrentUrl(), sessionId) ?? sensitivePageStub(manager.getCurrentUrl());
              return withheldNow ? done.result : await applyProgressGuard(action, manager, sessionId, done.result);
            } catch (e) {
              if (pressed() === "none" || e instanceof BridgeUnavailableError) throw e;
              return failed(e instanceof BrowserWedgeError ? await recoverFromWedge(action, sessionId) : (e as Error).message);
            }
          });
          if (wedged) return result;
          const takenAway = blockedSiteResult(manager.getCurrentUrl(), sessionId);
          if (takenAway) return takenAway;
          const sensitive = sensitivePageStub(manager.getCurrentUrl());
          if (sensitive) {
            const browserStatus = "sensitive-content-withheld";
            return result.status === "blocked"
              ? blocked(sensitive, { ...result.metadata, browserStatus })
              : { content: sensitive, isError: result.isError, status: result.status, metadata: { ...result.metadata, browserStatus } };
          }
          if (!result.isError && typeof result.content === "string") recordSiteTokens(sessionId, manager.getCurrentUrl(), result.content);
          // Open-level transparency: the first browser call of a session that
          // ENDS on a secret-bearing page (any action — landing snapshots and
          // post-mutation snapshots carry content at open too) names the
          // cloud provider the contents go to.
          return withNote(result, secrecyOpenWarning(sessionId, manager.getCurrentUrl()));
          };
          return grantedReadUrl
            ? await runWithSensitiveReadGrant(grantedReadUrl, runGated)
            : await runGated();
        } catch (e) {
          const takenAway = blockedSiteResult(manager.getCurrentUrl(), sessionId);
          if (takenAway) return takenAway;
          const sensitive = sensitivePageStub(manager.getCurrentUrl());
          if (sensitive) return withheld(sensitive);
          const message = (e as Error).message;
          // Known before anyone was asked: there is nothing to press for these words.
          if (e instanceof NotPressed) return err(message);
          if (e instanceof BrowserWedgeError) {
            // A page scan hung. Recover now — ~10s in — so the next call
            // works, rather than waiting out the 30s tool timeout and reusing
            // the wedged session. Soft recovery keeps the view and its URL.
            return failed(await recoverFromWedge(action, sessionId));
          }
          if (message.includes("Timeout")) {
            // Auto-recovery: snapshot the page anyway — it may be partially usable
            try {
              const snap = await manager.snapshot();
              return err(`Browser timeout (page may still be loading). Current page state:\n\n${snap}`);
            } catch {
              return err(`Browser timeout: ${message}. Page could not be read.`);
            }
          }
          if (message.includes("selector resolved to")) {
            return err(`Selector issue: ${message}. Try a different CSS selector.`);
          }
          if (message.includes("Target closed") || message.includes("has been closed")) {
            // Auto-recovery: browser crashed — next call to getPage() will relaunch
            return err(`Browser crashed and has been restarted. Please retry your last action.`);
          }
          // A refused loopback page whose server is on the other loopback address says so (loopback-twin.ts).
          return err(`Browser error: ${message}${action === "navigate" ? await loopbackTwinNote(String(args.url ?? ""), message) : ""}`);
        }
        })();
        const handed = handOffHumanCheck(dispatched, sessionId, manager.getCurrentUrl(), unattendedCall(args));
        return withEmulationNotice(sessionId, action, handed);
      }, () => {
        if (onEvent) onEvent({ type: "browser_queued", sessionId });
      }));
    },
  };

  return [browserTool];
}

export { closeBrowser };
