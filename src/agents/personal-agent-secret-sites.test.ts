// Every place a stored credential leaves the vault for a call, and how the
// personal-agent rule holds there: a personal agent uses only the credentials
// of the connectors switched on for it (agents/personal-connectors.ts).
//
// The scan finds every non-test file under src/ that runs the secret
// destination ladder, hands a secret to a command, or reads the mail
// credentials. A new one fails here until it is entered with how the rule
// holds: it asks the check itself, it sits behind a file that does, it is a
// tool a personal agent holds only with its connector on, or no personal agent
// can reach it (and why).
import { readFileSync } from "node:fs";
import fg from "fast-glob";
import { describe, expect, it } from "vitest";

type How =
  /** Calls boundAgentSecretRefusal itself, before the credential is used. */
  | "asks"
  /** Reaches the credential only through a file that asks. */
  | "behind"
  /** A tool: a personal agent's chat holds it only with its connector switched on. */
  | "tool"
  /** Not reachable from a personal agent's session. */
  | "outside";

const SITES: Record<string, { how: How; why: string }> = {
  "src/secret-destination-gate.ts": { how: "asks", why: "the shared ask for http_request, connector_create and email_setup: refused before the ladder" },
  "src/tool-execution/secret-env-approval.ts": { how: "asks", why: "secret_env on bash and the process tools: refused before the card" },
  "src/tools/http-request.ts": { how: "behind", why: "binds its secrets through gateSecretDestinations; its own ladder call re-checks a redirect target after that passed" },
  "src/tools/shell-secret-env.ts": { how: "behind", why: "resolves secret_env values for a call secretEnvGate already let through" },
  "src/tools/shell-tool.ts": { how: "behind", why: "bash: its secret_env passed secretEnvGate" },
  "src/tools/process-tools-defs.ts": { how: "behind", why: "process_start / process_restart: their secret_env passed secretEnvGate" },
  "src/tools/kept-process-boot.ts": { how: "behind", why: "starts a kept program again at launch with the secret_env names its process_start call kept, which passed secretEnvGate on that call; it reads no other name" },
  "src/tools/email-config.ts": { how: "behind", why: "the mail credentials' one reader, reached from an agent only through the mail tools below" },
  "src/tools/email-send-tool.ts": { how: "tool", why: "a mail tool: held only with the email connector on" },
  // Every mail tool reaches its mailbox's credentials through this one file.
  "src/tools/email-mailbox-choice.ts": { how: "asks", why: "which mailbox a mail tool's call uses: a mailbox switched on for the agent, and its password then asked of the vault rule" },
  "src/tools/email-repeat-check.ts": { how: "behind", why: "the repeat-send check inside email_send, which is a mail tool" },
  "src/mcp-client/placeholders.ts": { how: "tool", why: "a remote MCP server's headers, resolved at each send and only for destinations the user approved; a personal agent holds a server's tools only with its mcp:<server> connector on" },
  // Every personal agent holds the browser. It does not hold the fill tool
  // (personal-browser.test.ts pins that), and the fill asks the check anyway.
  "src/browser/secret-fill.ts": { how: "asks", why: "the browser's credential fill: refused before the secret is looked up" },
  "src/cron/secret-plan-card.ts": { how: "outside", why: "the card for a scheduled job's key plan, raised in the chat that schedules a mission; a personal agent holds no scheduling tool" },
  "src/agents/job-trigger-checks.ts": { how: "outside", why: "a job's mail trigger, run by the trigger pass in no session; it reads only a mailbox the agent's job is switched on to read (job-triggers.ts passes connectorsFor), and hands the run the mail as outside content" },
  "src/server/background-jobs/mail-watch-mail.ts": { how: "outside", why: "the mail watch background job, which runs for the user and not in any agent's session" },
  "src/routes/bridges/integrations.ts": { how: "outside", why: "the Settings routes: the user's own connection test and install" },
  "src/integrations/connection-check.ts": { how: "outside", why: "the Settings Test button's check of a connected service, called only by the route above" },
  "src/routes/bridges/mailboxes.ts": { how: "outside", why: "the Settings routes for the user's mailboxes, refused in an agent's role" },
  "src/routes/connector-proxy.ts": { how: "outside", why: "an app's connector proxy, which serves a built app's page and has no chat session" },
  "src/integrations/builtins/email.ts": { how: "outside", why: "the email integration's declaration and its connection test, run from Settings" },
};

const USES_A_STORED_CREDENTIAL = /\.destinationDecision\(|resolveSecretEnv\(|getSmtpConfig\(|getImapConfig\(|secretEnvOf\(/;

function sites(): string[] {
  return fg.sync(["src/**/*.ts"], { ignore: ["**/*.test.ts", "**/*.test-helper.ts", "**/vendor/**"] })
    .filter((file) => USES_A_STORED_CREDENTIAL.test(readFileSync(file, "utf8")))
    .map((file) => file.replace(/\\/g, "/"))
    .sort();
}

describe("where a stored credential leaves for a call", () => {
  const found = sites();

  it("every such file is entered with how the personal-agent rule holds there", () => {
    const unentered = found.filter((file) => !(file in SITES));
    expect(unentered, "enter each in SITES: does it ask boundAgentSecretRefusal, sit behind a file that does, or why can no personal agent reach it?").toEqual([]);
  });

  it("no entry is stale", () => {
    expect(Object.keys(SITES).filter((file) => !found.includes(file))).toEqual([]);
  });

  it("a file entered as asking the check does call it", () => {
    for (const [file, { how }] of Object.entries(SITES)) {
      if (how === "asks") expect(readFileSync(file, "utf8"), file).toContain("boundAgentSecretRefusal(");
    }
  });

  // The same sites keep the app's own names (an MCP server's sign-in) from every agent, personal or not.
  it("a file that asks the check, and an MCP server's secret references, also refuse the app's own names", () => {
    const refusing = [...Object.entries(SITES).filter(([, { how }]) => how === "asks").map(([file]) => file), "src/mcp-client/placeholders.ts"];
    for (const file of refusing) expect(readFileSync(file, "utf8"), file).toMatch(/appHeldSecretRefusal\(|isAppHeldSecretName\(/);
  });

  it("every entry says why", () => {
    for (const [file, { why }] of Object.entries(SITES)) expect(why.length, file).toBeGreaterThan(20);
  });
});
