import { describe, expect, it } from "vitest";
import { findingsIn } from "./summary-findings.js";
import { COMPACTION_SYSTEM_PROMPT } from "./compaction.js";

describe("findingsIn", () => {
  it("reads the section and stops at the next one", () => {
    expect(findingsIn("DECISIONS:\n- use A\n\nFINDINGS:\n- B is slow: bench.txt says 4s\n- the user saw a flash\n\nWORK_DONE:\n- edited c.ts")).toEqual([
      "B is slow: bench.txt says 4s", "the user saw a flash",
    ]);
  });

  it.each(["FINDINGS:", "**FINDINGS:**", "**FINDINGS**:", "## FINDINGS", "### FINDINGS:"])("knows the header written as %s", (header) => {
    expect(findingsIn(`${header}\n* one\n* two\n\n**RULED_OUT:**\n* three`)).toEqual(["one", "two"]);
  });

  it("joins what is wrapped or listed under a finding to it", () => {
    expect(findingsIn("FINDINGS:\n1. one\n   more of it\n   - its evidence\n2. two")).toEqual(["one more of it its evidence", "two"]);
  });

  it("takes a finding on the header's own line", () => {
    expect(findingsIn("FINDINGS: the port is taken")).toEqual(["the port is taken"]);
  });

  it("does not run into the lines a summary is framed by", () => {
    expect(findingsIn("FINDINGS:\n- one\n[Full original messages retrievable via the recall tool]")).toEqual(["one"]);
  });

  it("is empty for a summary that lists none", () => {
    expect(findingsIn("NOTHING_NOTABLE")).toEqual([]);
    expect(findingsIn("DECISIONS:\n- our FINDINGS: are good")).toEqual([]);
  });

  it("the summarizer is asked for the section it reads", () => {
    expect(COMPACTION_SYSTEM_PROMPT).toMatch(/^FINDINGS: /m);
  });
});
