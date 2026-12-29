// Right-time recovery for a LEGITIMATE local-service health-check that hits the
// loopback/private-IP block. A loopback port is reachable when a process the
// agent started through process_start (or a dev server it served) listens on
// it, or when the operator lists it in localServicePorts. The recovery names
// those paths — never "edit security.json", which the model may not do and
// which sent one session retrying the same denied call seventeen times. NOT
// used for SSRF-attack shapes (cloud metadata, hex/decimal-encoded IPs) — those
// should never be allowlisted.
export const LOCAL_SERVICE_RECOVERY =
  "A loopback port is reachable while a process you started with process_start (or a dev server you served with " +
  "app_serve_*) is listening on it: if this server is yours, start it through process_start and retry once it " +
  "reports listening. A program an app calls (the app's backend) is started with app_serve_backend instead, so LAX " +
  "restarts it when the app is opened or after a restart. If it runs outside LAX (the USER started it, or it was opened in a window of its own), the user can allow its port from this " +
  "block's notice (it joins \"localServicePorts\" in their security settings, which you cannot edit), or restart it through you. " +
  "Otherwise verify the service via process_status/process_list or the filesystem instead of HTTP.";

// The short form of the same way out, carried in the refusal's `reason`: one
// dispatch path drops `recovery` (see shell-policy.ts), and a model that only
// read "neither this agent's own server nor a registered local service" kept
// retrying on Terminal-Bench (nginx-request-logging, 2026-10-19).
export const LOOPBACK_WAY_OUT =
  "If the server is yours, start it with process_start and retry once it is listening (an app's own backend: app_serve_backend, so LAX restarts it with the app); for a server LAX did not start (the user's own, or one opened in a window of its own) the user can allow its port from this block's notice.";
// "Once it is listening" is the part a worker needs: one asked for its own dev
// server six seconds after starting it, was refused because nothing listened
// yet, read the refusal as final and tested through the browser instead (Shop
// Helper, 2026-11-28).
export const PRIVATE_ADDRESS_WAY_OUT =
  "Loopback, reserved and this machine's own addresses are refused by host: reach your own server on 127.0.0.1 after starting it with process_start, " +
  "once it is listening. If you started it a moment ago it may not be up yet: check process_status, then send this same request again.";

/**
 * Canonicalize a URL host for policy comparison: lowercase, remove IPv6 URL
 * brackets, and strip one trailing DNS dot. WHATWG `new URL()` preserves both
 * bracketed IPv6 hostnames and trailing dots, while policy tables use bare
 * address/hostname forms. Lives here (not in a policy module) because BOTH the
 * sync policy pass and the DNS-pin pass must canonicalize identically.
 */
export function canonicalizeHost(host: string): string {
  return host.toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

// ── SSRF: IP address validation helpers ──

/** Strictly parse a decimal IPv4 address — rejects octal (0177) and hex (0x7f) formats */
function parseStrictIPv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    // Reject octal (leading zeros) and hex (0x prefix) — only strict decimal
    if (!/^\d+$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
    const n = Number(part);
    if (isNaN(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

interface SpecialUseRange {
  cidr: string;
  reason: string;
}

export const SPECIAL_USE_IPV4_RANGES: readonly SpecialUseRange[] = [
  { cidr: "0.0.0.0/8", reason: "current network" },
  { cidr: "10.0.0.0/8", reason: "private use" },
  { cidr: "100.64.0.0/10", reason: "shared address space" },
  { cidr: "127.0.0.0/8", reason: "loopback" },
  { cidr: "169.254.0.0/16", reason: "link local" },
  { cidr: "172.16.0.0/12", reason: "private use" },
  { cidr: "192.0.0.0/24", reason: "IETF protocol assignments" },
  { cidr: "192.0.2.0/24", reason: "documentation TEST-NET-1" },
  { cidr: "192.31.196.0/24", reason: "AS112 service" },
  { cidr: "192.52.193.0/24", reason: "AMT" },
  { cidr: "192.88.99.0/24", reason: "deprecated 6to4 relay" },
  { cidr: "192.168.0.0/16", reason: "private use" },
  { cidr: "192.175.48.0/24", reason: "AS112 service" },
  { cidr: "198.18.0.0/15", reason: "benchmarking" },
  { cidr: "198.51.100.0/24", reason: "documentation TEST-NET-2" },
  { cidr: "203.0.113.0/24", reason: "documentation TEST-NET-3" },
  { cidr: "224.0.0.0/4", reason: "multicast" },
  { cidr: "240.0.0.0/4", reason: "reserved" },
];

function ipv4Value(parts: readonly number[]): number {
  return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0;
}

function compileIPv4Range(cidr: string): { network: number; mask: number } {
  const [base, prefixText] = cidr.split("/");
  const parts = parseStrictIPv4(base);
  if (!parts) throw new Error(`Invalid internal IPv4 CIDR: ${cidr}`);
  const prefix = Number(prefixText);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { network: ipv4Value(parts) & mask, mask };
}

const compiledIPv4Ranges = SPECIAL_USE_IPV4_RANGES.map(({ cidr }) => compileIPv4Range(cidr));

/** True for malformed, non-global, or special-purpose IPv4 addresses. */
export function isPrivateIPv4(ip: string): boolean {
  const parts = parseStrictIPv4(ip);
  if (!parts) return true;
  const value = ipv4Value(parts);
  return compiledIPv4Ranges.some(({ network, mask }) => (value & mask) === network);
}

export const SPECIAL_USE_IPV6_RANGES: readonly SpecialUseRange[] = [
  { cidr: "::/128", reason: "unspecified" },
  { cidr: "::1/128", reason: "loopback" },
  { cidr: "::/96", reason: "deprecated IPv4-compatible addressing" },
  { cidr: "::ffff:0:0/96", reason: "IPv4-mapped addressing" },
  { cidr: "::ffff:0:0:0/96", reason: "IPv4-translated addressing" },
  { cidr: "100::/64", reason: "discard only" },
  { cidr: "2001::/23", reason: "IETF protocol assignments" },
  { cidr: "2001:db8::/32", reason: "documentation" },
  { cidr: "2620:4f:8000::/48", reason: "AS112 service" },
  { cidr: "3fff::/20", reason: "documentation" },
  { cidr: "5f00::/16", reason: "segment routing SIDs" },
  { cidr: "fc00::/7", reason: "unique local" },
  { cidr: "fe80::/10", reason: "link local" },
  { cidr: "ff00::/8", reason: "multicast" },
];

function parseIPv6Value(ip: string): bigint | null {
  let cleaned = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const dotted = cleaned.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const v4 = parseStrictIPv4(dotted[1]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    cleaned = cleaned.slice(0, dotted.index) + `${hi}:${lo}`;
  }

  if ((cleaned.match(/::/g) ?? []).length > 1) return null;
  let groups: string[];
  if (cleaned.includes("::")) {
    const [left, right] = cleaned.split("::");
    const leftGroups = left ? left.split(":") : [];
    const rightGroups = right ? right.split(":") : [];
    const missing = 8 - leftGroups.length - rightGroups.length;
    if (missing < 1) return null;
    groups = [...leftGroups, ...Array(missing).fill("0"), ...rightGroups];
  } else {
    groups = cleaned.split(":");
  }
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

function compileIPv6Range(cidr: string): { value: bigint; prefix: number } {
  const [base, prefixText] = cidr.split("/");
  const value = parseIPv6Value(base);
  if (value === null) throw new Error(`Invalid internal IPv6 CIDR: ${cidr}`);
  return { value, prefix: Number(prefixText) };
}

const compiledIPv6Ranges = SPECIAL_USE_IPV6_RANGES.map(({ cidr }) => compileIPv6Range(cidr));

function inIPv6Range(value: bigint, { value: base, prefix }: { value: bigint; prefix: number }): boolean {
  const shift = BigInt(128 - prefix);
  return (value >> shift) === (base >> shift);
}

// The ranges a device on the user's own network lives in: private use, shared
// address space (carrier NAT, Tailscale), link local (a device with no DHCP,
// and the cloud metadata address); IPv6 unique local and link local. Never
// loopback, multicast, documentation or reserved space: nothing the user owns
// lives there, so those stay refused outright.
const LAN_IPV4_RANGES = ["10.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"].map(compileIPv4Range);
const LAN_IPV6_RANGES = ["fc00::/7", "fe80::/10"].map(compileIPv6Range);

/** Name suffixes reserved for private networks: never a public site. */
const LOCAL_NETWORK_SUFFIXES = [".internal", ".local", ".lan", ".home.arpa"];

/** A name only a private network can answer for (a router, a NAS, an mDNS device). */
export function isLocalNetworkName(host: string): boolean {
  return LOCAL_NETWORK_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * Is this literal address one a device on a local network holds, the kind the
 * user can allow one at a time (network-policy's local-network decision)? A
 * strict-decimal IPv4 or an IPv6 literal; a name, an encoded form or a mapped
 * address is never one.
 */
export function isLanAddress(host: string): boolean {
  const h = canonicalizeHost(host);
  const v4 = parseStrictIPv4(h);
  if (v4) {
    const value = ipv4Value(v4);
    return LAN_IPV4_RANGES.some(({ network, mask }) => (value & mask) === network);
  }
  if (!h.includes(":")) return false;
  const value = parseIPv6Value(h);
  return value !== null && LAN_IPV6_RANGES.some((range) => inIPv6Range(value, range));
}

// The ranges a home network's devices hold, for the MCP serve listener's
// home-network reach (mcp-serve/home-network.ts): private use and link local,
// IPv6 unique local and link local. Narrower than the LAN ranges above: shared
// address space (100.64.0.0/10) is left out, since a carrier's NAT puts other
// subscribers there, not the user's own devices.
const HOME_IPV4_RANGES = ["10.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"].map(compileIPv4Range);

/**
 * Is this socket address, as Node reports it (an IPv4-mapped form or an IPv6
 * zone included), this computer or a device on a home network: loopback,
 * private use, link local or unique local? A public address, shared address
 * space and every special-use range are not.
 */
export function isHomeNetworkAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (isLoopbackAddress(address)) return true;
  const h = canonicalizeHost(address).replace(/%.*$/, "");
  const v4 = parseStrictIPv4(h.startsWith("::ffff:") ? h.slice(7) : h);
  if (v4) {
    const value = ipv4Value(v4);
    return HOME_IPV4_RANGES.some(({ network, mask }) => (value & mask) === network);
  }
  if (!h.includes(":")) return false;
  const value = parseIPv6Value(h);
  return value !== null && LAN_IPV6_RANGES.some((range) => inIPv6Range(value, range));
}

function ipv4FromBits(bits: bigint): string {
  const n = Number(bits & 0xffffffffn);
  return `${(n >>> 24) & 0xff}.${(n >>> 16) & 0xff}.${(n >>> 8) & 0xff}.${n & 0xff}`;
}

/**
 * IPv4 embedded in a NAT64/6to4 transition address, or null if the address
 * isn't one. These prefixes wrap an IPv4 address inside an IPv6 literal
 * (Round-3 finding C3-5): 64:ff9b::169.254.169.254 or 2002:a9fe:a9fe:: dials
 * the embedded IPv4 while looking like a benign IPv6 host — but the same
 * mechanisms wrap PUBLIC addresses legitimately (NAT64 is how IPv6-only
 * networks reach the IPv4 internet), so classification must follow the
 * embedded address, not the prefix.
 */
function embeddedTransitionIPv4(value: bigint): string | null {
  // NAT64 well-known prefix 64:ff9b::/96 (RFC6052): embedded v4 = low 32 bits.
  if (value >> 32n === 0x0064ff9bn << 64n) return ipv4FromBits(value);
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC8215): likewise low 32 bits.
  if (value >> 80n === 0x0064ff9b0001n) return ipv4FromBits(value);
  // 6to4 2002::/16 (RFC3056): embedded v4 = bits 16-47, i.e. groups 1-2.
  if (value >> 112n === 0x2002n) return ipv4FromBits(value >> 80n);
  return null;
}

/** The IPv4 address an IPv6 one stands for, however it is wrapped, or null. */
export function ipv4WithinIPv6(host: string): string | null {
  const value = parseIPv6Value(canonicalizeHost(host));
  if (value === null) return null;
  const top = value >> 32n;
  // Mapped (::ffff:a.b.c.d), translated (::ffff:0:a.b.c.d) and the old
  // compatible form (::a.b.c.d), but for `::` and `::1` themselves.
  if (top === 0xffffn || top === 0xffff0000n || (top === 0n && value > 1n)) return ipv4FromBits(value);
  return embeddedTransitionIPv4(value);
}

/** True for malformed, non-global, or special-purpose IPv6 addresses. */
export function isPrivateIPv6(ip: string): boolean {
  const value = parseIPv6Value(ip);
  if (value === null) return true;

  // Transition addresses classify by their embedded IPv4: private/reserved/
  // metadata embeds are blocked, public embeds pass. This must short-circuit —
  // 64:ff9b::/96 sits outside global unicast 2000::/3, so falling through to
  // the fail-closed check below would re-block public NAT64.
  const embedded = embeddedTransitionIPv4(value);
  if (embedded !== null) return isPrivateIPv4(embedded);

  if (compiledIPv6Ranges.some((range) => inIPv6Range(value, range))) return true;

  // Global unicast is currently 2000::/3. Everything else fails closed.
  return (value >> 125n) !== 0b001n;
}

/**
 * Loopback hostname aliases — pure synonyms of 127.0.0.1 / ::1.
 *
 * FALSE POSITIVE FIXED (C4): these four used to sit in BLOCKED_HOSTNAMES, a hard
 * "SSRF protection" deny, so `http://localhost:5173/` was refused OUTRIGHT while
 * the byte-identical `http://127.0.0.1:5173/` went through the port-checked
 * loopback path. The agent therefore could not fetch a page from the dev server
 * it had just started — and worse, its own `127.0.0.1:<selfPort>/apps/<id>/`
 * self-call was ALLOWED but 302'd to `http://localhost:<devPort>/…` (the
 * /apps reverse-proxy redirect), and the redirect re-check killed it on the
 * NAME. That is the app-build verify loop, broken by a synonym.
 *
 * A synonym of a literal must not be a different policy: network-policy routes
 * every member of this set through the SAME self-port + localServicePorts gate
 * as the literal, and then DENIES what those two allows didn't cover. So an
 * unregistered loopback port is still blocked — the deny is on the port now,
 * not on the name.
 *
 * ATTACK PRESERVED: none of these is an SSRF target. The real targets — cloud
 * metadata and the in-cluster K8s API — stay in BLOCKED_HOSTNAMES below, and
 * DNS rebinding (an ATTACKER-controlled name that RESOLVES to loopback/private)
 * is unaffected: resolveAndPinHost still resolves and rejects those, and it
 * never has to resolve a name on this list.
 */
export const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
]);

/**
 * True for a loopback destination, whether written as a literal address or as
 * one of its alias names. The single predicate consulted by BOTH loopback
 * carve-outs (self-port, localServicePorts) and the loopback deny that follows
 * them, so the name form and the literal form can never drift apart again.
 *
 * Deliberately narrow on the literal side (127.0.0.1 / ::1, not all of
 * 127.0.0.0/8): widening it would hand the self-port allow to 127.0.0.2:<port>,
 * which is not our server. The rest of 127/8 stays under isPrivateIPv4.
 */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || LOOPBACK_HOSTNAMES.has(host);
}

/**
 * True for a literal loopback ADDRESS: any of 127.0.0.0/8, ::1, or the
 * IPv4-mapped form (::ffff:127.x.x.x) a dual-stack socket reports for a local
 * client. For "is this the machine itself", where the whole block qualifies:
 * a URL's canonicalized host (local-only mode, the fetched-content banner) and
 * a request's client address (server/request-auth.ts). The port carve-outs
 * use isLoopbackHost, which is narrow on purpose. A name is never an address:
 * which names count is each caller's own decision (isLoopbackUrl in
 * local-only-policy.ts).
 */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (address === "::1") return true;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  return !!octets && octets.slice(1).every((part) => Number(part) <= 255);
}

/**
 * The literal address a loopback alias name is dialed at, or null for any
 * other host. A name that is resolved can be answered by the network or a
 * poisoned hosts file, so a request the policy approved as "this machine"
 * could be dialed elsewhere; pinning to the literal cannot. Both dialers use
 * it: the shared fetch transport's dispatcher (tools/web-egress.ts) and the
 * shell egress proxy (net/egress-proxy-core.ts), which pinned only
 * "localhost" and resolved the rest. Takes a canonicalized host.
 */
export function loopbackPinFor(host: string): { address: "127.0.0.1" | "::1"; family: 4 | 6 } | null {
  if (!LOOPBACK_HOSTNAMES.has(host)) return null;
  return host.startsWith("ip6-") ? { address: "::1", family: 6 } : { address: "127.0.0.1", family: 4 };
}

/** Blocked hostnames: cloud-metadata and in-cluster-API endpoints — the actual
 *  SSRF targets this list exists for. Loopback aliases are NOT here; see
 *  LOOPBACK_HOSTNAMES above for why. */
export const BLOCKED_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.internal",
  "metadata",
  "instance-data",                        // AWS EC2 metadata alias
  "kubernetes.default.svc",               // K8s in-cluster API
  "kubernetes.default",                    // K8s in-cluster API
]);
