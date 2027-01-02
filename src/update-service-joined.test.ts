// One install at a time, whoever asks: the second asker gets the first one's
// result, not "another update is running", which the phone showed as a failed update.
import { expect, it, vi } from "vitest";

const box = vi.hoisted(() => ({ lands: 0, finish: (() => {}) as () => void }));
vi.mock("./config.js", () => ({ getRuntimeConfig: () => ({ authToken: "t" }) }));
vi.mock("./update-background.js", () => ({ joinPreparation: () => null }));
vi.mock("./local-only-policy.js", () => ({ isLocalOnlyMode: () => false, LOCAL_ONLY_BLOCK_MESSAGE: "blocked" }));
vi.mock("./update-pipeline.js", () => ({
  // The prepared update asks the network for a newer one before its bar starts.
  landPreparedUpdate: () => {
    box.lands++;
    return new Promise((resolve) => { box.finish = () => resolve({ ok: false, fromCommit: "aaaaaaa", toCommit: "bbbbbbb", detail: "a gate said no" }); });
  },
}));

const { applyUpdateNow } = await import("./update-service.js");
const { isInstallingUpdate, updateProgressActive } = await import("./update-progress.js");

it("asked twice is one install, known as one before its bar starts, and the next is a new one", async () => {
  const first = applyUpdateNow();
  expect(isInstallingUpdate()).toBe(true);
  expect(updateProgressActive()).toBe(false);
  await vi.waitFor(() => expect(box.lands).toBe(1));
  const second = applyUpdateNow();
  box.finish();
  expect(await second).toEqual(await first);
  expect(box.lands).toBe(1);
  expect(isInstallingUpdate()).toBe(false);
  void applyUpdateNow();
  await vi.waitFor(() => expect(box.lands).toBe(2));
  box.finish();
});
