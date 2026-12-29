// What a read-only turn (plan mode, a question) may do with each action of each
// family tool, written out. The verdict is read off the policy row, and a row
// that says nothing about its actions gets one answer for all of them: protocol
// refused `get`, so a question could not open the skill that answers it, and
// skin allowed `remove` in plan mode. A new family, or a new action in one,
// fails here until somebody has said which it is.
import { describe, expect, it } from "vitest";
import { isReadOnlyCall } from "../tool-registry.js";
import { collectRuntimeTools } from "./runtime-tool-names.js";

const READS: Record<string, readonly string[]> = {
  android: ["list_devices", "list_apps"],
  brand: ["list", "get"],
  browser: ["navigate", "new_tab", "snapshot", "extract", "screenshot", "observe", "emulate", "layout_report", "images", "scroll", "tabs", "switch_tab", "close_tab",
    "info", "read_console", "read_network", "read_response", "downloads", "dialog_dismiss", "history", "bookmarks", "close"],
  build_decide: ["continue", "fresh", "accept", "narrow", "split", "owed", "overrule", "park"],
  camera_watch: ["start", "stop", "status"],
  computer: ["screen_size", "position", "windows", "controls", "zoom"],
  document: ["read"],
  ios: ["list_devices", "list_apps"],
  memory_update_profile: [],
  migrate_agent: ["discover"],
  pdf: ["read", "extract_tables"],
  presentation: [],
  protocol: ["list", "get", "search", "list_archived", "templates_list", "dry_run", "format_caption", "format_composer", "progress_get", "rollback_history",
    "var_get", "var_list", "var_interpolate", "stats", "curator_status", "refresh"],
  scratch_checkout: ["list"],
  skin: ["list", "get", "style_guide"],
  spreadsheet: ["read", "query"],
};

const WRITES: Record<string, readonly string[]> = {
  android: ["start_emulator", "stop_emulator", "screenshot", "tap", "swipe", "type_text", "key_event", "install_apk", "launch_app", "port_forward", "open_url"],
  brand: ["save", "add_asset", "import", "remove_file", "remove"],
  browser: ["click", "click_text", "fill", "select", "upload", "evaluate", "act", "press", "release_download", "dialog_accept", "bookmark_add"],
  build_decide: [],
  camera_watch: [],
  computer: ["move", "click", "drag", "type", "press", "sequence", "scroll", "switch_to", "open_app", "wait"],
  document: ["create", "edit", "template"],
  ios: ["boot_simulator", "screenshot", "tap", "swipe", "type_text", "key_event", "install_app", "launch_app", "open_url"],
  memory_update_profile: ["replace_section", "append", "full_replace"],
  migrate_agent: ["import"],
  pdf: ["create", "merge"],
  presentation: ["create", "add_slide", "from_outline", "from_template", "edit"],
  protocol: ["save_preference", "create", "edit", "delete", "unarchive", "pin", "from_template", "chain_create", "chain_start", "chain_advance", "progress_start",
    "progress_update", "rollback_init", "rollback_snapshot", "rollback_undo", "var_set", "var_delete", "prune", "archive_bulk", "curate", "install", "update"],
  scratch_checkout: ["create", "remove"],
  skin: ["save", "set_background", "clear_background", "set_effect_code", "set_style", "add_file", "remove_file", "import", "export", "apply", "remove", "set_overlay", "clear_overlay"],
  spreadsheet: ["write", "edit"],
};

describe("every action of every family tool", () => {
  it("is a read or a change, as written here", async () => {
    const verdicts = (reads: boolean) => (families: Array<[string, string[]]>) =>
      Object.fromEntries(families.map(([name, actions]) => [name, actions.filter((action) => isReadOnlyCall(name, { action }) === reads).sort()]));
    const families = [...(await collectRuntimeTools())].flatMap(([name, tool]): Array<[string, string[]]> => {
      const actions = (tool.parameters as { properties?: { action?: { enum?: string[] } } }).properties?.action?.enum;
      return actions ? [[name, actions]] : [];
    });
    const sorted = (table: Record<string, readonly string[]>) => Object.fromEntries(Object.entries(table).map(([name, actions]) => [name, [...actions].sort()]));
    expect(verdicts(true)(families)).toEqual(sorted(READS));
    expect(verdicts(false)(families)).toEqual(sorted(WRITES));
  }, 60_000);
});
