import { describe, expect, it } from "vitest";
import { sandboxTaskSlug } from "./sandbox-naming.js";

describe("sandboxTaskSlug", () => {
  it("turns a task into a lowercase hyphenated name without edge hyphens", () => {
    expect(sandboxTaskSlug("  Fix: the Login__page!! ")).toBe("fix-the-login-page");
  });

  it("keeps at most 40 characters", () => {
    expect(sandboxTaskSlug("a".repeat(60))).toBe("a".repeat(40));
  });

  it("falls back to a usable name when nothing survives", () => {
    expect(sandboxTaskSlug("!!!")).toBe("edit");
  });
});
