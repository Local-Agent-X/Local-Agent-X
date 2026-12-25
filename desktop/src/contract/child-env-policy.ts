// GENERATED from src/desktop-contract/child-env-policy.ts by scripts/check-desktop-contract.mjs --sync. Do not edit.
// What a child process may inherit from the environment of the server or the
// desktop app: the shared credential-deny tables, the plain allowlist, and the
// environment of a build tool. In the contract because both sides run npm on
// the install: the server for an update, the desktop at every launch.
//
// Consumers: `src/mcp-client/child-env.ts` (external MCP servers; default-deny),
// `src/anthropic-client/mcp-config.ts` (warm-pool bridge spawn; trusted code,
// defense-in-depth), `src/self-edit/child-env.ts` (the self_edit coding CLI
// and its trial server), `src/git-safety.ts` (every git the app runs), and
// every npm the update, the self_edit gates and the desktop's reconcile run
// (buildToolchainEnv below). One place, so the strip passes cannot drift.
//
// Names are uppercase-canonical and matched whatever their case.

export const DENY_PREFIXES: readonly string[] = [
  "ANTHROPIC_", "OPENAI_", "AWS_", "GOOGLE_", "AZURE_", "GCP_",
  "STRIPE_", "TWILIO_", "SENDGRID_", "MAILGUN_",
  "LAX_AUTH_", "LAX_MCP_TOKEN",
];

export const DENY_SUBSTRINGS: readonly string[] = [
  "_KEY", "_SECRET", "_TOKEN", "_PASSWORD", "_PASSWD",
  "_CREDENTIAL", "_PRIVATE", "_API_KEY",
];

export const DENY_EXACT: readonly string[] = [
  "GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "HF_TOKEN",
  "DATABASE_URL", "DB_PASSWORD",
];

// Vars a spawned child legitimately needs for binary resolution / shell /
// locale / temp / home — none of which carry credentials. A default-deny
// child env is built by passing ONLY these through from process.env (plus
// any explicit per-consumer grants), then running the deny tables above as
// a final strip. Used by buildMcpChildEnv (mcp-client/child-env.ts),
// buildSelfEditChildEnv (self-edit/child-env.ts) and buildToolchainEnv below.
export const ENV_ALLOWLIST: readonly string[] = [
  // Binary resolution
  "PATH", "PATHEXT",
  // Home dir
  "HOME", "USERPROFILE",
  // Windows shell + system paths
  "SYSTEMROOT", "WINDIR", "COMSPEC",
  // NoDefaultCurrentDirectoryInExePath, which the server sets at boot: a
  // cmd.exe reads it from its own env, and without it searches its cwd (the
  // worktree or project it was started in) for a bare program name first.
  "NODEFAULTCURRENTDIRECTORYINEXEPATH",
  // Windows user dirs
  "APPDATA", "LOCALAPPDATA",
  // Temp dirs
  "TMPDIR", "TEMP", "TMP",
  // Locale
  "LANG", "LC_ALL", "LC_CTYPE",
  // POSIX shell discovery
  "SHELL",
  // Unix identity
  "USER", "LOGNAME",
  // Linux XDG dirs
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
  // Node module resolution
  "NODE_PATH",
];

/**
 * Match `key` against the shared credential-deny tables.
 *
 * `exemptCredentialKeys` lets a trusted-code caller (warm-pool bridge env
 * builder in src/anthropic-client/mcp-config.ts) bypass the deny for
 * specific keys it legitimately needs to pass through — currently
 * `LAX_MCP_TOKEN`, which the bridge needs to authenticate back to LAX but
 * which the external-MCP path must still strip. Pass keys in their
 * canonical (uppercase) form; the comparison is case-insensitive.
 */
export function isCredentialKey(key: string, exemptCredentialKeys?: ReadonlySet<string>): boolean {
  const upper = key.toUpperCase();
  if (exemptCredentialKeys && exemptCredentialKeys.has(upper)) return false;
  if (DENY_EXACT.includes(upper)) return true;
  for (const prefix of DENY_PREFIXES) {
    if (upper.startsWith(prefix)) return true;
  }
  for (const sub of DENY_SUBSTRINGS) {
    if (upper.includes(sub)) return true;
  }
  return false;
}

// What npm, node-gyp and the compilers under them read beyond ENV_ALLOWLIST:
// the way out to the registry, where Windows keeps its programs, and which
// toolchain to build with. Not for a child whose code an agent wrote and that
// needs only a shell; those keep the shorter list.
const TOOLCHAIN_ENV: readonly string[] = [
  // Reaching the registry through a proxy or a company certificate. A proxy
  // address can hold its own login, and there is no way through it without.
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NIX_SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE",
  "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_OPTIONS",
  // Windows: program folders, profile, machine facts
  "SYSTEMDRIVE", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA", "ALLUSERSPROFILE", "PUBLIC",
  "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "PSMODULEPATH", "DRIVERDATA",
  "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_ARCHITEW6432", "PROCESSOR_IDENTIFIER",
  // Native builds: Visual Studio, Xcode, cc, Python
  "VCINSTALLDIR", "VSINSTALLDIR", "VCTOOLSINSTALLDIR", "WINDOWSSDKDIR", "WINDOWSSDKVERSION", "INCLUDE", "LIB", "LIBPATH",
  "GYP_MSVS_VERSION", "GYP_MSVS_OVERRIDE_PATH", "GYP_DEFINES", "PYTHON", "NODE_GYP_FORCE_PYTHON",
  "SDKROOT", "DEVELOPER_DIR", "MACOSX_DEPLOYMENT_TARGET",
  "CC", "CXX", "AR", "CFLAGS", "CXXFLAGS", "CPPFLAGS", "LDFLAGS", "MAKEFLAGS", "PKG_CONFIG_PATH", "LD_LIBRARY_PATH",
  // Node version managers, whose `node` and `npm` are shims that read these
  "NVM_DIR", "NVM_HOME", "NVM_SYMLINK", "NVM_BIN", "FNM_DIR", "FNM_MULTISHELL_PATH", "VOLTA_HOME", "ASDF_DIR", "ASDF_DATA_DIR", "MISE_DATA_DIR", "N_PREFIX", "HOMEBREW_PREFIX",
  // Electron's download and its mirrors
  "ELECTRON_MIRROR", "ELECTRON_CUSTOM_DIR", "ELECTRON_CUSTOM_FILENAME", "ELECTRON_CACHE", "ELECTRON_GET_USE_PROXY", "ELECTRON_BUILDER_CACHE", "ELECTRON_BUILDER_BINARIES_MIRROR",
  // Locale, clock, output
  "LANGUAGE", "LC_MESSAGES", "TZ", "TERM", "CI", "NO_COLOR",
];

/** npm's own settings, given as `npm_config_<name>`: the registry, the proxy,
 *  the certificate file and where its config files are, but no login. */
function isPlainNpmSetting(upper: string): boolean {
  if (!upper.startsWith("NPM_CONFIG_")) return false;
  const name = upper.slice("NPM_CONFIG_".length);
  return !/AUTH|PASSW|SECRET|TOKEN|USERNAME|EMAIL|(?:^|_)OTP$|(?:^|[:_])(?:CERT|KEY|CERTFILE|KEYFILE)$/.test(name);
}

/** The entries of `base` whose uppercase name `allowed` accepts, less every
 *  credential. Names keep their case: POSIX tools read `http_proxy`. */
export function pickChildEnv(base: NodeJS.ProcessEnv, allowed: (upper: string) => boolean): NodeJS.ProcessEnv {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (!value || !allowed(upper) || isCredentialKey(upper)) continue;
    // Windows spells it `Path`, and callers prepend to `PATH`: never both.
    out[process.platform === "win32" && upper === "PATH" ? "PATH" : name] = value;
  }
  return out;
}

const TOOLCHAIN_NAMES: ReadonlySet<string> = new Set([...ENV_ALLOWLIST, ...TOOLCHAIN_ENV]);

/** Whether a build tool may inherit the variable (uppercase name). */
export function isToolchainEnv(upper: string): boolean {
  return TOOLCHAIN_NAMES.has(upper) || isPlainNpmSetting(upper);
}

/**
 * The environment of an npm install, rebuild or build: all it needs to find
 * its programs, reach the registry and compile, and none of the credentials
 * the app holds. An install runs scripts of every package it installs, and a
 * build runs the tree's own.
 */
export function buildToolchainEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return pickChildEnv(base, isToolchainEnv);
}
