// A tool's live state is its policy row's `liveState`, and the repeat layers
// read it from there: neither kind is answered from an earlier result.
import { describe, expect, it } from "vitest";
import { LIVE_STATE_TOOLS } from "./stateful-tools.js";
import { getToolTimeout, DEFAULT_FALLBACK } from "./tool-timeout.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";

const POLLS = new Set(Object.entries(TOOL_POLICIES).filter(([, row]) => row.liveState === "poll").map(([name]) => name));

describe("live state is declared on the row", () => {
  it("poll: the tools an identical repeat is how to use", () => {
    expect([...POLLS].sort()).toEqual([
      "agent_output", "agent_status", "browser", "build_next", "camera_capture", "clipboard_read", "computer",
      "op_kill", "op_status", "op_wait", "process_kill", "process_list", "process_restart",
      "process_start", "process_status", "screen_capture", "session_status",
    ]);
  });

  it("fresh: a changing answer is never replayed, poll or not", () => {
    for (const t of ["task_list", "task_get", "tool_search", "request_secret", "request_secrets", "autopilot_status"]) {
      expect(LIVE_STATE_TOOLS.has(t), t).toBe(true);
      expect(POLLS.has(t), t).toBe(false);
    }
    for (const t of POLLS) expect(LIVE_STATE_TOOLS.has(t), t).toBe(true);
    expect(LIVE_STATE_TOOLS.has("read")).toBe(false);
  });
});

describe("a tool's timeout is declared on the row", () => {
  it("bash above its own 120 s, the long-runners unbounded, the rest on the fallback", () => {
    expect(getToolTimeout("bash")).toBe(130_000);
    for (const t of ["self_edit", "build_app", "op_wait", "agent_spawn", "request_secret", "exit_plan_mode"]) expect(getToolTimeout(t), t).toBe(0);
    expect(getToolTimeout("glob")).toBe(DEFAULT_FALLBACK);
    expect(getToolTimeout("mcp_some_server_tool")).toBe(DEFAULT_FALLBACK);
  });
});
