/**
 * Intelligent action handler (Stagehand-inspired). Takes a natural-language
 * instruction, reads the CURRENT structured observation, parses fill-vs-click
 * intent, finds the matching ref, and executes. Falls back to clickByText when
 * no ref matches.
 *
 * Resolution runs against manager.observe().currentRefs — the FULL live element
 * list, populated on every observation — NOT manager.snapshot(). snapshot()
 * returns a DIFF after the first observation ("+added/-removed/~changed" or
 * "Page unchanged since last observation"), so a stable element the user asks
 * to act on (e.g. an unchanged "Save" button) is absent from it once the page
 * has been observed once. Grepping the diff text is why act used to miss
 * elements that plainly exist; observe()'s currentRefs never has that hole.
 */

import type { ToolResult } from "../../types.js";
import type { BrowserBackend } from "../../browser/index.js";
import { USER_TOOK_WHEEL } from "../../browser/in-app-actions.js";
import { sanitizeText } from "../../browser/observation-format.js";
import { NotPressed } from "../../browser/single-press.js";
import { exactUnusable } from "../../browser/text-match.js";
import { ok, err, withMetadata } from "../result-helpers.js";
import { actElement, actUnsure, exactButUnusable, parseActInstruction } from "./act-instruction.js";

// Co-drive preemption: the in-app backend refused because the human is driving
// the view, signalled by the exact USER_TOOK_WHEEL text on the InteractionResult
// (backend.ts InteractionResult carries only { ok, text }). Stamp the ToolResult
// so applyProgressGuard resets the breaker instead of counting a preempted
// action as a stall.
function tagUserActive(result: ToolResult, interactionText: string): ToolResult {
  return interactionText === USER_TOOK_WHEEL
    ? withMetadata(result, { userActive: true })
    : result;
}

export async function handleAct(
  manager: BrowserBackend,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  // Natural language action: "click the login button", "fill in the search box with 'cats'"
  const instruction = String(args.text || args.value || "");
  if (!instruction) return err("'text' parameter required for act. Describe what to do: 'click the login button', 'fill search with cats'.");

  // Resolve against the FULL current element list, not snapshot()'s diff.
  const seen = await manager.observe();
  const refs = seen.currentRefs;

  const parsed = parseActInstruction(instruction, String(args.value || ""));
  const match = actElement(parsed, refs);

  if (parsed.kind === "fill") {
    const { field: fieldName, value: fillValue } = parsed;
    if (match) {
      const result = await manager.fillByRef(match.id, fillValue);
      return tagUserActive(result.ok
        ? ok(`Filled ref [${match.id}] with "${fillValue}". ${result.text}`)
        : err(`Failed to fill ref [${match.id}] with "${fillValue}". ${result.text}`), result.text);
    }
    return err(`Could not find input matching "${fieldName}". Observe the page to see available refs.`);
  }

  if (parsed.kind === "click") {
    const { target, needles } = parsed;
    // A targetless click ("click the button"): ask for a target rather than
    // clicking something random.
    if (needles.length === 0) return err(`Say what to click, e.g. "click the Save button".`);
    const unusable = match && exactButUnusable(parsed, match, refs);
    if (unusable) return err(exactUnusable(match.name, unusable.why, unusable.longer));
    const unsure = actUnsure(parsed, seen);
    if (unsure) return err(unsure);
    if (match) {
      const result = await manager.clickByRef(match.id);
      return tagUserActive(result.ok
        ? ok(`Clicked ref [${match.id}] (matched "${target}": ${match.role} "${sanitizeText(match.name)}"). ${result.text}`)
        : err(`Failed to click ref [${match.id}] (matched "${target}"). ${result.text}`), result.text);
    }
    // Fallback: try click_text
    try {
      const result = await manager.clickByText(target, refs);
      return tagUserActive(result.ok
        ? ok(`Clicked text "${target}". ${result.text}`)
        : err(`Could not click text "${target}". ${result.text}`), result.text);
    } catch (e) {
      if (e instanceof NotPressed) return err(e.message);
      return err(`Could not find element matching "${target}". Observe the page to see available elements.`);
    }
  }

  return err(`Could not parse action from "${instruction}". Try: "click the X button" or "fill email with test@test.com".`);
}
