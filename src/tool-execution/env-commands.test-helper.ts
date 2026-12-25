// A project with an ordinary `.env`, and what everyday commands print in it.
// Real-shaped keys are put together here so the repository holds none.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const RUN = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6kL8mN1pQ3rS5tU7v";
export const STRIPE_KEY = `sk_live_${RUN.slice(0, 28)}`;
export const SESSION_KEY = "q7Rz-Lm2Vx9_Tb4Kd8Ws";
export const KEYS = [STRIPE_KEY, SESSION_KEY];

const ORDINARY = [
  "NODE_ENV=development", "PORT=3000", "HOST=localhost", "DATABASE_URL=postgres://localhost:5432/app", "LOG_LEVEL=debug", "APP_NAME=shop-helper",
  "NEXT_PUBLIC_API_URL=http://localhost:3000",
];
export const ENV_LINES = [...ORDINARY, `STRIPE_SECRET_KEY=${STRIPE_KEY}`, `SESSION_SECRET="${SESSION_KEY}"`];
export const TEMPLATE_LINES = [...ORDINARY, "STRIPE_SECRET_KEY=sk_live_your_key_here", "SESSION_SECRET=change-me-please"];

export const SERVER_JS = `const x = 5;\nconst port = process.env.PORT || 3000;\nif (a === b && c >= 2) { url = "http://localhost:3000"; }\nmodule.exports = { env: "development", token: readToken() };`;

export const KEY_BODY = "MIIEvPASSdBADANBgkqhkiG9w0BAQEFAASC";
const PRIVATE_KEY = `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\n-----END PRIVATE KEY-----\n`;
export const CERTIFICATE = "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkqhkiG9w0BAQUFADBaMQswCQYDVQQGEwJJ\n-----END CERTIFICATE-----\n";

export function makeProject(dir: string): void {
  mkdirSync(join(dir, "certs"), { recursive: true });
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, ".env"), ENV_LINES.join("\n") + "\n");
  writeFileSync(join(dir, ".env.example"), TEMPLATE_LINES.join("\n") + "\n");
  writeFileSync(join(dir, "server.js"), SERVER_JS + "\n");
  for (const key of [join("certs", "server.key"), "client.key"]) writeFileSync(join(dir, key), PRIVATE_KEY);
  for (const pem of ["cert.pem", "client.pem"]) writeFileSync(join(dir, pem), CERTIFICATE);
  writeFileSync(join(dir, "credentials.json"), `{"installed":{"client_secret":"${SESSION_KEY}"}}\n`);
}

/** What a command prints, and whether it exits non-zero. */
export interface EnvCommand { command: string; output: string; fails?: true }

/** Output that holds no secret: the model is to get every byte of it. */
export const ORDINARY_COMMANDS: readonly EnvCommand[] = [
  { command: "source .env && node server.js", output: "shop-helper listening on http://localhost:3000 (development)" },
  { command: "set -a; . ./.env; set +a; npm run build", output: "> build\n> vite build\n\nbuilding for development...\ndist/app.js  12.4 kB\nDuration=4s" },
  { command: "node --env-file=.env server.js", output: "listening on http://localhost:3000\nlog level: debug" },
  { command: "npx dotenv -e .env -- npm test", output: "Tests  4 passed (4)\nmode=development retries=2" },
  { command: "docker compose --env-file .env up -d", output: " Container shop-helper-db-1  Started\n Container shop-helper-web-1  Started" },
  { command: "docker run --env-file .env -p 3000:3000 shop-helper", output: "postgres://localhost:5432/app connected\nready on http://localhost:3000" },
  { command: "cp .env.example .env && npm run dev", output: "VITE v5.4 ready in 312 ms\n  Local: http://localhost:3000/" },
  { command: "export $(grep -v '^#' .env | xargs) && node server.js", output: "development server for shop-helper on 3000" },
  { command: "cat .env.example", output: TEMPLATE_LINES.join("\n") },
  { command: "cat .env.example && sed -n 1,40p server.js", output: `${TEMPLATE_LINES.join("\n")}\n${SERVER_JS}` },
  { command: "source .env && cat server.js", output: SERVER_JS },
  { command: "source .env && node t.mjs", output: "FAIL suite [development]\n  expected foo == bar\n  const x = 5;", fails: true },
  { command: "git show HEAD:.env.example", output: "fatal: not a git repository (or any of the parent directories): .git", fails: true },
  { command: "git show HEAD:.env.example", output: TEMPLATE_LINES.join("\n") },
  { command: "git diff -- .env.example", output: "--- a/.env.example\n+++ b/.env.example\n@@ -1 +1 @@\n-PORT=8080\n+PORT=3000" },
  { command: `cd "$APP" && cat .env`, output: "bash: cd: : No such file or directory", fails: true },
  { command: "source $ROOT/.env && npm test", output: "Tests  4 passed (4)\nNODE_ENV=development x=1" },
  { command: "cat $DIR/.env.example", output: TEMPLATE_LINES.join("\n") },
  { command: "cat .env missing.txt", output: "cat: missing.txt: No such file or directory", fails: true },
  { command: "grep PORT .env", output: "PORT=3000" },
  { command: "head -n 7 .env", output: ORDINARY.join("\n") },
  { command: "source .env && psql $DATABASE_URL -c 'select 1'", output: " ?column? \n----------\n        1\n(1 row)" },
  { command: "Test-Path .env", output: "True" },
  { command: "mv .env .env.bak && ls", output: "server.js\ncerts" },
  { command: "sed -i 's/3000/4000/' .env", output: "" },
  { command: "sha256sum .env", output: "9f2e5253c8fe1b2a77d01c4e5f60718293a4b5c6d7e8f90123456789abcdef01  .env" },
  { command: "git log --oneline -- .env", output: "9f2e525 chore: a=b in the config" },
  { command: "cat > README.md <<'EOF'\nCopy the file:\ncp .env.example .env\ncat .env\nEOF\nnode -e 'console.log(\"x = 1\")'", output: "x = 1" },
  { command: "openssl x509 -in cert.pem -noout -dates", output: "notBefore=Dec 25 00:00:00 2026 GMT\nnotAfter=Dec 25 00:00:00 2027 GMT" },
  { command: "curl --cert client.pem --key client.key https://localhost:8443/health", output: `{"status":"ok","env":"development"}` },
  { command: "cat cert.pem", output: CERTIFICATE },
  { command: "mv client.key certs/", output: "" },
  { command: "tar czf backup.tgz credentials.json server.js", output: "credentials.json\nserver.js" },
];

/** Commands that print a key: it goes, and what stands around it stays. */
export const KEY_PRINTING_COMMANDS: ReadonlyArray<EnvCommand & { keeps: string }> = [
  { command: "cat .env", output: ENV_LINES.join("\n"), keeps: "PORT=3000" },
  { command: "cat ./.env", output: ENV_LINES.join("\n"), keeps: "APP_NAME=shop-helper" },
  { command: "cat .env && sed -n 1,40p server.js", output: `${ENV_LINES.join("\n")}\n${SERVER_JS}`, keeps: SERVER_JS },
  { command: "git show HEAD:.env", output: ENV_LINES.join("\n"), keeps: "PORT=3000" },
  { command: "cut -d= -f2 .env", output: ENV_LINES.map((l) => l.slice(l.indexOf("=") + 1)).join("\n"), keeps: "development\n3000\nlocalhost" },
  { command: "grep -n SECRET .env", output: `8:${ENV_LINES[7]}\n9:${ENV_LINES[8]}`, keeps: "8:STRIPE_SECRET_KEY=" },
  { command: "diff .env .env.example", output: `8,9c8,9\n< ${ENV_LINES[7]}\n< ${ENV_LINES[8]}\n---\n> ${TEMPLATE_LINES[7]}\n> ${TEMPLATE_LINES[8]}`, keeps: `> ${TEMPLATE_LINES[8]}` },
  { command: "source .env && node debug.js", output: `starting shop-helper\nusing key ${SESSION_KEY} for sessions\nstripe: ${STRIPE_KEY}\nready`, keeps: "starting shop-helper\nusing key " },
  { command: "source .env && node t.mjs", output: `FAIL suite [development]\n  bad session ${SESSION_KEY}\n  const x = 5;`, fails: true, keeps: "FAIL suite [development]\n  bad session " },
  { command: "cat .env missing.txt", output: `${ENV_LINES.join("\n")}\ncat: missing.txt: No such file or directory`, fails: true, keeps: "cat: missing.txt" },
  { command: "source .env && node -e 'console.log(JSON.stringify(process.env))'", output: JSON.stringify({ PORT: "3000", SESSION_SECRET: SESSION_KEY, STRIPE_SECRET_KEY: STRIPE_KEY }), keeps: `"PORT":"3000"` },
];
