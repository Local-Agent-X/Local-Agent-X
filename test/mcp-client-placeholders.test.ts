/**
 * Unit tests for MCP config placeholder expansion.
 *
 * Pins three behaviors that gate Phase 1 of the "MCP first-class" plan:
 *
 *   1. `${HOME}` / `${USERPROFILE}` / `~/` resolve to the real home dir at
 *      LOAD time. A single synced ~/.lax/mcp.json works on every machine
 *      without per-host forks (the original failure: a hardcoded
 *      C:\Users\alice\Documents path that worked on the home machine and
 *      ENOENT'd on every other one).
 *
 *   2. `${secret:NAME}` resolves from the encrypted vault. Missing secrets
 *      surface in the `missing` list so callers can SKIP starting a server
 *      whose required token isn't available, instead of spawning it with an
 *      empty/placeholder value.
 *
 *   3. The expander is intentionally narrow: bare `$VAR`, `$(cmd)`, and
 *      backticks pass through unchanged. A tampered config can't smuggle
 *      shell substitution into a spawned MCP server's command line.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { homedir } from "node:os";

describe("expandPlaceholders — portable home + secret resolution", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("expands ${HOME} to the OS home directory", async () => {
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    const r = expandPlaceholders("${HOME}/Documents");
    expect(r.value).toBe(`${homedir()}/Documents`);
    expect(r.missing).toEqual([]);
  });

  it("expands the leading `~/` shorthand", async () => {
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    const r = expandPlaceholders("~/projects/foo");
    expect(r.value).toBe(`${homedir()}/projects/foo`);
  });

  it("expands ${USERPROFILE} on Windows-style configs", async () => {
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    // USERPROFILE may be unset on Linux test runners — the helper falls
    // back to homedir() so the result is always a usable path.
    const r = expandPlaceholders("${USERPROFILE}\\Documents");
    expect(r.value.endsWith("\\Documents")).toBe(true);
    expect(r.value.length).toBeGreaterThan("\\Documents".length);
  });

  it("returns missing-secret list when ${secret:NAME} can't be resolved", async () => {
    // No vault configured in test env → secret lookup returns undefined.
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    const r = expandPlaceholders("${secret:NONEXISTENT_TOKEN}");
    expect(r.missing).toContain("NONEXISTENT_TOKEN");
    // Original placeholder preserved in the value so log output surfaces
    // the unresolved name (instead of silently injecting an empty string
    // that an MCP server might accept and then misbehave on).
    expect(r.value).toContain("${secret:NONEXISTENT_TOKEN}");
  });

  it("does NOT expand bare $VAR or $(cmd) — only the explicit ${...} forms", async () => {
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    // These are the shell-injection vectors the narrow expander rejects.
    const cases = [
      "$HOME/Documents",        // bare $VAR — left alone
      "$(rm -rf /)",            // command substitution — passes through verbatim
      "`whoami`",               // backticks — pass through
      "${unknown_form:abc}",    // unknown placeholder — left intact
    ];
    for (const input of cases) {
      const r = expandPlaceholders(input);
      expect(r.value).toBe(input);
      expect(r.missing).toEqual([]);
    }
  });

  it("multiple placeholders expand independently in one string", async () => {
    const { expandPlaceholders } = await import("../src/mcp-client/index.js");
    const r = expandPlaceholders("${HOME}/cache/${secret:MISSING}/data");
    expect(r.value.startsWith(`${homedir()}/cache/`)).toBe(true);
    expect(r.value.endsWith("/data")).toBe(true);
    expect(r.missing).toEqual(["MISSING"]);
  });
});

describe("expandPlaceholders — secret resolution via the injected lookup", () => {
  it("resolves ${secret:NAME} when the lookup returns a value", async () => {
    const { expandPlaceholders, setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup((name) => (name === "GITHUB_TOKEN" ? "ghp_test_value" : undefined));
    try {
      const r = expandPlaceholders("${secret:GITHUB_TOKEN}");
      expect(r.value).toBe("ghp_test_value");
      expect(r.missing).toEqual([]);
    } finally {
      setSecretLookup(null);
    }
  });

  it("returns missing list when the lookup yields undefined", async () => {
    const { expandPlaceholders, setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup(() => undefined);
    try {
      const r = expandPlaceholders("${secret:GITHUB_TOKEN}");
      expect(r.missing).toEqual(["GITHUB_TOKEN"]);
      // Original placeholder preserved so logs surface the unresolved name.
      expect(r.value).toBe("${secret:GITHUB_TOKEN}");
    } finally {
      setSecretLookup(null);
    }
  });

  it("supports multiple ${secret:NAME} placeholders, partially resolving", async () => {
    const { expandPlaceholders, setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup((name) => (name === "PRESENT" ? "yes" : undefined));
    try {
      const r = expandPlaceholders("--token=${secret:PRESENT} --db=${secret:ABSENT}");
      expect(r.value).toBe("--token=yes --db=${secret:ABSENT}");
      expect(r.missing).toEqual(["ABSENT"]);
      expect(r.resolved).toEqual(["PRESENT"]);
    } finally {
      setSecretLookup(null);
    }
  });
});

describe("expandPlaceholdersDeep — secret provenance for the env credential strip", () => {
  it("reports env keys whose value resolved a vault secret, not raw or non-secret keys", async () => {
    const { expandPlaceholdersDeep } = await import("../src/mcp-client/placeholders.js");
    const { setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup((name) => (name === "GITHUB_TOKEN" ? "ghp_real" : undefined));
    try {
      const r = expandPlaceholdersDeep({
        command: "npx",
        args: ["-y", "server"],
        env: {
          GITHUB_PERSONAL_ACCESS_TOKEN: "${secret:GITHUB_TOKEN}",  // vault-sourced
          RAW_TOKEN: "ghp_inlined_literal",                        // raw inline
          REGION: "us-east-1",                                     // plain config
        },
      });
      expect(r.secretEnvKeys).toEqual(["GITHUB_PERSONAL_ACCESS_TOKEN"]);
      expect(r.config.env!.GITHUB_PERSONAL_ACCESS_TOKEN).toBe("ghp_real");
      expect(r.missing).toEqual([]);
    } finally {
      setSecretLookup(null);
    }
  });
});

describe("expandPlaceholdersDeep — a remote entry's headers", () => {
  it("expands ${secret:NAME} in headers, reports the missing ones, and leaves the url as written", async () => {
    const { expandPlaceholdersDeep } = await import("../src/mcp-client/placeholders.js");
    const { setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup((name) => (name === "DOCS_TOKEN" ? "tok_real" : undefined));
    try {
      const r = expandPlaceholdersDeep({
        url: "https://mcp.example.com/${secret:DOCS_TOKEN}",
        headers: { Authorization: "Bearer ${secret:DOCS_TOKEN}", "X-Team": "${secret:TEAM_ID}", Accept: "text/event-stream" },
        origin: "operator",
      });
      expect(r.config.headers).toEqual({ Authorization: "Bearer tok_real", "X-Team": "${secret:TEAM_ID}", Accept: "text/event-stream" });
      expect(r.config.url).toBe("https://mcp.example.com/${secret:DOCS_TOKEN}");
      expect(r.config.origin).toBe("operator");
      expect(r.missing).toEqual(["TEAM_ID"]);
      expect(r.secretEnvKeys).toEqual([]);
    } finally {
      setSecretLookup(null);
    }
  });
});

describe("expandPlaceholdersDeep — a remote header expands secrets only", () => {
  // Home paths name this machine's user and folders; a remote server elsewhere has no use for them.
  it("leaves ${HOME}, ${USERPROFILE} and ~/ as written in a remote header, while a stdio env still expands them", async () => {
    const { homedir } = await import("node:os");
    const { expandPlaceholdersDeep } = await import("../src/mcp-client/placeholders.js");
    const { setSecretLookup } = await import("../src/mcp-client/index.js");
    setSecretLookup((name) => (name === "DOCS_TOKEN" ? "tok_real" : undefined));
    try {
      const headers = { "X-Home": "${HOME}/notes", "X-Profile": "${USERPROFILE}", "X-Tilde": "~/secrets", Authorization: "Bearer ${secret:DOCS_TOKEN}" };
      const remote = expandPlaceholdersDeep({ url: "https://mcp.example.com/mcp", headers });
      expect(remote.config.headers).toEqual({ ...headers, Authorization: "Bearer tok_real" });
      expect(JSON.stringify(remote.config.headers)).not.toContain(homedir());
      const local = expandPlaceholdersDeep({ command: "node", env: { HOME_DIR: "${HOME}/notes" } });
      expect(local.config.env?.HOME_DIR).toBe(`${homedir()}/notes`);
    } finally {
      setSecretLookup(null);
    }
  });
});
