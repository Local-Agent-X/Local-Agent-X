/**
 * open_mockup_editor — hand a page mockup to the user to edit by hand.
 *
 * For someone who knows what they want when they see it and has no words for
 * it in code terms. The agent writes the look as one HTML page with the write
 * tool; this opens it in the right panel's Preview, where the user moves,
 * resizes, retypes and deletes things themselves. Like request_secret it opens
 * a surface and ends the turn: pressing "Save and send" writes the page
 * (routes/apps-mockup.ts) and sends the chat every edit, element by element,
 * as the user's next message.
 *
 * The page stays an ordinary workspace app; this only adds the tag that says
 * it is a mockup (app-runtime/mockup-document.ts), which building the real app
 * over it takes away again.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ToolDefinition } from "../../types.js";
import { holdsScripts, isMockupPage, markAsMockup, MOCKUP_APP_ID, MOCKUP_BYTES_MAX, mockupFileOf } from "../../app-runtime/mockup-document.js";
import { isEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { workspaceRoot } from "../../config.js";
import { writeValidatedFile } from "../../security/layer/index.js";
import { onEventOf, sessionIdOf, toolCallIdOf, unattendedCall } from "../../tool-execution/internal-args.js";
import { staticBuildDistDir } from "../app-run-target.js";
import { readDevServerRecord } from "../dev-server-records.js";
import { err, ok } from "./shared.js";

/** The mockup's page and its text, or why it cannot be edited by hand. */
function editableMockup(app: string): { file: string; html: string } | { error: string } {
  if (!MOCKUP_APP_ID.test(app)) return { error: `"${app}" is not an app name. Pass the folder name alone, as in workspace/apps/<name>/.` };
  const file = mockupFileOf(workspaceRoot(), app);
  if (!file) return { error: `workspace/apps/${app} resolves outside the workspace.` };
  if (staticBuildDistDir(resolve(workspaceRoot(), "apps", app)) || readDevServerRecord(app)?.kind === "frontend") {
    return { error: `"${app}" is a built app, not a mockup: its page is made by its build. Write the mockup as its own app, one self-contained index.html, and open that.` };
  }
  if (!existsSync(file)) return { error: `There is no workspace/apps/${app}/index.html yet. Write the mockup there first, then open it.` };
  const html = readFileSync(file, "utf-8");
  if (Buffer.byteLength(html) > MOCKUP_BYTES_MAX) return { error: `The mockup is over ${MOCKUP_BYTES_MAX / (1024 * 1024)} MB. Make its inlined pictures smaller.` };
  if (holdsScripts(html)) {
    return { error: "The mockup has a <script>. What the user edits is saved as it stands, so elements a script builds would be there twice. Write everything as plain HTML and CSS, then open it." };
  }
  return { file, html };
}

export const openMockupEditor: ToolDefinition = {
  name: "open_mockup_editor",
  description:
    "Open a page mockup in the preview for the user to change by hand: they click things and move, resize, retype or delete them, switch between phone, tablet and desktop widths, and pin notes. " +
    "Use it when how something should LOOK is still open and the user would rather show than describe: they ask for a mockup, a draft or to move things around themselves, or a description of a layout is going back and forth. Not for a finished app, and not when they already said exactly what they want. " +
    "First write the mockup with the write tool as workspace/apps/<app>/index.html: ONE self-contained file, all CSS in a <style> tag, real example content, no <script>, no external files. " +
    "This ends your turn. When the user presses Save and send, their next message lists every edit (which element, before and after) and the saved page holds them: read that page and build the app from it, keeping what they changed.",
  parameters: {
    type: "object",
    properties: {
      app: { type: "string", description: "The mockup's folder name under workspace/apps/ (e.g. 'recipe-box')." },
      message: { type: "string", description: "What to tell the user as the mockup opens, in a sentence or two: what it shows, and to press Save and send when it looks right." },
    },
    required: ["app", "message"],
  },
  async execute(args) {
    const app = String(args.app ?? "").trim();
    if (!String(args.message ?? "").trim()) return err("Say in `message` what the user is looking at: your turn ends on it.");
    const sessionId = sessionIdOf(args);
    const onEvent = onEventOf(args);
    if (!onEvent || unattendedCall(args)) return err("Nobody is at the app to edit a mockup by hand in this run. Describe the design instead, or build it.");
    if (sessionId && isEnforcedPlanMode(sessionId)) return err("Plan mode changes no files, and editing a mockup by hand saves one. Leave plan mode first.");
    const found = editableMockup(app);
    if ("error" in found) return err(found.error);
    if (!isMockupPage(found.html)) writeValidatedFile(found.file, markAsMockup(found.html));
    onEvent({ type: "mockup_edit_request", toolCallId: toolCallIdOf(args) ?? "", app });
    return ok(
      `The mockup "${app}" is open for editing in the Preview tab of the app on the user's computer. Your turn ends here; ` +
      "their edits arrive as their next message when they press Save and send.",
    );
  },
};
