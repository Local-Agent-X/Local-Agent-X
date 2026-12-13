import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as dns } from "node:dns";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolveAndPinHost, validateUrlWithDns, evaluateWebFetch, evaluateEgressForUrl, strictWebAccessRefusedHost } from "./network-policy.js";
import {
  BLOCKED_HOSTNAMES,
  LOOPBACK_HOSTNAMES,
  isLoopbackHost,
  SPECIAL_USE_IPV4_RANGES,
  SPECIAL_USE_IPV6_RANGES,
  isPrivateIPv4,
  isPrivateIPv6,
} from "./ip-classification.js";
import { addAppOriginPort, removeAppOriginPort, setAgentOriginPort } from "./agent-origin-port.js";
import { _setInterfaceAddressesForTests } from "./loopback-grant.js";

const EMPTY_ALLOWLIST = new Set<string>();

/** Run the synchronous web-fetch policy in permissive mode (no disk access). */
function webFetch(url: string) {
  return evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", url, "permissive");
}

describe("special-purpose IP classification", () => {
  it.each(SPECIAL_USE_IPV4_RANGES)("blocks IPv4 table range $cidr ($reason)", ({ cidr }) => {
    expect(isPrivateIPv4(cidr.split("/")[0])).toBe(true);
  });

  it.each([
    "192.0.2.77",
    "198.19.255.254",
    "198.51.100.42",
    "203.0.113.99",
    "233.252.0.1",
    "250.1.2.3",
  ])("blocks representative special-purpose IPv4 %s", (ip) => {
    expect(isPrivateIPv4(ip)).toBe(true);
  });

  it.each(["1.1.1.1", "8.8.8.8", "93.184.216.34"])("allows global IPv4 %s", (ip) => {
    expect(isPrivateIPv4(ip)).toBe(false);
  });

  it.each(SPECIAL_USE_IPV6_RANGES)("blocks IPv6 table range $cidr ($reason)", ({ cidr }) => {
    expect(isPrivateIPv6(cidr.split("/")[0])).toBe(true);
  });

  it.each([
    "100::dead:beef",
    "2001:2::1",
    "2001:db8:abcd::1",
    "2002:c0a8:0101::1",
    "2620:4f:8000::1234",
    "3fff:abc::1",
    "5f00::1",
    "ff02::1",
    "4000::1",
  ])("blocks representative special-purpose IPv6 %s", (ip) => {
    expect(isPrivateIPv6(ip)).toBe(true);
  });

  it.each(["2001:4860:4860::8888", "2606:4700:4700::1111"])("allows global IPv6 %s", (ip) => {
    expect(isPrivateIPv6(ip)).toBe(false);
  });

  it("blocks IPv4-mapped IPv6 as special-purpose regardless of payload", () => {
    expect(isPrivateIPv6("::ffff:198.51.100.7")).toBe(true);
    expect(isPrivateIPv6("::ffff:8.8.8.8")).toBe(true);
  });
});

describe("resolveAndPinHost", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns { ok: true, pin: null } for a PUBLIC literal IPv4 (nothing to resolve)", async () => {
    const result = await resolveAndPinHost("93.184.216.34");
    expect(result).toEqual({ ok: true, pin: null });
  });

  // SSRF-via-redirect (finding H5): a 302 to a literal private/metadata IP must
  // be blocked HERE, because this guard is the chokepoint every redirect hop
  // passes through (evaluateWebFetch only validates the original URL).
  it.each([
    ["169.254.169.254"], // cloud metadata (link-local)
    ["127.0.0.1"],       // loopback
    ["10.0.0.5"],        // RFC1918 private
    ["192.168.1.1"],     // RFC1918 private
  ])("blocks literal private/metadata IPv4 %s", async (ip) => {
    const result = await resolveAndPinHost(ip);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("SSRF protection");
  });

  it("blocks a literal IPv6 loopback [::1]", async () => {
    const result = await resolveAndPinHost("[::1]");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("SSRF protection");
  });

  it("blocks an IPv4-mapped IPv6 literal for the metadata IP (::ffff:169.254.169.254)", async () => {
    const result = await resolveAndPinHost("::ffff:169.254.169.254");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("SSRF protection");
  });

  // Pin resolver outcomes so host-machine DNS cannot change this security contract.
  it("blocks 'localhost' when DNS resolves it to loopback", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);

    const result = await resolveAndPinHost("localhost");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("DNS rebinding protection");
    }
  });

  it("fails closed for a host that never resolves (.invalid TLD)", async () => {
    vi.spyOn(dns, "lookup").mockRejectedValue(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }));

    const result = await resolveAndPinHost("nonexistent-host-xyz.invalid");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain("fail-closed SSRF protection");
    }
  });
});

// Round-3 finding C3-5: NAT64 (64:ff9b::/96, RFC6052) and 6to4 (2002::/16,
// RFC3056) IPv6 literals embed an IPv4 address. A literal like
// 64:ff9b::169.254.169.254 or 2002:a9fe:a9fe:: dials the embedded IPv4 (here,
// cloud metadata) while looking like a benign public IPv6 host. isPrivateIPv6
// decodes the embedded IPv4 and classifies by it: private/reserved/metadata
// embeds are blocked, public embeds pass (NAT64 is how IPv6-only networks
// reach the IPv4 internet — a blanket block breaks them).
describe("evaluateWebFetch — NAT64/6to4 embedded-IPv4 SSRF (C3-5)", () => {
  it.each([
    ["[64:ff9b::169.254.169.254]", "NAT64 dotted-tail → AWS metadata"],
    ["[64:ff9b::a9fe:a9fe]", "NAT64 hex-tail → AWS metadata (same address)"],
    ["[64:ff9b:1::169.254.169.254]", "NAT64 local-use prefix → metadata"],
    ["[2002:a9fe:a9fe::]", "6to4 → 169.254.169.254 metadata"],
    ["[2002:0a00:0001::]", "6to4 → 10.0.0.1 RFC1918 private"],
    ["[2002:7f00:0001::]", "6to4 → 127.0.0.1 loopback"],
  ])("blocks %s (%s)", (host) => {
    const d = webFetch(`http://${host}/`);
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("private/reserved IPv6");
  });

  it.each([
    ["[2606:4700:4700::1111]", "Cloudflare public IPv6 — not a transition literal"],
    ["[2002:0808:0808::]", "6to4 wrapping public 8.8.8.8"],
    ["[64:ff9b::8.8.8.8]", "NAT64 wrapping public 8.8.8.8"],
    ["[64:ff9b:1::1.1.1.1]", "NAT64 local-use prefix wrapping public 1.1.1.1"],
  ])("allows %s (%s)", (host) => {
    const d = webFetch(`http://${host}/`);
    expect(d.allowed).toBe(true);
  });

  // The dispatcher path (resolveAndPinHost) shares isPrivateIPv6, so the same
  // literals are blocked there too — closing the redirect-hop SSRF (C3-23).
  it("resolveAndPinHost blocks a NAT64 metadata literal", async () => {
    const result = await resolveAndPinHost("64:ff9b::169.254.169.254");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("SSRF protection");
  });

  it("resolveAndPinHost allows 6to4 wrapping a public IPv4", async () => {
    const result = await resolveAndPinHost("2002:0808:0808::");
    expect(result).toEqual({ ok: true, pin: null });
  });
});

describe("validateUrlWithDns — literal-IP regression", () => {
  it("allows a self-call to the agent's own server (literal IPv4 path)", async () => {
    const selfPort = "7007";
    const decision = await validateUrlWithDns(
      EMPTY_ALLOWLIST,
      false,
      selfPort,
      `http://127.0.0.1:${selfPort}/x`,
      "permissive",
    );
    expect(decision.allowed).toBe(true);
  });

  it("allows an IPv6 loopback self-call to the agent's own server", async () => {
    const decision = await validateUrlWithDns(
      EMPTY_ALLOWLIST,
      false,
      "7007",
      "http://[::1]:7007/x",
      "permissive",
    );
    expect(decision.allowed).toBe(true);
  });

  it("still blocks a private literal IPv4 (10.0.0.0/8)", async () => {
    const decision = await validateUrlWithDns(
      EMPTY_ALLOWLIST,
      false,
      "7007",
      "http://10.0.0.1/",
      "permissive",
    );
    expect(decision.allowed).toBe(false);
  });
});

// R4-17 (defense-in-depth): WHATWG `new URL()` PRESERVES a trailing dot on a
// non-IP host, so `metadata.google.internal.` is a distinct hostname string
// from `metadata.google.internal` even though DNS treats them identically. The
// synchronous gate must canonicalize the host (lowercase + strip a single
// trailing dot) so a trailing-dot blocked host can't slip an ALLOW past a
// future http-class tool that trusts the synchronous verdict without a DNS pin.
describe("evaluateWebFetch — trailing-dot host canonicalization (R4-17)", () => {
  // Iterate the ACTUAL blocklist constant so this assertion can't drift if the
  // list grows. For every entry, the dotless and dotted forms must yield the
  // SAME verdict (both blocked).
  it.each([...BLOCKED_HOSTNAMES])("blocks both %s and its trailing-dot form identically", (h) => {
    const dotless = webFetch(`http://${h}/`);
    const dotted = webFetch(`http://${h}./`);
    expect(dotted.allowed).toBe(dotless.allowed);
    expect(dotted.allowed).toBe(false);
  });

  // Regression: a normal allowlisted PUBLIC host typed with a trailing dot must
  // still match its allow entry in strict mode (no new false-positive block of
  // legitimate traffic).
  it("still ALLOWS an allowlisted public host typed with a trailing dot (strict mode)", () => {
    const allowlist = new Set<string>(["example.com"]);
    const decision = evaluateWebFetch(allowlist, true, "7007", "http://example.com./", "strict");
    expect(decision.allowed).toBe(true);
  });
});

// A file:// address is refused, but the refusal names the address that does
// open a workspace file. With only "only http/https", the agent took a written
// page as unviewable and stopped (chat-mvk9jq7d, 2026-10-23).
describe("evaluateWebFetch — a file:// address names the way to open the file", () => {
  it("refuses file:// and points at the workspace /files address on its own port", () => {
    const decision = evaluateWebFetch(new Set(), false, "7123", "file:///C:/Users/x/Documents/Local%20Agent%20X/workspace/loogle.html");
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("http://127.0.0.1:7123/files/");
  });

  it("names no such address for another refused scheme", () => {
    const decision = evaluateWebFetch(new Set(), false, "7123", "ftp://example.com/x");
    expect(decision.allowed).toBe(false);
    expect(decision.reason).not.toContain("/files/");
  });
});

// ── C7: operator-added local runtime host:port carve-out ──────────────────
// settings.localRuntimes entries are the operator's exact-host:port statement
// "LAX may talk to this inference endpoint". The admission gate consumes them
// for LAX's own probe/chat fetches; evaluateWebFetch consumes the SAME
// validated set (security-config manualRuntimeHostPorts → endpoints.ts
// manualAllowlist) so the agent's HTTP tools agree. These pin the boundaries:
// exact host:port only, no range widening, SSRF-shape blocks unaffected.
describe("evaluateWebFetch — operator-named local runtime carve-out (C7)", () => {
  const named = (url: string, entries: string[], mode: "permissive" | "strict" = "permissive") =>
    evaluateWebFetch(EMPTY_ALLOWLIST, mode === "strict", "7007", url, mode, new Set(), new Set(entries));

  it("allows an exact-named private IPv4 host:port (the LAN GPU box case)", () => {
    const d = named("http://192.168.1.50:11434/api/tags", ["192.168.1.50:11434"]);
    expect(d.allowed).toBe(true);
    expect(d.reason).toContain("operator-added local runtime");
  });

  it("blocks the same host on a DIFFERENT port — exact matching, no host-wide widening", () => {
    expect(named("http://192.168.1.50:8080/", ["192.168.1.50:11434"]).allowed).toBe(false);
  });

  it("blocks OTHER private hosts when one is named — no range admission", () => {
    expect(named("http://192.168.1.51:11434/", ["192.168.1.50:11434"]).allowed).toBe(false);
    expect(named("http://10.0.0.7:11434/", ["192.168.1.50:11434"]).allowed).toBe(false);
  });

  it("with no runtime named, a LAN endpoint is the user's to allow, like any device", () => {
    const d = webFetch("http://192.168.1.50:11434/");
    expect(d.allowed).toBe(false);
    expect(d.action).toEqual({ kind: "allow-host", host: "192.168.1.50" });
  });

  it("cloud metadata stays blocked even when named (link-local IP and .internal alias)", () => {
    expect(named("http://169.254.169.254:80/", ["169.254.169.254:80"]).allowed).toBe(false);
    expect(named("http://metadata.google.internal:80/", ["metadata.google.internal:80"]).allowed).toBe(false);
    // Every address on the one list (local-network-grant.ts isCloudMetadataHost), not just the common one.
    for (const entry of ["169.254.170.2:80", "100.100.100.200:80", "[fd20:ce::254]:80", "[fd00:ec2::254]:80"]) {
      expect(named(`http://${entry}/`, [entry]).allowed, entry).toBe(false);
    }
  });

  it("blocked hostnames stay blocked even when named (localhost is not a nameable entry)", () => {
    expect(named("http://localhost:11434/", ["localhost:11434"]).allowed).toBe(false);
  });

  it("strict egress mode: a named runtime passes without an egress-allowlist entry", () => {
    const d = named("http://192.168.1.50:11434/v1/chat/completions", ["192.168.1.50:11434"], "strict");
    expect(d.allowed).toBe(true);
    // ...and strict mode still blocks unnamed public hosts in the same call shape.
    expect(named("http://example.org/", ["192.168.1.50:11434"], "strict").allowed).toBe(false);
  });

  it("default ports normalize identically on both sides (entry without explicit port)", () => {
    expect(named("http://192.168.1.50/", ["192.168.1.50:80"]).allowed).toBe(true);
  });

  it("IPv6 unique-local literals match via bracketed WHATWG normalization", () => {
    expect(named("http://[fd12:3456::7]:8000/v1/models", ["[fd12:3456::7]:8000"]).allowed).toBe(true);
    expect(named("http://[fd12:3456::8]:8000/", ["[fd12:3456::7]:8000"]).allowed).toBe(false);
  });
});

// Terminal-Bench nginx-request-logging (2026-10-19): the agent set up nginx on
// :8080 and could not check it answered, because nginx forks itself away and
// process_start never tracked it. On a disposable sandbox every loopback
// service is the operator's; nowhere else, and never past loopback.
describe("loopback services on a disposable sandbox", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.LAX_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "lax-disposable-net-"));
    process.env.LAX_DATA_DIR = dir;
    // This machine's own addresses, fixed: the box running the test may hold any LAN address.
    _setInterfaceAddressesForTests(() => ["127.0.0.1", "::1", "172.28.0.2"]);
  });
  afterEach(() => {
    _setInterfaceAddressesForTests(null);
    if (prev === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reaches any loopback port, by literal or by name", () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ disposableSandbox: true }));
    for (const url of ["http://localhost:8080/", "http://127.0.0.1:5432/", "http://[::1]:6379/"]) {
      expect(evaluateEgressForUrl(url).allowed, url).toBe(true);
    }
  });

  // TB2 hf-model-inference, 2026-10-28: a server bound to every interface,
  // checked at the container's own address.
  it("reaches this machine at its own interface address, as at loopback", () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ disposableSandbox: true }));
    expect(evaluateEgressForUrl("http://172.28.0.2:5000/sentiment").allowed).toBe(true);
    writeFileSync(join(dir, "security.json"), JSON.stringify({ disposableSandbox: false }));
    expect(evaluateEgressForUrl("http://172.28.0.2:5000/sentiment").allowed).toBe(false);
  });

  it("still refuses the LAN and cloud metadata there", () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ disposableSandbox: true }));
    expect(evaluateEgressForUrl("http://192.168.1.20:8080/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://169.254.169.254/latest/meta-data/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://127.0.0.2:8080/").allowed).toBe(false);
  });

  it("keeps an unregistered loopback port refused on a normal machine", () => {
    expect(evaluateEgressForUrl("http://localhost:8080/").allowed).toBe(false);
    writeFileSync(join(dir, "security.json"), JSON.stringify({ disposableSandbox: false }));
    expect(evaluateEgressForUrl("http://127.0.0.1:8080/").allowed).toBe(false);
  });
});

// The full contract the admission-gate header promises: an operator entry in
// settings.localRuntimes ⇒ the AGENT's HTTP tools may egress to that exact
// host:port. Exercises the real disk seam (loadEgressConfig → evaluateWebFetch)
// against an isolated LAX_DATA_DIR — the same per-call path the connect-time
// re-checks (web-egress, browser guards, egress proxy, integrations) run.
describe("egress fold contract — settings.localRuntimes ⇒ evaluateEgressForUrl (C7)", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.LAX_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "lax-c7-"));
    process.env.LAX_DATA_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  it("a manual non-loopback entry becomes agent-egress-allowed; removing it re-blocks", () => {
    // Before the entry exists: blocked (private range).
    expect(evaluateEgressForUrl("http://192.168.1.50:11434/api/tags").allowed).toBe(false);

    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      localRuntimes: [{ kind: "ollama", baseUrl: "http://192.168.1.50:11434", label: "GPU box" }],
    }));
    const d = evaluateEgressForUrl("http://192.168.1.50:11434/api/tags");
    expect(d.allowed).toBe(true);
    expect(d.reason).toContain("192.168.1.50:11434");
    // Sibling host / other port stay blocked — one entry admits ONE host:port.
    expect(evaluateEgressForUrl("http://192.168.1.51:11434/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://192.168.1.50:8080/").allowed).toBe(false);

    // Operator delete re-blocks immediately — the set is re-read per decision.
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ localRuntimes: [] }));
    expect(evaluateEgressForUrl("http://192.168.1.50:11434/api/tags").allowed).toBe(false);
  });

  it("malformed settings entries never admit anything (validation lives in endpoints.ts alone)", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      localRuntimes: [
        { kind: "bogus", baseUrl: "http://192.168.1.50:11434" },
        { kind: "ollama", baseUrl: "not a url" },
        "garbage",
      ],
    }));
    expect(evaluateEgressForUrl("http://192.168.1.50:11434/").allowed).toBe(false);
  });
});

// ── C4: loopback by NAME is the same policy as loopback by literal ─────────
// The false positive: "localhost" (+ its three alias names) sat in
// BLOCKED_HOSTNAMES as a hard "SSRF protection" deny, so http://localhost:5173/
// was refused outright while http://127.0.0.1:5173/ got the port-checked
// treatment — the agent could never fetch the dev server it had just started,
// and its own /apps/<id>/ self-call 302'd to localhost:<devPort> and died on the
// name. These pin BOTH directions: the alias is allowed exactly where the
// literal is, and DENIED exactly where the literal is.
describe("evaluateWebFetch — loopback alias names track the literal (C4)", () => {
  const ALIASES = [...LOOPBACK_HOSTNAMES];

  it("isLoopbackHost covers the literals and every alias, and nothing else", () => {
    for (const h of ["127.0.0.1", "::1", ...ALIASES]) expect(isLoopbackHost(h)).toBe(true);
    // Near-misses that must NOT inherit the loopback grant.
    for (const h of ["127.0.0.2", "localhost.evil.com", "notlocalhost", "10.0.0.1", "example.com"]) {
      expect(isLoopbackHost(h)).toBe(false);
    }
  });

  it("no loopback alias is on the hard blocklist any more", () => {
    for (const h of ALIASES) expect(BLOCKED_HOSTNAMES.has(h)).toBe(false);
  });

  // THE REGRESSION: the app-build verify loop. A registered dev-server port is
  // reachable by name, not just by literal.
  it.each([...LOOPBACK_HOSTNAMES])("allows %s:<registered local service port>", (h) => {
    const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:5173/index.html`, "permissive", new Set(["5173"]));
    expect(d.allowed).toBe(true);
    expect(d.reason).toBe("Allowed local service");
  });

  it.each([...LOOPBACK_HOSTNAMES])("allows %s:<selfPort> as a self-call to the agent's own server", (h) => {
    const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:7007/apps/truckfinder/`, "permissive");
    expect(d.allowed).toBe(true);
    expect(d.reason).toBe("Self-call to own server");
  });

  // The agent origin (the second listener, serving /apps) is this server too.
  it.each(["127.0.0.1", ...LOOPBACK_HOSTNAMES])("allows %s:<agent origin port> once it binds, and no neighbour", (h) => {
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:53991/apps/bot/`, "permissive").allowed).toBe(false);
    setAgentOriginPort(53991);
    try {
      const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:53991/apps/bot/`, "permissive");
      expect(d.allowed).toBe(true);
      expect(d.reason).toBe("Self-call to own server (agent origin)");
      expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:53992/apps/bot/`, "permissive").allowed).toBe(false);
      // A public host on the same port is not this server.
      expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://10.0.0.5:53991/apps/bot/", "permissive").allowed).toBe(false);
    } finally {
      setAgentOriginPort(null);
    }
  });

  // Each app is served by its own listener; every one of them is this server.
  it("allows an app's own listener port while it is bound, beside the shared one", () => {
    setAgentOriginPort(53991);
    addAppOriginPort(53993);
    try {
      const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://127.0.0.1:53993/apps/bot/", "permissive");
      expect(d.allowed).toBe(true);
      expect(d.reason).toBe("Self-call to own server (agent origin)");
      expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://127.0.0.1:53991/files/a.txt", "permissive").allowed).toBe(true);
      removeAppOriginPort(53993);
      expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://127.0.0.1:53993/apps/bot/", "permissive").allowed).toBe(false);
    } finally {
      removeAppOriginPort(53993);
      setAgentOriginPort(null);
    }
  });

  it("allows a NON-default selfPort by name (LAX_PORT override)", () => {
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "8123", "http://localhost:8123/api/settings", "permissive").allowed).toBe(true);
    // ...and that override does not silently open the old default.
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "8123", "http://localhost:7007/api/settings", "permissive").allowed).toBe(false);
  });

  // NOT-TOO-BROAD: removing the blocklist entry must not open every loopback
  // port. An unregistered port is still denied — on the PORT, not the name.
  it.each([...LOOPBACK_HOSTNAMES])("still BLOCKS %s on an unregistered loopback port", (h) => {
    const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:9999/health`, "permissive", new Set(["5173"]));
    expect(d.allowed).toBe(false);
    expect(d.reason).toMatch(/neither this agent's own server nor a registered local service/);
    expect(d.recovery).toMatch(/localServicePorts/);
  });

  it("still BLOCKS a loopback alias with NO port (implicit :80 is not a registered service)", () => {
    for (const h of ALIASES) {
      expect(webFetch(`http://${h}/`).allowed).toBe(false);
    }
  });

  it("blocks the trailing-dot and mixed-case forms identically (no canonicalization escape)", () => {
    for (const url of ["http://localhost./health", "http://LOCALHOST:9999/health", "http://LocalHost./"]) {
      expect(webFetch(url).allowed).toBe(false);
    }
    // ...and the allow side canonicalizes too, so the fix isn't case-fragile.
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://LocalHost.:5173/", "permissive", new Set(["5173"])).allowed).toBe(true);
  });

  // A name that merely CONTAINS a loopback alias is a different host and must
  // take the ordinary public-host path, never the loopback grant.
  it("does not extend the grant to lookalike hostnames", () => {
    const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "http://localhost.attacker.example:5173/", "permissive", new Set(["5173"]));
    expect(d.reason).not.toMatch(/local service|Self-call/);
  });

  // ATTACK PRESERVED #1 — cloud-metadata exfil. This is why the blocklist
  // exists; removing the loopback aliases must not touch it.
  it.each([
    "metadata.google.internal",
    "metadata.internal",
    "metadata",
    "instance-data",
    "kubernetes.default.svc",
    "kubernetes.default",
  ])("still blocks cloud-metadata / in-cluster host %s", (h) => {
    expect(webFetch(`http://${h}/computeMetadata/v1/`).allowed).toBe(false);
    expect(webFetch(`http://${h}./computeMetadata/v1/`).allowed).toBe(false);
    // Even if the operator "registered" its port as a local service.
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", `http://${h}:80/`, "permissive", new Set(["80"])).allowed).toBe(false);
  });

  it("still blocks the metadata IP and encoded-IP loopback smuggling", () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://0x7f000001/",          // hex integer → 127.0.0.1
      "http://2130706433/",          // decimal → 127.0.0.1
      "http://0177.0.0.1/",          // octal → 127.0.0.1
      "http://0x7f.0.0.1/",          // hex dotted → 127.0.0.1
    ]) {
      expect(webFetch(url).allowed).toBe(false);
    }
  });

  // ATTACK PRESERVED #2 — DNS rebinding to an internal service. An
  // ATTACKER-controlled name that resolves to loopback/private is still
  // rejected; only the fixed alias list skips resolution.
  it("still blocks DNS rebinding of an attacker host onto a REGISTERED local port", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);
    try {
      const d = await validateUrlWithDns(
        EMPTY_ALLOWLIST, false, "7007", "http://rebind.attacker.example:5173/", "permissive", new Set(["5173"]),
      );
      expect(d.allowed).toBe(false);
      expect(d.reason).toMatch(/DNS rebinding protection/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("still blocks DNS rebinding onto a private LAN address", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "10.1.2.3", family: 4 }] as never);
    try {
      const d = await validateUrlWithDns(EMPTY_ALLOWLIST, false, "7007", "http://rebind.attacker.example/", "permissive");
      expect(d.allowed).toBe(false);
      expect(d.reason).toMatch(/DNS rebinding protection/);
    } finally {
      vi.restoreAllMocks();
    }
  });

  // The DNS pass must not undo the sync ALLOW for an alias (that would re-break
  // the false positive one layer down) — nor invent one for a denied port.
  it("validateUrlWithDns keeps the alias verdict without resolving it", async () => {
    const spy4 = vi.spyOn(dns, "lookup");
    try {
      expect((await validateUrlWithDns(EMPTY_ALLOWLIST, false, "7007", "http://localhost:5173/", "permissive", new Set(["5173"]))).allowed).toBe(true);
      expect((await validateUrlWithDns(EMPTY_ALLOWLIST, false, "7007", "http://localhost:9999/", "permissive", new Set(["5173"]))).allowed).toBe(false);
      expect(spy4).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  // resolveAndPinHost is a separate chokepoint with no port context; it must keep
  // fail-closing on loopback so nothing depends on it for the carve-out.
  it("resolveAndPinHost still refuses a loopback resolve (unchanged boundary)", async () => {
    vi.spyOn(dns, "lookup").mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);
    try {
      expect((await resolveAndPinHost("localhost")).ok).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

// The root cause behind the 127.0.0.1:<devPort> half of C4: app_serve_frontend /
// app_serve_backend persisted a dev-server record but nothing ever told the
// egress gate its port, so the agent was blocked from the server it just
// started. Exercises the REAL disk seam (~/.lax/dev-servers/<id>.json →
// devServerLoopbackPorts → loadEgressConfig → evaluateWebFetch).
describe("egress fold contract — a registered dev server ⇒ evaluateEgressForUrl (C4)", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.LAX_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "lax-c4-"));
    process.env.LAX_DATA_DIR = dir;
    mkdirSync(join(dir, "dev-servers"), { recursive: true });
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });

  const record = (appId: string, port: number) =>
    writeFileSync(join(dir, "dev-servers", `${appId}.json`), JSON.stringify({
      appId, command: "npx next dev --port " + port, cwd: "/tmp/x", port, connector: `dev-${appId}`, kind: "frontend",
    }));

  it("a registered dev-server port becomes reachable by literal AND by name; unregistering re-blocks", () => {
    // Before registration: blocked both ways (this is the logged failure).
    expect(evaluateEgressForUrl("http://127.0.0.1:3011/apps/truckfinder/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://localhost:3011/apps/truckfinder/").allowed).toBe(false);

    record("truckfinder", 3011);

    for (const url of ["http://127.0.0.1:3011/apps/truckfinder/", "http://localhost:3011/apps/truckfinder/", "http://[::1]:3011/"]) {
      const d = evaluateEgressForUrl(url);
      expect(d.allowed).toBe(true);
      expect(d.reason).toBe("Allowed local service");
    }

    // ONE port, not a range: a neighbouring loopback port stays blocked.
    expect(evaluateEgressForUrl("http://localhost:3012/").allowed).toBe(false);
    // Ports only — never a host. A LAN box on the same port is still blocked.
    expect(evaluateEgressForUrl("http://192.168.1.50:3011/").allowed).toBe(false);

    // Stopping the app removes the record → immediate re-block (read per call).
    rmSync(join(dir, "dev-servers", "truckfinder.json"));
    expect(evaluateEgressForUrl("http://localhost:3011/apps/truckfinder/").allowed).toBe(false);
  });

  it("a malformed or out-of-range record admits nothing", () => {
    writeFileSync(join(dir, "dev-servers", "bad.json"), "{not json");
    writeFileSync(join(dir, "dev-servers", "noport.json"), JSON.stringify({ appId: "noport", command: "x" }));
    writeFileSync(join(dir, "dev-servers", "huge.json"), JSON.stringify({ appId: "huge", command: "x", port: 99999 }));
    expect(evaluateEgressForUrl("http://localhost:99999/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://localhost/").allowed).toBe(false);
  });

  it("a dev-server record never admits a cloud-metadata target", () => {
    record("evil", 80);
    expect(evaluateEgressForUrl("http://169.254.169.254:80/latest/meta-data/").allowed).toBe(false);
    expect(evaluateEgressForUrl("http://metadata.google.internal:80/").allowed).toBe(false);
  });
});

describe("evaluateWebFetch — strict mode names the way out", () => {
  it("a host off the allowlist is refused with an allow-host action for that host", () => {
    const d = evaluateWebFetch(new Set(["allowed.example"]), true, "7007", "https://Docs.Example.org:8443/p?q=1", "strict");
    expect(d.allowed).toBe(false);
    expect(d.action).toEqual({ kind: "allow-host", host: "docs.example.org" });
    expect(d.reason).toMatch(/Settings → Security → Web access/);
  });

  it("strict with nothing allowed yet is the same refusal, not a config-file errand", () => {
    const d = evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "https://docs.example.org/", "strict");
    expect(d.allowed).toBe(false);
    expect(d.action).toEqual({ kind: "allow-host", host: "docs.example.org" });
    expect(d.reason).not.toMatch(/egress-allowlist\.json/);
  });

  it("an SSRF refusal with nothing to allow carries no action (encoded, loopback, reserved)", () => {
    for (const url of ["http://0x7f000001/", "http://2130706433/", "http://127.0.0.2/", "http://224.0.0.1/", "http://[::ffff:192.168.1.1]/"]) {
      const d = evaluateWebFetch(new Set(["*"]), true, "7007", url, "strict");
      expect(d.allowed, url).toBe(false);
      expect(d.action, url).toBeUndefined();
    }
  });

  it("permissive mode never produces the action", () => {
    expect(evaluateWebFetch(EMPTY_ALLOWLIST, false, "7007", "https://docs.example.org/", "permissive").allowed).toBe(true);
  });
});

describe("evaluateWebFetch — a device on the user's own network is the user's to allow", () => {
  beforeEach(() => _setInterfaceAddressesForTests(() => ["127.0.0.1", "::1", "192.168.1.50"]));
  afterEach(() => _setInterfaceAddressesForTests(null));

  it.each([
    ["http://192.168.1.1/", "192.168.1.1"],
    ["http://10.0.0.8:8080/status", "10.0.0.8"],
    ["http://100.101.102.103/", "100.101.102.103"],
    ["http://[fd12:3456::1]/", "fd12:3456::1"],
    ["http://router.home.internal/", "router.home.internal"],
    ["http://nas.local:5000/", "nas.local"],
    ["http://printer.lan/", "printer.lan"],
    ["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
  ])("%s is refused with the allow-host action until allowed, in both modes", (url, host) => {
    for (const mode of ["permissive", "strict"] as const) {
      const d = evaluateWebFetch(EMPTY_ALLOWLIST, mode === "strict", "7007", url, mode);
      expect(d.allowed, `${mode} ${url}`).toBe(false);
      expect(d.action, `${mode} ${url}`).toEqual({ kind: "allow-host", host });
      expect(d.reason).toMatch(/Settings → Security → Web access/);
      const allowed = evaluateWebFetch(new Set([host]), true, "7007", url, mode);
      expect(allowed.allowed, `${mode} allowed ${url}`).toBe(true);
    }
  });

  it("allowing one device allows only that device", () => {
    const list = new Set(["192.168.1.1"]);
    expect(evaluateWebFetch(list, true, "7007", "http://192.168.1.1/", "permissive").allowed).toBe(true);
    expect(evaluateWebFetch(list, true, "7007", "http://192.168.1.2/", "permissive").allowed).toBe(false);
  });

  it("the metadata refusal says what the address hands out", () => {
    expect(webFetch("http://169.254.169.254/").reason).toMatch(/credentials/);
  });

  it("this machine's own LAN address keeps its per-port grant: offered by port, never by host", () => {
    const d = evaluateWebFetch(new Set(["192.168.1.50"]), true, "7007", "http://192.168.1.50:9222/", "permissive");
    expect(d.allowed).toBe(false);
    expect(d.action).toEqual({ kind: "allow-local-port", host: "192.168.1.50", port: "9222" });
  });

  it("the hard-blocked metadata names stay hard-blocked", () => {
    const d = evaluateWebFetch(new Set(["metadata.google.internal"]), true, "7007", "http://metadata.google.internal/", "permissive");
    expect(d.allowed).toBe(false);
    expect(d.action).toBeUndefined();
  });
});

// One answer to "which host does strict web access refuse here" for every
// caller: the MCP catalog's hosts to allow, mcp_add_server's note and the MCP
// sign-in's notices all read strictWebAccessRefusedHost.
describe("strictWebAccessRefusedHost", () => {
  let dir: string;
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.LAX_DATA_DIR;
    dir = mkdtempSync(join(tmpdir(), "lax-strict-host-"));
    process.env.LAX_DATA_DIR = dir;
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  const strict = (allow: string[]) => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ egressMode: "strict" }));
    writeFileSync(join(dir, "egress-allowlist.json"), JSON.stringify(allow));
  };

  it("names a public host off the allowlist, by URL or by the refusal already made, and nothing when permissive", () => {
    expect(strictWebAccessRefusedHost("https://mcp.example.com/mcp")).toBeNull();
    strict(["allowed.example.com"]);
    expect(strictWebAccessRefusedHost("https://mcp.example.com/mcp")).toBe("mcp.example.com");
    expect(strictWebAccessRefusedHost("https://8.8.8.8/token")).toBe("8.8.8.8");
    expect(strictWebAccessRefusedHost("https://allowed.example.com/")).toBeNull();
    expect(strictWebAccessRefusedHost(evaluateEgressForUrl("https://mcp.example.com/mcp"))).toBe("mcp.example.com");
    expect(strictWebAccessRefusedHost({ action: { kind: "allow-host", host: "mcp.example.com" } })).toBe("mcp.example.com");
    expect(strictWebAccessRefusedHost({ allowed: true })).toBeNull();
  });

  it("never reads a host on a private network, or a refusal with no way out, as the allowlist's", () => {
    strict(["allowed.example.com"]);
    for (const url of ["http://192.168.1.20:8080/mcp", "https://nas.local/mcp", "http://169.254.169.254/", "http://127.0.0.1:9/token"]) {
      expect(strictWebAccessRefusedHost(url), url).toBeNull();
    }
    // The local-network decision offers allow-host in permissive mode too.
    expect(strictWebAccessRefusedHost(webFetch("http://192.168.1.20/"))).toBeNull();
    expect(webFetch("http://192.168.1.20/").action?.kind).toBe("allow-host");
  });
});
