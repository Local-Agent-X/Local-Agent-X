// Which sites a browser profile is signed in to, and signing one profile out
// of one site. The desktop is mocked at the bridge; what is asked of it, and
// what is never asked (signing out the user's own profile), is the test.
import { beforeEach, describe, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ hosts: [] as string[], listed: [] as Array<string | undefined>, signedOut: [] as Array<[string, string[]]>, error: null as Error | null }));
vi.mock("./bridge-client.js", () => ({
  browserPartitionCookieHosts: vi.fn(async (partition?: string) => {
    if (bridge.error) throw bridge.error;
    bridge.listed.push(partition);
    return bridge.hosts;
  }),
  browserPartitionSignOut: vi.fn(async (partition: string, hosts: string[]) => {
    if (bridge.error) throw bridge.error;
    bridge.signedOut.push([partition, hosts]);
    return hosts;
  }),
}));

import { BridgeUnavailableError } from "./bridge-client-contract.js";
import { groupBySite, signedInSites, signOutOfSite } from "./profile-sign-ins.js";
import { agentBrowserPartition, jobBrowserPartition } from "./session-owner-registry.js";

beforeEach(() => { bridge.hosts = []; bridge.listed = []; bridge.signedOut = []; bridge.error = null; });

describe("the sites a profile is signed in to", () => {
  it("are its cookie hosts, grouped under the site they belong to", () => {
    expect(groupBySite(["mail.google.com", "accounts.google.com", "google.com", "github.com", "foo.vercel.app", "bar.vercel.app", "localhost"])).toEqual([
      { site: "bar.vercel.app", hosts: ["bar.vercel.app"] },
      { site: "foo.vercel.app", hosts: ["foo.vercel.app"] },
      { site: "github.com", hosts: ["github.com"] },
      { site: "google.com", hosts: ["accounts.google.com", "google.com", "mail.google.com"] },
      { site: "localhost", hosts: ["localhost"] },
    ]);
  });

  it("are read from the agent's own partition for an agent, and from the shared profile for the user's sign-ins", async () => {
    bridge.hosts = ["github.com"];
    expect(await signedInSites({ kind: "agent", agentId: "tpl-steve" })).toEqual([{ site: "github.com", hosts: ["github.com"] }]);
    await signedInSites({ kind: "signed-in" });
    await signedInSites({ kind: "job", jobId: "cron_a" });
    expect(bridge.listed).toEqual([agentBrowserPartition("tpl-steve"), undefined, jobBrowserPartition("cron_a")]);
  });

  it("are unknown (null) with no desktop app to ask; any other failure is the caller's", async () => {
    bridge.error = new BridgeUnavailableError("partition-sites");
    expect(await signedInSites({ kind: "agent", agentId: "tpl-steve" })).toBeNull();
    expect(await signOutOfSite({ kind: "agent", agentId: "tpl-steve" }, "google.com")).toBeNull();
    bridge.error = new Error("desktop refused");
    await expect(signedInSites({ kind: "agent", agentId: "tpl-steve" })).rejects.toThrow("desktop refused");
  });
});

describe("signing a profile out of one site", () => {
  it("names that profile's own partition and that one site", async () => {
    expect(await signOutOfSite({ kind: "agent", agentId: "tpl-steve" }, "google.com")).toEqual(["google.com"]);
    expect(bridge.signedOut).toEqual([[agentBrowserPartition("tpl-steve"), ["google.com"]]]);
  });

  it("cannot name the user's signed-in profile: the type refuses it", () => {
    // @ts-expect-error the user's own profile is never signed out from here
    void (() => signOutOfSite({ kind: "signed-in" }, "google.com"));
    expect(bridge.signedOut).toEqual([]);
  });
});
