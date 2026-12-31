// A submitted task that names a tool its worker is denied is answered with that
// fact at once, by the same denylist the worker's belt and tool_search obey.
import { describe, expect, it } from "vitest";
import { submittedToolsNote } from "./shared.js";
import type { Op } from "../types.js";

const op = (lane: Op["lane"], task: string, workRoot?: string): Op =>
  ({ lane, task, contextPack: { routing: { workRoot } } }) as unknown as Op;

describe("submittedToolsNote", () => {
  it("names the tool a read-only lane is denied, and the lane that has it", () => {
    const note = submittedToolsNote(op("interactive", "Read the invoices with http_request."));
    expect(note).toMatch(/cannot call http_request/);
    expect(note).toMatch(/lane `build`/);
  });

  it("offers no lane for a tool every worker is denied", () => {
    expect(submittedToolsNote(op("interactive", "Then call agent_spawn for each."))).toMatch(/do that part yourself/);
  });

  it("is empty when the worker can call what the task names, or it names none", () => {
    expect(submittedToolsNote(op("build", "Read the invoices with http_request.", "C:/w"))).toBe("");
    expect(submittedToolsNote(op("interactive", "Find it with web_search."))).toBe("");
    expect(submittedToolsNote(op("interactive", "Summarise the request."))).toBe("");
  });
});
