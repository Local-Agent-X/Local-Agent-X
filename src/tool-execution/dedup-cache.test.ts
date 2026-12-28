import { describe, expect, it, beforeEach } from "vitest";

import {
  dedupLookup,
  dedupRecord,
  _clearDedupCacheForTests,
} from "./dedup-cache.js";

const SCOPE = "sess-test";

function record(name: string, args: string, scope = SCOPE, content = "ok") {
  dedupRecord(scope, name, args, {
    msgs: [{ role: "tool", tool_call_id: "tc1", content } as never],
    allowed: true,
    resultContent: content,
  });
}

describe("dedup cache", () => {
  beforeEach(() => _clearDedupCacheForTests());

  it("returns null on first call", () => {
    expect(dedupLookup(SCOPE, "email_send", '{"to":"a@b.com"}')).toBeNull();
  });

  it("returns the prior record on identical (scope, name, args)", () => {
    record("email_send", '{"to":"a@b.com"}', SCOPE, "sent id=42");
    const hit = dedupLookup(SCOPE, "email_send", '{"to":"a@b.com"}');
    expect(hit?.resultContent).toBe("sent id=42");
  });

  it("treats arg key ordering as equivalent (canonical JSON)", () => {
    record("email_send", '{"to":"a@b.com","subject":"hi"}');
    const hit = dedupLookup(SCOPE, "email_send", '{"subject":"hi","to":"a@b.com"}');
    expect(hit).not.toBeNull();
  });

  it("does not dedup when args differ", () => {
    record("email_send", '{"to":"a@b.com"}');
    expect(dedupLookup(SCOPE, "email_send", '{"to":"c@d.com"}')).toBeNull();
  });

  it("does not dedup when tool name differs", () => {
    record("email_send", '{"to":"a@b.com"}');
    expect(dedupLookup(SCOPE, "email_draft", '{"to":"a@b.com"}')).toBeNull();
  });

  it("isolates by scope", () => {
    record("email_send", '{"to":"a@b.com"}', "sess-A");
    expect(dedupLookup("sess-B", "email_send", '{"to":"a@b.com"}')).toBeNull();
  });

  it("does not dedup when scope is missing", () => {
    record("email_send", '{"to":"a@b.com"}');
    expect(dedupLookup(undefined, "email_send", '{"to":"a@b.com"}')).toBeNull();
  });

  it("does not record skip-listed read tools", () => {
    record("process_status", '{"pid":123}');
    expect(dedupLookup(SCOPE, "process_status", '{"pid":123}')).toBeNull();
  });

  it("does not dedup file mutation tools because repeats must see current file state", () => {
    for (const tool of ["write", "edit", "edit_lines", "multi_edit", "delete_file"]) {
      record(tool, '{"path":"app.js"}', SCOPE, `${tool} ok`);
      expect(dedupLookup(SCOPE, tool, '{"path":"app.js"}'), tool).toBeNull();
    }
  });

  it("does not record failed results", () => {
    dedupRecord(SCOPE, "email_send", '{"to":"a@b.com"}', {
      msgs: [],
      allowed: true,
      result: { content: "smtp 500", isError: true },
      resultContent: "smtp 500",
    });
    expect(dedupLookup(SCOPE, "email_send", '{"to":"a@b.com"}')).toBeNull();
  });

  it("does not record disallowed results", () => {
    dedupRecord(SCOPE, "email_send", '{"to":"a@b.com"}', {
      msgs: [],
      allowed: false,
      resultContent: "blocked",
    });
    expect(dedupLookup(SCOPE, "email_send", '{"to":"a@b.com"}')).toBeNull();
  });
});

describe("dedup cache: a memory save made again with another quote", () => {
  beforeEach(() => _clearDedupCacheForTests());

  it("is the same call; another save, or another tool's quote, is not", () => {
    record("memory_save", '{"content":"A","quote":"x"}');
    expect(dedupLookup(SCOPE, "memory_save", '{"quote":"y","content":"A"}')).not.toBeNull();
    expect(dedupLookup(SCOPE, "memory_save", '{"content":"B","quote":"x"}')).toBeNull();
    record("email_send", '{"to":"a@b.com","quote":"x"}');
    expect(dedupLookup(SCOPE, "email_send", '{"to":"a@b.com","quote":"y"}')).toBeNull();
  });
});
