// Text with no credential in it, written for the corpus test after the classes
// of false match a census of 9,660 real files found (2026-12-25). Only the
// shapes are the census's: every line here is made up. Nothing key-shaped is
// spelled out, so a filler or an example key is put together from parts.

const x = (n: number) => "x".repeat(n);

export const CREDENTIAL_FREE: Readonly<Record<string, readonly string[]>> = {
  "types and names under a label": [
    "credential: CredentialResolution }", "function open(token: AbortController): void", "let secret: SecretLookup;", "credentials: ReadonlyArray<string>,", "const COOKIE: Record<Side, string> = {};",
    "apiKey: config.apiKey!,", "const apiKey = account?.credential ?? \"\";", "this.token = env.BROKER_TOKEN?.trim();", "const secret = secretField?.value.trim();", "secret=client_secret,", "return login(token=access_token)",
    "authToken = authTokenEnv;", "token::make_session_token(handle.raw())?", "use win::Security::Authorization::{SetInfo, GetInfo};", "const token = (message.params as Progress).progressToken;", "const PUSH_TOKEN = /^(Expo|Native)Token\\[[A-Za-z0-9_-]+\\]$/;",
    "const token = await getAccessToken();", "password: z.string().min(12).max(72)", "token: process.env.DEPLOY_TOKEN_STAGING", "nextPageToken: CAUQAAxyz12345678", "{token:t}=e;switch(n){case 1:",
  ],
  "templates, stand-ins and references": [
    "TOKEN=<your-token-here>", "password={{resolve:secretsmanager:prod/shop:SecretString:password}}", "\"Authorization\": \"Bearer ${secret:GITHUB_TOKEN}\"", "text.replace(/\\$\\{secret:([A-Z0-9_]+)\\}/g, resolve)", "const token = `job-${id}`;",
    "API_KEY=demo-api-key", "api_key: \"your_secret_key_here\"", "token: ${{ secrets.NPM_PUBLISH_TOKEN }}", "password=$${DB_PASSWORD_ENV}", "PASSWORD=%DB_PASSWORD%", "secret:<SecretName>-<SixRandomCharacters>",
    `ghp_${x(36)}`, `gho_${x(36)}`, `sk-ant-api03-${x(40)}`, `sk-${x(48)}`, `AIza${x(35)}`, `sk_live_${x(24)}`, `npm_${x(36)}`, `glpat-${x(20)}`, `gsk_${x(52)}`, `hf_${x(34)}`, `AKIA${"X".repeat(16)}`, `xoxb-${x(12)}-${x(12)}-${x(24)}`,
    `the example id AWS prints, AKIA${"IOSFODNN7"}EXAMPLE`,
  ],
  "addresses": [
    "postgres://localhost:5432/shop_dev", "redis://127.0.0.1:6379/0", "mongodb://h1:27017,h2:27017/db?replicaSet=rs0", "postgres://user:password@localhost:5432/mydb", "redis://user:pass@localhost:6379", "https://username:password@host.example/path",
    "postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}/shop", "https://<user>:<token>@github.com/o/r.git", "http://$PROXY_USER:$PROXY_PASS@proxy.example:8080", "http://127.0.0.1:4321@evil.example", "http://localhost:80@evil.example/x",
    "ssh://git@github.com:22/o/r", "https://example.com:8080/a@b", "[![cov](https://cov.example/b.svg?token=aB3xK9mQ7z)](https://cov.example/gh/o/r)", "https://api.example.com/v2/items?page_token=2&limit=50",
  ],
  "names of files, functions and settings": [
    "vercel_dashboard_settings_page.tsx", "vercel_project_production_url", "vercel_preview-deployments-2026", "vercel_blob_rw_token_not_configured_yet", "vca_token_exchange_helper", "github_pat_rotation_instructions_v2", "github_pat_fine_grained_permissions_guide",
    "npm_config_userconfig_path_override_for_ci", "npm_lifecycle_event", "npm_installAllWorkspaceDependenciesInParallelNow", "sk-supplement-formula-2026", "sk-learn-pipeline-tutorial-for-beginners", "docs/sk-proj-Migration-Guide-For-Version-2-And-Later-Releases.md",
    "git checkout task-proj-Phase2-Settings-Page-Redesign-For-Mobile-App", "disk-admin-Tool-v2_Windows-Server-2025-Partition-Manager-Setup.exe", "xai-grok-code-fast-1-0825", "hf_hub_download_with_retries_and_backoff", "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",
    "gsk_settings_page_for_streaming_responses", "rk_test_framebuffer()", "fork_test_configuration", "whsec_ConfigurationForStripeWebhookSecret2026", "ASIAPACIFICLOGISTICS", "sbp_access_token_env_name", "lin_api_key_rotation_docs", "ck_editor_toolbar_configuration_defaults",
    "MinecraftServerConfigurationLoader.config.loadDefaultConfigurationFromDisk", "NetworkConnectionStateManager.states.reconnectingAfterUnexpectedClose", "SG.your-sendgrid-key-id-here.your-sendgrid-secret-here", "glpat-your-gitlab-token-goes-here",
    "sk-ant-your-api-key-goes-here", "sk-ant-api03-exported-for-another-project", "xoxb-your-slack-bot-token-here", "xoxb-token-from-the-slack-dashboard-2026", "laxpeer_token_issued_by_the_other_computer_goes_here_now", "sq0idp-your-application-id-goes-here",
  ],
  // Right in prefix and length, or nearly, and names all the same.
  "names that nearly are a key": [
    "ASIAPACIFICLOGISTICS", "xapp-1-RELEASE-20260115-buildartifactsfordeploy", "rk_test_Phase2Q3R4T", "xoxb-123456789012-yourslackbottokengoeshere", "AKIAPACIFICLOGISTICS", "1703376000:qK3vT9mZ7xR2bW5nY8cL4hJ6fD1gS0pQaEu",
    `gsk_${"GroqStreamingKeyHandlerFactory2".repeat(2).slice(0, 52)}`, `pplx-${"PerplexityOnlineModelRouter7".repeat(2).slice(0, 48)}`, `nvapi-${"Guide2-To-The-NVIDIA-Api-".repeat(3).slice(0, 64)}`, "csk-clientsidekeyboardnavigationhandlerfactory1",
  ],
  "times, ids and hashes": [
    "1703376000:the-quick-brown-fox-jumps-over-lazy", "1703376000:abcdefabcdefabcdefabcdefabcdefabcde", "1234567890:session-cache-key-for-user-profile1", "task-550e8400-e29b-41d4-a716-446655440000", "commit da39a3ee5e6b4b0d3255bfef95601890afd80709",
    "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  ],
  "prose and documentation": [
    "The bearer of this card is entitled to entry.", "Basic internationalization support", "Send the key as `Authorization: Bearer <token>`.", "Keys start with sk-, ghp_, gsk_ or AIza; tokens with eyJ.", "password: minimum-8-characters",
    "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkq\n-----END CERTIFICATE-----", "The type is Bearer\n12345 rows", "urn:ietf:params:oauth:grant-type:token-exchange", "scope: oauth:read-write-everything", "Set the token in Settings, then restart.",
  ],
};

const hex = (n: number) => "da39a3ee5e6b4b0d3255bfef95601890afd80709".repeat(3).slice(0, n);

/** What an exact entry takes though it is no key, since prefix, length and
 *  alphabet are right and nothing else is asked: the known cost of never
 *  letting a real one through, one or more for each entry that has it
 *  (`alsoTakes` in credential-patterns.ts). All are contrived. */
export const TAKEN_FOR_KEYS: Readonly<Record<string, readonly string[]>> = {
  "OpenAI Scoped Key": ["sk-proj-Phase2Q3Rollout4Teams5Regions6Plan-migration-notes", `sk-proj-${hex(40)}`],
  "OpenRouter Key": [`sk-or-v1-${hex(64)}`],
  "xAI API Key": [`xai-${hex(80)}`],
  "Google API Key": [`AIza${hex(35)}`],
  "Cerebras Key": ["csk-regionallogisticsdashboardsettingsworkflow2026", `csk-${hex(40)}`],
  "Groq Key": [`gsk_${"Phase12Rollout34Teams56Regions78".repeat(2).slice(0, 52)}`, `gsk_${hex(52)}`],
  "Hugging Face Token": ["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"],
  "Perplexity Key": [`pplx-${hex(48)}`],
  "NVIDIA Key": [`nvapi-${hex(64)}`],
  "ElevenLabs Key": [`sk_${hex(48)}`],
  "Google OAuth Client Secret": [`GOCSPX-${hex(28)}`],
  "Slack App Token": [`xapp-1-ANDROIDAPP-1703376000-${"buildartifactsfordeploy".repeat(2)}`],
  "Stripe Restricted Key": ["rk_prod_Phase2Q3Rollout4Teams5Regions6", `rk_test_${hex(24)}`],
  "Stripe Webhook Secret": ["whsec_Phase2Q3Rollout4Teams5Regions6Pl"],
  "AWS Temporary Key": ["ASIAPACLOGISTICS2345", "ASIAMINORHISTORYBOOK"],
};
