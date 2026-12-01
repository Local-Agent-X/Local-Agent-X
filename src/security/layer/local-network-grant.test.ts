import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isCloudMetadataHost, localNetworkDecision } from "./local-network-grant.js";
import { isLanAddress, isLocalNetworkName } from "./ip-classification.js";
import { _setInterfaceAddressesForTests } from "./loopback-grant.js";

describe("isLanAddress", () => {
  it("holds the ranges a device on a local network lives in", () => {
    for (const ip of ["10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.0.1", "100.64.0.1", "169.254.169.254", "fd00::1", "fe80::1"]) {
      expect(isLanAddress(ip), ip).toBe(true);
    }
  });

  it("never loopback, reserved, public, encoded or mapped", () => {
    for (const ip of ["127.0.0.1", "0.0.0.0", "224.0.0.1", "8.8.8.8", "172.32.0.1", "010.0.0.1", "0xa000001", "::1", "::ffff:192.168.1.1", "2606:4700::1", "router.lan"]) {
      expect(isLanAddress(ip), ip).toBe(false);
    }
  });
});

describe("isLocalNetworkName", () => {
  it("names under a private-use suffix, and nothing public", () => {
    for (const h of ["router.home.internal", "nas.local", "printer.lan", "hub.home.arpa"]) expect(isLocalNetworkName(h), h).toBe(true);
    for (const h of ["example.com", "local.example.com", "internal.example.org", "lan.party.io"]) expect(isLocalNetworkName(h), h).toBe(false);
  });
});

describe("localNetworkDecision", () => {
  beforeEach(() => _setInterfaceAddressesForTests(() => ["127.0.0.1", "::1", "10.0.0.9"]));
  afterEach(() => _setInterfaceAddressesForTests(null));

  it("is no decision for a public host or this machine", () => {
    expect(localNetworkDecision("example.com", new Set())).toBeNull();
    expect(localNetworkDecision("10.0.0.9", new Set(["10.0.0.9"]))).toBeNull();
    expect(localNetworkDecision("127.0.0.1", new Set())).toBeNull();
  });

  it("refuses with the allow-host action, and allows once the device is on the list", () => {
    expect(localNetworkDecision("192.168.1.1", new Set())).toMatchObject({ allowed: false, action: { kind: "allow-host", host: "192.168.1.1" } });
    expect(localNetworkDecision("192.168.1.1", new Set(["192.168.1.1"]))).toMatchObject({ allowed: true });
    expect(localNetworkDecision("nas.local", new Set(["*.local"]))).toMatchObject({ allowed: false });
    expect(localNetworkDecision("nas.home.internal", new Set(["*.home.internal"]))).toMatchObject({ allowed: true });
  });
});

describe("isCloudMetadataHost", () => {
  it("names every cloud metadata address and name, none of them a device the user owns", () => {
    const metadata = ["169.254.169.254", "169.254.170.2", "169.254.170.23", "169.254.0.23", "100.100.100.200", "fd00:ec2::254", "fd00:ec2::23", "metadata.google.internal", "metadata", "instance-data", "foo.metadata"];
    for (const host of metadata) expect(isCloudMetadataHost(host), host).toBe(true);
    for (const host of ["169.254.10.20", "192.168.1.50", "100.64.0.7", "fd12::5", "nas.local", "example.com"]) expect(isCloudMetadataHost(host), host).toBe(false);
  });

  it("names GCP's IPv6 address, an IPv6 address however it is written, and every name for the in-cluster API", () => {
    const metadata = [
      "fd20:ce::254", "fd20:ce:0:0:0:0:0:254", "fd00:ec2:0:0:0:0:0:254", "FD00:EC2:0::254", "fd00:ec2:0000::0254",
      "kubernetes.default.svc.cluster.local", "kubernetes.default.svc", "kubernetes.default",
    ];
    for (const host of metadata) expect(isCloudMetadataHost(host), host).toBe(true);
    for (const host of ["fd20:ce::253", "fd00:ec2::255", "mcp.tools.svc.cluster.local", "kubernetes.example.com", "mykubernetes.default.local"]) {
      expect(isCloudMetadataHost(host), host).toBe(false);
    }
  });
});
