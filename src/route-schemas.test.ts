import { describe, expect, it } from "vitest";
import { ChatRequestSchema, validateBody } from "./route-schemas.js";

describe("ChatRequestSchema", () => {
  it("takes the page's message id when it is one, and refuses anything else", () => {
    const ok = validateBody({ message: "hi", clientMessageId: "0b6f2a1e-7c1d-4f7e-9a51-3c1f1d1e2a3b" }, ChatRequestSchema);
    expect(ok.success && ok.data.clientMessageId).toBe("0b6f2a1e-7c1d-4f7e-9a51-3c1f1d1e2a3b");
    expect(validateBody({ message: "hi" }, ChatRequestSchema).success).toBe(true);
    expect(validateBody({ message: "hi", clientMessageId: "a b" }, ChatRequestSchema).success).toBe(false);
    expect(validateBody({ message: "hi", clientMessageId: "x".repeat(101) }, ChatRequestSchema).success).toBe(false);
  });
});
