// May the agent reach this device on the user's own network?
//
// A device on the LAN (a router, a NAS, a printer, the cloud metadata address
// on a cloud server) is refused until the user allows it, and the refusal
// carries the allow-host action, so the chat offers "Allow <device> & retry".
// Allowing it puts it on the web-access allowlist (egress-policy-state.ts),
// the same list strict mode and the trusted-destination checks read, so an
// allowed router can also receive its own {{ROUTER_PASSWORD}}.
//
// Owner ruling 2026-11-24: an assistant that refuses the user's own router
// with no way out is wrong; ask, don't block. What stays refused outright:
// loopback and this machine's own addresses (their grant is per port, in
// loopback-grant.ts: allowing them by host would open every local port,
// the in-app browser's driver among them), encoded addresses, and reserved
// space nothing the user owns lives in.

import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import { BLOCKED_HOSTNAMES, isLanAddress, isLocalNetworkName } from "./ip-classification.js";
import { matchEgressList } from "./host-list.js";
import { isThisMachineHost } from "./loopback-grant.js";

/** The address a cloud server hands its own credentials out at. */
export const CLOUD_METADATA_ADDRESS = "169.254.169.254";

/**
 * Every address a cloud hands a machine's credentials or identity out at, all
 * inside the local-network ranges: the common one (AWS, GCP, Azure, Oracle,
 * DigitalOcean), AWS's container and pod-identity endpoints, Tencent's,
 * Alibaba's, and the IPv6 forms of AWS's and GCP's (GCP: docs.cloud.google.com
 * /compute/docs/metadata/querying-metadata, checked 2026-12-01). IPv6 ones
 * are kept in the URL parser's compressed form and compared in it.
 */
const CLOUD_METADATA_ADDRESSES = new Set([
  CLOUD_METADATA_ADDRESS, "169.254.170.2", "169.254.170.23", "169.254.0.23", "100.100.100.200", "fd00:ec2::254", "fd00:ec2::23", "fd20:ce::254",
]);

/** An IPv6 literal in the URL parser's compressed form (fd00:ec2:0:0:0:0:0:254 → fd00:ec2::254); anything else as given. */
function compressedAddress(host: string): string {
  if (!host.includes(":")) return host;
  try { return new URL(`http://[${host}]/`).hostname.slice(1, -1); } catch { return host; }
}

/**
 * A cloud metadata endpoint, by address or by name (`host` canonicalized;
 * the names are BLOCKED_HOSTNAMES, the in-cluster API's among them, and
 * every longer name for that API, kubernetes.default.svc.cluster.local
 * included). No grant of a local-network device ever covers one: a
 * per-server exception for a device the user approved (an MCP server on the
 * home network) is never a way to the machine's own cloud credentials.
 */
export function isCloudMetadataHost(host: string): boolean {
  return CLOUD_METADATA_ADDRESSES.has(compressedAddress(host)) || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".metadata")
    || host.startsWith("kubernetes.default.");
}

function refusalText(host: string): string {
  if (host === CLOUD_METADATA_ADDRESS) {
    return `Blocked: ${host} is the cloud metadata address; on a cloud server it hands out the machine's own credentials. Only the user can allow it, from this block's notice or in Settings → Security → Web access.`;
  }
  return `Blocked: ${host} is a device on a local network the user has not allowed. The user can allow it from this block's notice or in Settings → Security → Web access; tell them which device you need and why.`;
}

/**
 * The decision for a local-network destination, or null when `host` (already
 * canonicalized) is not one and the rest of the egress policy decides. An
 * allowlisted device is allowed in either web-access mode.
 */
export function localNetworkDecision(host: string, allowlist: ReadonlySet<string>): SecurityDecision | null {
  if (isThisMachineHost(host)) return null;
  if (!isLanAddress(host) && !isLocalNetworkName(host)) return null;
  if (matchEgressList(host, allowlist)) return { allowed: true, reason: `Allowed local-network device ${host}` };
  return { allowed: false, reason: refusalText(host), userHint: USER_HINTS.network, action: { kind: "allow-host", host } };
}
