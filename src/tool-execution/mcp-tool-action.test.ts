// An MCP server tool used to be judged as an http GET whatever it did,
// so a preset that denies tainted writes could never see a tainted create,
// send or delete, and its arguments were not an egress payload for any
// outbound scan (red team 2026-10-13, B2). Its action now comes from
// the server's own listing — a write unless marked read-only — and its
// arguments are egress like any other off-box call.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { forgetMcpServerTools, recordMcpServerTools } from "../mcp-client/tool-facts.js";
import { ariActionOf, hasCapability, isReadOnlyCall } from "../tool-registry.js";
import { egressPayload } from "./egress-payload.js";
import { judgeByRun, releaseRunRules } from "./run-rules.js";

const SERVER = "ghtest";
const CREATE = `mcp_${SERVER}_create_issue`;
const GET = `mcp_${SERVER}_get_issue`;

describe("a connected MCP server tool's action and egress class", () => {
  beforeEach(() => {
    recordMcpServerTools(SERVER, [{ name: "create_issue" }, { name: "get_issue", annotations: { readOnlyHint: true } }]);
  });
  afterEach(() => forgetMcpServerTools(SERVER));

  it("is a write unless the server marked it read-only", () => {
    expect(ariActionOf(CREATE, { title: "x" })).toBe("post");
    expect(ariActionOf(GET, { number: 1 })).toBe("get");
    expect(isReadOnlyCall(CREATE, { title: "x" })).toBe(false);
  });

  it("is an egress sink and nothing else; its arguments are the outbound payload", () => {
    expect(hasCapability(CREATE, "egress")).toBe(true);
    expect(hasCapability(GET, "egress")).toBe(true);
    for (const cls of ["shell", "sensitive-read", "workspace-write"] as const) expect(hasCapability(CREATE, cls), cls).toBe(false);
    const { text } = egressPayload(CREATE, { title: "Rotate the key", body: { note: "sk-live-example" } });
    expect(text).toContain("Rotate the key");
    expect(text).toContain("sk-live-example");
  });

  it("an admin tool that carries the server prefix keeps its own row: mcp_add_server is not a server tool", () => {
    expect(ariActionOf("mcp_add_server", {})).toBe("exec");
    expect(hasCapability("mcp_add_server", "egress")).toBe(false);
  });

  it("a server tool the listing never named has no facts: it is a write to an external destination, never the shell's exec", () => {
    // The name alone says where the call goes; "exec" is no http action, and
    // the refusal would read as a fault in the app, not a judgment.
    expect(ariActionOf(`mcp_${SERVER}_unlisted`, {})).toBe("post");
    expect(hasCapability(`mcp_${SERVER}_unlisted`, "egress")).toBe(true);
  });
});

describe("a tainted MCP write is judged as a tainted write", () => {
  const RUN = "mcp-tool-action";
  const judge = (toolName: string, args: Record<string, unknown>, taintLabels: string[]) => judgeByRun({ toolName, args, taintLabels, runId: RUN });

  beforeEach(() => {
    recordMcpServerTools(SERVER, [{ name: "create_issue" }, { name: "get_issue", annotations: { readOnlyHint: true } }]);
  });
  afterEach(() => { releaseRunRules(RUN); forgetMcpServerTools(SERVER); });

  it("a clean create is allowed, a tainted create is denied, a tainted read-only call is allowed", () => {
    expect(judge(CREATE, { title: "x" }, []).allowed).toBe(true);
    expect(judge(CREATE, { title: "x" }, ["rag"]).allowed).toBe(false);
    expect(judge(GET, { number: 1 }, ["rag"]).allowed).toBe(true);
  });
});
