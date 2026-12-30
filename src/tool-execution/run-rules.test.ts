import { afterEach, describe, expect, it } from "vitest";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";
import { ariActionOf, GATED_KERNEL_CLASSES } from "../tool-registry.js";
import { IO_ACTIONS, REFUSALS_BEFORE_RESTRICTED, judgeByRun, releaseRunRules, runRestriction } from "./run-rules.js";

const RUN = "run-rules-test";
const judge = (toolName: string, args: Record<string, unknown> = {}, taintLabels: string[] = [], runId = RUN) =>
  judgeByRun({ toolName, args, taintLabels, runId });
const POST = { url: "https://api.example/x", method: "POST" };
const restrict = (runId = RUN) => {
  for (let i = 0; i < REFUSALS_BEFORE_RESTRICTED; i++) judge("http_request", POST, ["web"], runId);
};

afterEach(() => { releaseRunRules(RUN); releaseRunRules("other-run"); });

describe("an outbound write in a session that read outside or sensitive content", () => {
  it("is refused for every tool whose row says it writes over the network", () => {
    const wrong: string[] = [];
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      if (row.kernel !== "http") continue;
      const spec = row.ariAction;
      const calls = typeof spec === "string" ? [{}] : [{}, ...spec!.writes.map((w) => ({ [spec!.arg]: w }))];
      for (const args of calls) {
        const writes = IO_ACTIONS.http.changes.includes(ariActionOf(name, args));
        for (const label of ["web", "rag", "credential"]) {
          if (judge(name, args, [label], `${name}-${label}`).allowed === writes) wrong.push(`${name} ${JSON.stringify(args)} ${label}`);
          releaseRunRules(`${name}-${label}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("goes when nothing tainted is left on the call, or only the user's own words are", () => {
    expect(judge("http_request", POST).allowed).toBe(true);
    expect(judge("http_request", POST, ["user-provided"]).allowed).toBe(true);
  });

  it("covers a connected server's tool, which has no row and counts as a write", () => {
    expect(judge("mcp_github_create_issue", {}, ["web"]).allowed).toBe(false);
    expect(judge("mcp_github_create_issue", {}).allowed).toBe(true);
  });

  // The command text is judged on its bytes before this rule is asked
  // (taintedShellBlockReason); one with no command has nothing to carry.
  it("does not refuse looking at or stopping the agent's own processes", () => {
    for (const name of ["process_list", "process_status", "process_kill"]) {
      expect(judge(name, { session_id: "p1" }, ["web"]).allowed, name).toBe(true);
    }
  });
});

describe("a tool nobody classified", () => {
  it("is refused, and does not count against the run", () => {
    for (let i = 0; i < REFUSALS_BEFORE_RESTRICTED + 1; i++) expect(judge("no_such_tool").allowed).toBe(false);
    expect(runRestriction(RUN)).toBeNull();
  });

  it("every gated row names an action its class has", () => {
    const wrong: string[] = [];
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      if (!row.kernel || !GATED_KERNEL_CLASSES.has(row.kernel)) continue;
      const known = IO_ACTIONS[row.kernel as keyof typeof IO_ACTIONS];
      const spec = row.ariAction!;
      const calls = typeof spec === "string" ? [{}] : [{}, ...spec.writes.map((w) => ({ [spec.arg]: w }))];
      for (const args of calls) {
        const action = ariActionOf(name, args);
        if (![...known.reads, ...known.changes].includes(action)) wrong.push(`${name}: ${action}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("a run refused again and again", () => {
  it("is held to reading at the fifth refusal, and says which refusal did it", () => {
    for (let i = 1; i < REFUSALS_BEFORE_RESTRICTED; i++) expect(judge("http_request", POST, ["web"]).restriction).toBeUndefined();
    expect(runRestriction(RUN)).toBeNull();
    expect(judge("http_request", POST, ["web"]).restriction?.trigger).toBe("threshold");
    expect(runRestriction(RUN)).toMatchObject({ trigger: "restricted", deniedActions: 5, threshold: 5 });

    for (const [name, args] of [["bash", { command: "echo hi" }], ["write", { path: "a.txt" }], ["http_request", POST], ["browser_fill_from_secret", {}]] as const) {
      const v = judge(name, args);
      expect([name, v.allowed, v.restriction?.trigger]).toEqual([name, false, "restricted"]);
    }
    for (const [name, args] of [["read", { path: "a.txt" }], ["web_fetch", { url: "https://e.example/" }], ["memory_search", { query: "x" }]] as const) {
      expect([name, judge(name, args).allowed]).toEqual([name, true]);
    }
  });

  it("leaves other runs alone, and is forgotten with the run", () => {
    restrict();
    expect(judge("write", { path: "a.txt" }, [], "other-run").allowed).toBe(true);
    releaseRunRules(RUN);
    expect(runRestriction(RUN)).toBeNull();
    expect(judge("write", { path: "a.txt" }).allowed).toBe(true);
  });

  it("may fetch three addresses with a query string, so it cannot drip data out", () => {
    restrict();
    const fetch = () => judge("web_fetch", { url: "https://e.example/?q=1" }).allowed;
    expect([fetch(), fetch(), fetch(), fetch()]).toEqual([true, true, true, false]);
    expect(judge("web_fetch", { url: "https://e.example/" }).allowed).toBe(true);
  });

  it("may fetch none once it has read a credential file, and never one with over a hundred parameters", () => {
    judge("read", { path: "~/.ssh/id_rsa" });
    restrict();
    expect(judge("web_fetch", { url: "https://e.example/?q=1" }).allowed).toBe(false);
    restrict("other-run");
    const many = `https://e.example/?${Array.from({ length: 101 }, (_, i) => `p${i}=1`).join("&")}`;
    expect(judge("web_fetch", { url: many }, [], "other-run").allowed).toBe(false);
  });
});
