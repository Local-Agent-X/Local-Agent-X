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

import type { ToolDefinition, ToolResult } from "../../types.js";
import { getBrowserManager, getSecretBrowserOps, closeBrowser, withBrowserLock, resetWedgedBrowser, BrowserWedgeError } from "../../browser/index.js";
import type { ControlFacts } from "../../browser/control-facts.js";
import type { BrowserBackend, BrowserEngine, WedgeRecoveryOutcome } from "../../browser/index.js";
import { getToolTimeout } from "../../tool-execution/tool-timeout.js";
import { withBridgeDeadline } from "../../browser/bridge-deadline.js";
import { raceWedgeDeadline, WEDGED } from "./wedge-deadline.js";
import { VALID_ENGINES, withheld } from "./shared.js";
import { ok, err, blocked, withNote } from "../result-helpers.js";
import {
  BROWSER_TOOL_NAME,
  BROWSER_TOOL_DESCRIPTION,
  BROWSER_TOOL_COMPACT_DESCRIPTION,
  BROWSER_TOOL_PARAMETERS,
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
import { createLogger } from "../../logger.js";
import { runWithSensitiveReadGrant, secrecyOpenWarning, sensitivePageStub } from "../../browser/guards.js";
import { recordSiteTokens } from "../../browser/site-provenance.js";
import { onEventOf, sessionIdOf, unattendedCall } from "../../tool-execution/internal-args.js";
import { handOffHumanCheck } from "./human-check-handoff.js";
import { userHoldBlock } from "./user-hold-gate.js";
import { noteOrderClick, purchaseGate, type OrderGate } from "./purchase-guard.js";
import { runAsPressingCall, unseenPress } from "../../browser/single-press.js";
import { judgeWhatIsPressed } from "./judged-press.js";
import { agentCommitGate, blockedSiteBlock, blockedSiteResult } from "./agent-gates.js";
import { loopbackTwinNote } from "../../net/loopback-twin.js";

// Names the action that wedged. Without it the circuit-breaker FAIL only says
// "an action hung" — which action is left to inference. The destructive part is
// the force-kill, so knowing whether it was click_text / evaluate / act / a scan
// is what tells you where the next unbounded operation to cap lives.
const log = createLogger("browser.wedge");

/** Wedge outcome → what the agent is told. Honest about what survived: an
 *  in-place recovery keeps the tab and page; a recreated view reloads its last
 *  page on the next action; a CDP reset opens a fresh Chrome. All three end
 *  the same way — the action never completed, so retry it. */
function wedgeRecoveryMessage(outcome: WedgeRecoveryOutcome): string {
  switch (outcome) {
    case "recovered-in-place":
      return (
        "The browser hung on that action, but the page is still responsive — the browser " +
        "recovered in place (same tab, same page). The action did not complete; simply retry it."
      );
    case "view-recreated":
      return (
        "The browser view stopped responding and was recreated; it will reload its last page " +
        "on your next browser action. The action did not complete — retry it."
      );
    case "cdp-reset":
      return (
        "The browser stopped responding and its session was reset. The action did not " +
        "complete — retry it and a fresh browser will open."
      );
    case "emulated-context-reset":
      return (
        "The private emulated context stopped responding and was dropped; the emulation profile is " +
        "still installed, so the next action mints a fresh emulated context (again with no cookies or " +
        "logins) and the user's in-app window was not touched. The action did not complete — retry it. " +
        "If the retry hangs the same way, the shared Chrome process itself is wedged rather than the " +
        "context: run browser {action:\"emulate\", device:\"desktop\"} to leave emulation and go back to " +
        "the in-app view."
      );
  }
}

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
        let orderGate: OrderGate = { kind: "none" };
        /** A press that was sent is never reported as an action to retry. */
        const failed = (message: string): ToolResult => (pressed() === "none" ? err(message) : noteOrderClick(ok(unseenPress(null, "The page was pressed.", "unanswered")), orderGate, pressed()));
        const dispatched = await (async (): Promise<ToolResult> => {
        if (engine && !VALID_ENGINES.includes(engine)) {
          return err(`Invalid engine: "${engine}". Must be one of: ${VALID_ENGINES.join(", ")}`);
        }
        try {
          const gated = await runPreDispatchGates(action, args, manager, sessionId, onEvent);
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
          const find = (selector: string) => manager.controlAt(selector);
          // Both gates judge the control a click by words takes; it is looked for once.
          let taken: Promise<ControlFacts | null> | null = null;
          const take = (words: string) => (taken ??= manager.controlAt({ text: words }));
          orderGate = await purchaseGate(action, args, manager.getCurrentUrl(), sessionId, onEvent, look, find, take);
          if (orderGate.kind === "halt") return orderGate.result;
          // A personal agent's own rules (agent-gates.ts): a site the user took
          // away from it, and a send, post, delete or submit it must ask for.
          const agentHalt = blockedSiteBlock(action, manager.getCurrentUrl(), sessionId)
            ?? await agentCommitGate(action, args, manager.getCurrentUrl(), sessionId, onEvent, look, find, orderGate.kind !== "none", take);
          if (agentHalt) return agentHalt;
          await judgeWhatIsPressed(action, args, { url: manager.getCurrentUrl(), sessionId }, look, { find, take });
          const toolMs = getToolTimeout(BROWSER_TOOL_NAME);
          // ONE budget for every bridge op this action issues. A screenshot
          // makes three round trips to the desktop, each with its own fixed
          // ceiling; unbudgeted, their sum ran 31.9s past the tool's 30s and
          // the model was handed the innermost op's "10000ms" (live
          // 2026-09-20). Set 3s under the tool timeout so the action can
          // RETURN the deadline error instead of being abandoned by it, and
          // under the wedge deadline below so a slow bridge reports as slow
          // rather than as a wedged session. See bridge-deadline.ts.
          const dispatch = withBridgeDeadline(toolMs > 0 ? toolMs - 3_000 : 0, action, async (): Promise<ToolResult> => {
          switch (action) {
            case "navigate": return await handleNavigate(manager, args, engine);
            case "new_tab": return await handleNewTab(manager, args);
            case "snapshot": return await handleSnapshot(manager, args);
            case "click": return await handleClick(manager, args);
            case "click_text": return await handleClickText(manager, args);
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

          // In-process hang recovery: fire just under the per-tool browser
          // timeout (tool-timeout.ts) and recover the wedged session so the
          // NEXT call works — instead of the outer timeout abandoning the call
          // and leaving the wedged session to be reused until LAX restarts.
          // See wedge-deadline.ts / instance.ts:resetWedgedBrowser.
          const deadlineMs = toolMs > 0 ? Math.max(1_000, toolMs - 1_000) : 0;
          let recovery: Promise<WedgeRecoveryOutcome> | undefined;
          const result = await raceWedgeDeadline(dispatch, deadlineMs, () => {
            recovery = resetWedgedBrowser(sessionId);
          });
          if (result === WEDGED) {
            // raceWedgeDeadline invoked the reset callback before returning
            // WEDGED, so `recovery` is set; await it so the next action (the
            // per-session lock releases when we return) sees settled state.
            const outcome = await recovery!;
            log.warn(`action '${action}' hung past ${deadlineMs}ms — wedge recovery: ${outcome}`);
            return failed(wedgeRecoveryMessage(outcome));
          }
          const takenAway = blockedSiteResult(manager.getCurrentUrl(), sessionId);
          if (takenAway) return takenAway;
          const sensitive = sensitivePageStub(manager.getCurrentUrl());
          if (sensitive) {
            const browserStatus = "sensitive-content-withheld";
            return result.status === "blocked"
              ? blocked(sensitive, { ...result.metadata, browserStatus })
              : { content: sensitive, isError: result.isError, status: result.status, metadata: { ...result.metadata, browserStatus } };
          }
          const finalResult = noteOrderClick(await applyProgressGuard(action, manager, sessionId, result), orderGate, pressed());
          if (!finalResult.isError && typeof finalResult.content === "string") recordSiteTokens(sessionId, manager.getCurrentUrl(), finalResult.content);
          // Open-level transparency: the first browser call of a session that
          // ENDS on a secret-bearing page (any action — landing snapshots and
          // post-mutation snapshots carry content at open too) names the
          // cloud provider the contents go to.
          return withNote(finalResult, secrecyOpenWarning(sessionId, manager.getCurrentUrl()));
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
          if (e instanceof BrowserWedgeError) {
            // A page scan hung. Recover now — ~10s in — so the next call
            // works, rather than waiting out the 30s tool timeout and reusing
            // the wedged session. Soft recovery keeps the view and its URL.
            const outcome = await resetWedgedBrowser(sessionId);
            log.warn(`action '${action}' wedged during page scan — wedge recovery: ${outcome}`);
            return failed(wedgeRecoveryMessage(outcome));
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
