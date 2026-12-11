// Banned patterns live here as one-line rules. Each message names the fix.
// A new rule with existing violations: record them with
// `npx eslint src --suppress-rule <rule>` (eslint-suppressions.json), so only
// new ones fail; `--prune-suppressions` drops entries once fixed.
import { readFileSync } from "node:fs";
import tseslint from "typescript-eslint";

// Files allowed to touch the network directly are the ones registered, with
// their reason, in the registry test. It stays the single list.
const NETWORK_REGISTRY = "src/net/network-primitive-registry.test.ts";
const registeredNetworkFiles = [...readFileSync(NETWORK_REGISTRY, "utf8").matchAll(/\bfile: "(src\/[^"]+)"/g)].map((m) => m[1]);

const EGRESS_FIX = "route agent-reachable traffic through canonicalFetch (src/tools/web-egress.ts) so the egress judge sees it; if this file must dial or listen itself, register it with why in " + NETWORK_REGISTRY;

const SOCKET_NEUTRAL = [
  "STATUS_CODES", "METHODS", "IncomingMessage", "ServerResponse", "OutgoingMessage",
  "validateHeaderName", "validateHeaderValue", "maxHeaderSize", "constants",
  "isIP", "isIPv4", "isIPv6", "BlockList", "SocketAddress",
  "rootCertificates", "getCiphers", "checkServerIdentity", "createSecureContext",
  "DEFAULT_MIN_VERSION", "DEFAULT_MAX_VERSION", "DEFAULT_CIPHERS", "DEFAULT_ECDH_CURVE",
];

const banModule = (name, allowImportNames) => ({
  name,
  allowTypeImports: true,
  ...(allowImportNames ? { allowImportNames } : {}),
  message: `"${name}" opens network traffic outside the egress boundary: ${EGRESS_FIX}.`,
});

const networkModules = [
  ...["http", "https", "net", "tls", "http2"].flatMap((m) => [banModule(m, SOCKET_NEUTRAL), banModule(`node:${m}`, SOCKET_NEUTRAL)]),
  banModule("dgram"), banModule("node:dgram"),
  banModule("undici", ["Headers", "FormData", "File", "Blob", "errors"]),
  banModule("ws", ["CONNECTING", "OPEN", "CLOSING", "CLOSED", "RawData"]),
  ...["nodemailer", "imapflow", "openai", "@whiskeysockets/baileys", "msedge-tts", "werift", "kokoro-js"].map((m) => banModule(m)),
  banModule("playwright", ["errors", "devices", "selectors"]),
];

const banRequire = {
  name: "require",
  message: "require is undefined at runtime in this ESM project (a surrounding catch turns the ReferenceError into a silent failure): use a top-level import, or `const require = createRequire(import.meta.url)` from node:module for an optional native module.",
};

const networkGlobal = (name) => ({ name, message: `the global ${name} skips the egress judge: ${EGRESS_FIX}.` });

export default [
  { ignores: ["src/broker-transport/vendor/**", "src/app-scaffold/kit/**", "**/*.generated.*", "**/*.d.ts"] },
  {
    files: ["src/**/*.ts"],
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: { parser: tseslint.parser, sourceType: "module", ecmaVersion: "latest" },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "no-restricted-globals": ["error", banRequire],
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/**/*.test.ts", "src/**/*.test-helper.ts", ...registeredNetworkFiles],
    rules: {
      "no-restricted-globals": ["error", banRequire, networkGlobal("fetch"), networkGlobal("WebSocket"), networkGlobal("EventSource")],
      "@typescript-eslint/no-restricted-imports": ["error", { paths: networkModules }],
    },
  },
];
