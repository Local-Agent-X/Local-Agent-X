/**
 * What an npm install, a rebuild and a build inherit (buildToolchainEnv), and
 * what the app's own git does (gitChildEnv, built from the same list).
 */
import { describe, expect, it } from "vitest";

import { gitChildEnv } from "../git-safety.js";
import { buildToolchainEnv } from "./child-env-policy.js";

const CREDENTIALS = {
  ANTHROPIC_API_KEY: "x", OPENAI_API_KEY: "x", GITHUB_TOKEN: "x", AWS_SECRET_ACCESS_KEY: "x", LAX_AUTH_TOKEN: "x",
  DATABASE_URL: "x", SOME_VENDOR_SECRET: "x", XAI_API_KEY: "x", CLAUDE_CODE_OAUTH_TOKEN: "x",
};
/** Not credential-shaped by name, and nothing a build tool reads: left out all the same. */
const UNKNOWN = { MY_APP_LOGIN: "x", SESSION_COOKIE: "x" };

const NEEDED: Record<string, Record<string, string>> = {
  windows: {
    PATHEXT: ".COM;.EXE;.CMD", SystemRoot: "C:\\Windows", windir: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe",
    SystemDrive: "C:", USERPROFILE: "C:\\Users\\u", APPDATA: "C:\\Users\\u\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
    TEMP: "C:\\T", TMP: "C:\\T", ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", ProgramData: "C:\\ProgramData",
    HOMEDRIVE: "C:", HOMEPATH: "\\Users\\u", PROCESSOR_ARCHITECTURE: "AMD64", NUMBER_OF_PROCESSORS: "8",
  },
  posix: {
    PATH: "/usr/bin:/bin", HOME: "/home/u", TMPDIR: "/tmp", SHELL: "/bin/sh", LANG: "en_US.UTF-8", USER: "u",
    XDG_CONFIG_HOME: "/home/u/.config", DEVELOPER_DIR: "/Applications/Xcode.app", NVM_DIR: "/home/u/.nvm",
  },
  "proxy, certificates and registry": {
    HTTPS_PROXY: "http://p:1", http_proxy: "http://p:1", NO_PROXY: "localhost", ALL_PROXY: "socks5://p:1",
    NODE_EXTRA_CA_CERTS: "/ca.pem", SSL_CERT_FILE: "/ca.pem", SSL_CERT_DIR: "/certs",
    npm_config_registry: "https://r.invalid/", NPM_CONFIG_PROXY: "http://p:1", npm_config_https_proxy: "http://p:1",
    npm_config_noproxy: "localhost", npm_config_cafile: "/ca.pem", npm_config_strict_ssl: "true", npm_config_cache: "/c",
    npm_config_userconfig: "/home/u/.npmrc", npm_config_electron_mirror: "https://m.invalid/", ELECTRON_MIRROR: "https://m.invalid/",
    "npm_config_@acme:registry": "https://r.invalid/acme/",
  },
};

describe.each([["npm and builds", buildToolchainEnv], ["git", gitChildEnv]] as const)("the environment of %s", (_who, build) => {
  it.each(Object.entries(NEEDED))("keeps what it needs: %s", (_name, vars) => {
    expect(build({ ...vars, ...CREDENTIALS, ...UNKNOWN })).toEqual(vars);
  });

  it("takes an npm setting that holds a login for a credential", () => {
    expect(build({
      "npm_config_//registry.npmjs.org/:_authToken": "x", npm_config__auth: "x", npm_config__password: "x",
      npm_config_otp: "x", npm_config_key: "x", npm_config_cert: "x", NPM_TOKEN: "x", NODE_AUTH_TOKEN: "x",
    })).toEqual({});
  });

  it.skipIf(process.platform !== "win32")("names PATH one way, so a caller that sets it replaces it", () => {
    expect({ ...build({ Path: "C:\\old" }), PATH: "C:\\new" }).toEqual({ PATH: "C:\\new" });
  });
});

describe("the environment of git", () => {
  it("keeps how git reaches a remote and its own settings, but no config handed over in the environment", () => {
    const reach = {
      SSH_AUTH_SOCK: "/s", GIT_SSH_COMMAND: "ssh -i k", GIT_ASKPASS: "/a", GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/g",
      GIT_AUTHOR_NAME: "n", GIT_COMMITTER_EMAIL: "e@e", GIT_SSL_CAINFO: "/ca.pem", DBUS_SESSION_BUS_ADDRESS: "unix:x",
    };
    const handedOver = {
      GIT_CONFIG_PARAMETERS: "'http.extraheader=AUTHORIZATION: x'", GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: "AUTHORIZATION: x",
    };
    expect(gitChildEnv({ ...reach, ...handedOver, ...CREDENTIALS, GIT_TOKEN: "x" })).toEqual(reach);
    expect(buildToolchainEnv(reach)).toEqual({});
  });
});
