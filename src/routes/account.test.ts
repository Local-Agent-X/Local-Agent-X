// Disconnect on the account page: what the page is told, and whether the desktop
// stays reachable, follow from whether the account site took the pairing away.
import { beforeEach, expect, it, vi } from "vitest";

const manager = vi.hoisted(() => ({ unpair: vi.fn(), status: vi.fn(() => ({ paired: false })) }));
const stopBrokerPresence = vi.hoisted(() => vi.fn());
vi.mock("../broker-transport/account/runtime.js", () => ({ getAccountManager: () => manager, stopBrokerPresence }));

import { handleAccountRoutes } from "./account.js";

beforeEach(() => vi.clearAllMocks());

async function disconnect() {
  const said: { status?: number; body?: unknown } = {};
  const res = { setHeader: () => {}, writeHead: (status: number) => { said.status = status; }, end: (body: string) => { said.body = JSON.parse(body); } };
  await handleAccountRoutes("POST", new URL("http://localhost/api/account/pair/unpair"), { headers: {} } as never, res as never, {} as never, "operator" as never);
  return said;
}

it("a Disconnect that worked says so and ends the phone connection", async () => {
  manager.unpair.mockResolvedValue(null);
  const res = await disconnect();
  expect([res.status, res.body]).toEqual([200, { ok: true }]);
  expect(stopBrokerPresence).toHaveBeenCalledOnce();
});

it("a Disconnect that failed says why and leaves the phone connected", async () => {
  manager.unpair.mockResolvedValue("no route to the account site");
  manager.status.mockReturnValueOnce({ paired: true });
  const res = await disconnect();
  expect([res.status, res.body]).toEqual([502, { ok: false, error: "no route to the account site" }]);
  expect(stopBrokerPresence).not.toHaveBeenCalled();
});

it("a phone that paired while the old one was disconnected keeps its connection", async () => {
  manager.unpair.mockResolvedValue(null);
  manager.status.mockReturnValueOnce({ paired: true });
  expect((await disconnect()).status).toBe(200);
  expect(stopBrokerPresence).not.toHaveBeenCalled();
});
