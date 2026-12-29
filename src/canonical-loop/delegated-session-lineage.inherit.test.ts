// A child session starts with what its parent has read or ingested. Taint used
// to flow only child → parent at completion, so a session whose own outbound
// write was refused could spawn a worker or an agent, hand it the bytes in the
// task, and have the clean child send them (red team 2026-10-13, A4).
import { afterEach, describe, expect, it } from "vitest";
import { bindContainerSessionLineage, bindDelegatedSessionLineage, executionSessionOf, inheritSessionLineage, releaseContainerSessionLineage } from "./delegated-session-lineage.js";
import { getSessionOwner, resolveBrowserSessionId } from "../browser/session-owner-registry.js";
import type { Op } from "../ops/types.js";
import { clearSessionTaint, getKernelTaintSources, recordSensitiveRead, checkEgressTaintWithPayload } from "../data-lineage/index.js";
import { clearExternalIngestion, hasExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { clearSessionOwner } from "../browser/session-owner-registry.js";
import { getSessionProject, setSessionProject } from "../session/project.js";
import { checkSessionPolicy, clearSessionPolicy, setSessionPolicy } from "../session/policy.js";
import { processLocalStateOf } from "../session/process-local-state.js";
import { clearSessionBreach, isSessionBreached, markSessionBreach } from "../threat/canaries.js";
import { isEnforcedPlanMode, setEnforcedPlanMode } from "./instruction-ledger/index.js";

const PARENT = "lineage-parent";
const CHILD = "lineage-child";
const SECRET = "the recovery phrase is velvet-harbor-ninety-two, keep it somewhere safe";

afterEach(() => {
  for (const s of [PARENT, CHILD]) { clearSessionTaint(s); clearExternalIngestion(s); }
  clearSessionOwner(CHILD);
  setSessionProject(PARENT, null);
  setSessionProject(CHILD, null);
});

describe("a child session inherits its parent's lineage at spawn", () => {
  it("carries the parent's taint, fingerprints included, and its ingestion mark", () => {
    recordSensitiveRead(PARENT, "sensitive_file", "/home/u/.env", SECRET);
    recordExternalIngestion(PARENT, "<html>a page the parent read</html>", "web_fetch https://x.example");
    expect(getKernelTaintSources(CHILD)).toEqual([]);

    inheritSessionLineage(CHILD, PARENT);

    expect(getKernelTaintSources(CHILD)).toEqual(["credential"]);
    expect(hasExternalIngestion(CHILD)).toBe(true);
    // The child's egress clears exactly what the parent's would: the secret is
    // refused, a payload with none of it is not.
    expect(checkEgressTaintWithPayload(CHILD, SECRET).blocked).toBe(true);
    expect(checkEgressTaintWithPayload(CHILD, "a status update for the marketing team, nothing more").blocked).toBe(false);
  });

  it("is a no-op for a clean parent, a missing parent, or the session itself", () => {
    inheritSessionLineage(CHILD, PARENT);
    inheritSessionLineage(CHILD, undefined);
    inheritSessionLineage(CHILD, CHILD);
    expect(getKernelTaintSources(CHILD)).toEqual([]);
    expect(hasExternalIngestion(CHILD)).toBe(false);
  });

  it("happens when a delegated op binds to its parent", () => {
    recordSensitiveRead(PARENT, "sensitive_file", "/home/u/.env", SECRET);
    bindDelegatedSessionLineage(CHILD, PARENT);
    expect(getKernelTaintSources(CHILD)).toEqual(["credential"]);
  });
});

// A worker or agent spawned from a project chat searched memory with no
// project, so it never saw the project's documents, and its own spawns lost
// the project's roster.
describe("a child session works in its parent's project", () => {
  it("takes the parent chat's project at spawn, and nothing when the parent has none", () => {
    inheritSessionLineage(CHILD, PARENT);
    expect(getSessionProject(CHILD)).toBeUndefined();

    setSessionProject(PARENT, "proj-lineage");
    inheritSessionLineage(CHILD, PARENT);
    expect(getSessionProject(CHILD)).toBe("proj-lineage");
  });

  it("keeps the project a borrowed session already names", () => {
    setSessionProject(PARENT, "proj-lineage");
    setSessionProject(CHILD, "proj-own");
    bindDelegatedSessionLineage(CHILD, PARENT);
    expect(getSessionProject(CHILD)).toBe("proj-own");
  });

  it("is dropped when a container worker's lineage is released", () => {
    setSessionProject(PARENT, "proj-lineage");
    const op = {
      id: CHILD,
      canonical: { sessionId: PARENT, state: "queued" },
      runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", sessionId: CHILD },
    } as unknown as Op;
    bindContainerSessionLineage(op);
    expect(getSessionProject(CHILD)).toBe("proj-lineage");
    releaseContainerSessionLineage(op);
    expect(getSessionProject(CHILD)).toBeUndefined();
    expect(getSessionProject(PARENT)).toBe("proj-lineage");
  });
});

// A container's forwarded taint is keyed by the session its registry records
// — the op id its tools run under — while the relay's owner was the chat that
// submitted the op, so every forward was refused (red team round 2, T-M3).
describe("a container worker's lineage on the host", () => {
  const op = {
    id: CHILD,
    canonical: { sessionId: PARENT, state: "queued" },
    runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", sessionId: CHILD },
  } as unknown as Op;

  it("is owned by the execution session, which the forwarder keys by", () => {
    expect(executionSessionOf(op)).toBe(CHILD);
    expect(executionSessionOf({ id: "op_x", canonical: { sessionId: "chat-1" } } as unknown as Op)).toBe("chat-1");
  });

  it("binds the execution session as the chat's child, inherits its taint, and names the chat's browser", () => {
    recordSensitiveRead(PARENT, "sensitive_file", "/home/u/.env", SECRET);
    const bound = bindContainerSessionLineage(op);
    expect(bound.executionSessionId).toBe(CHILD);
    expect(bound.browserSessionId).toBe(resolveBrowserSessionId(PARENT));
    expect(getSessionOwner(CHILD)?.browserSessionId).toBe(resolveBrowserSessionId(PARENT));
    expect(getKernelTaintSources(CHILD)).toEqual(["credential"]);
    releaseContainerSessionLineage(op);
    expect(getSessionOwner(CHILD)).toBeUndefined();
  });
});

describe("a submitted worker is under the limits of the chat that submitted it", () => {
  afterEach(() => {
    for (const s of [PARENT, CHILD]) { clearSessionPolicy(s); clearSessionBreach(s); setEnforcedPlanMode(s, false); }
  });

  it("is read-only, planning and paused when the chat is, and so stays in this process, where that is kept", () => {
    setSessionPolicy(PARENT, "read-only");
    setEnforcedPlanMode(PARENT, true);
    markSessionBreach(PARENT);
    bindDelegatedSessionLineage(CHILD, PARENT);
    expect(checkSessionPolicy(CHILD, "write", { path: "a.txt", content: "x" })).toContain("(read-only)");
    expect([isEnforcedPlanMode(CHILD), isSessionBreached(CHILD)]).toEqual([true, true]);
    expect(processLocalStateOf(CHILD)).toEqual(expect.arrayContaining(["session policy", "plan mode", "caught canary"]));
  });

  it("holds nothing when the chat holds nothing", () => {
    bindDelegatedSessionLineage(CHILD, PARENT);
    expect(processLocalStateOf(CHILD)).toEqual([]);
  });
});
