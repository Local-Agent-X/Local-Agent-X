// A run rebuilt after a restart thinks at the level it was started at (the
// chat's, or the one its spawner named), which the op keeps in
// routing.reasoningEffort; without it the rebuilt run fell back to the owner's
// setting, whatever the chat had picked.
import { afterEach, describe, expect, it, vi } from "vitest";

const factoryCalls: Array<Record<string, unknown>> = [];
vi.mock("./provider-adapter-factory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./provider-adapter-factory.js")>()),
  createProviderAdapterFactory: vi.fn(async (_descriptor: unknown, options: Record<string, unknown>) => {
    factoryCalls.push(options);
    return async () => ({});
  }),
}));
vi.mock("../auth/resolve.js", () => ({
  resolveCredential: vi.fn(async () => ({ provider: "anthropic", credential: "test-credential", source: "oauth" })),
}));
vi.mock("../ops/target-identity.js", () => ({ isRuntimeFailoverBoundary: () => false }));
// Never the install's operations folder.
vi.mock("../ops/op-store.js", () => ({
  readOp: () => null,
  writeOp: () => {},
  withOpLock: (_id: string, fn: () => unknown) => fn(),
}));

import { createRecoveredAdapterFactory } from "./runtime-reconstruction.js";
import type { ExactDelegatedRuntimeDescriptor, Op } from "../ops/types.js";

const descriptor = { credentialProvider: "anthropic", authSource: "oauth", sessionId: "agent-x" } as unknown as ExactDelegatedRuntimeDescriptor;
const opAt = (reasoningEffort?: string) =>
  ({ id: "op_test", contextPack: { routing: { lane: "agent", ...(reasoningEffort ? { reasoningEffort } : {}) } } }) as unknown as Op;

afterEach(() => { factoryCalls.length = 0; });

describe("a rebuilt run's think level", () => {
  it("is the level the op was started at", async () => {
    await createRecoveredAdapterFactory(opAt("low"), descriptor, () => {})();
    expect(factoryCalls[0]?.reasoningEffort).toBe("low");
  });

  it("is left to the owner's setting when the op kept none", async () => {
    await createRecoveredAdapterFactory(opAt(), descriptor, () => {})();
    expect(factoryCalls[0]?.reasoningEffort).toBeUndefined();
  });
});
