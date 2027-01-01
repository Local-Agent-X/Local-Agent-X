/**
 * The deploy tools' commands that ship no new code: reading, settings, secrets,
 * data, local work, and putting back or moving what was shipped before. What ships
 * is publish-operation-deploy-clis.ts; a command on neither list is asked about,
 * so one missing here costs the user a question, and one wrongly here a deploy
 * nobody reviewed.
 *
 * From each tool's own list of commands, 2027-01-01 (Wrangler's source, and the
 * published references of Netlify, Supabase, Firebase, Fly and EAS), with older
 * names still in use. An entry stands for everything under it, so a group that
 * holds a command that ships is written out, and only that group
 * (publish-known-commands.test.ts).
 */
const list = (text: string): readonly string[] => text.split(";").map((entry) => entry.trim()).filter(Boolean);

const NETLIFY = list(`
  addons; agents; api; blobs; build; claim; clone; completion; create; curl; database; db; dev; env; functions; help; init;
  link; lm; login; logout; logs; open; recipes; serve; sites; status; switch; teams; unlink; version; watch`);

const SUPABASE = list(`
  api; backups; bootstrap; branches; completion; config convert; config diff; config pull; config validate; db advisors;
  db branch; db diff; db dump; db lint; db pull; db query; db remote; db schema; db start; db test; domains; encryption;
  experimental compute delete; experimental compute list; experimental compute logs; experimental compute new;
  experimental compute status; experimental stack; experimental traces; feedback; functions delete; functions download;
  functions list; functions new; functions serve; gen; help; init; inspect; issue; issues; link; login; logout; logs;
  migration down; migration fetch; migration list; migration new; migration repair; migration squash; network-bans;
  network-restrictions; notebooks; orgs; postgres-config; projects; pull; secrets; seed; services; skill; snippets;
  ssl-enforcement; sso; start; status; stop; storage; telemetry; test; unlink; vanity-subdomains; version; whoami`);

const WRANGLER = list(`
  agent-memory; ai; ai-search; artifacts; auth; basin; browser; build; cert; check; cloudchamber apply; cloudchamber create;
  cloudchamber curl; cloudchamber delete; cloudchamber images; cloudchamber list; cloudchamber modify;
  cloudchamber registries; cloudchamber ssh; complete; containers delete; containers images; containers info;
  containers instances; containers list; containers registries; containers ssh; d1 create; d1 delete; d1 execute; d1 export;
  d1 info; d1 insights; d1 list; d1 migrations create; d1 migrations list; d1 time-travel; delete; deployments; dev;
  dispatch-namespace; docs; email; flagship; generate; hello-world; help; hyperdrive; init; k2; kv; login; logout; metrics;
  mtls-certificate; pages deployment delete; pages deployment list; pages deployment tail; pages dev; pages download;
  pages functions; pages project create; pages project delete; pages project list; pages project validate; pages secret;
  pipelines; preview base-config; preview delete; preview secret; pubsub; queues; r2; rollback; secret; secrets-store; setup;
  tail; telemetry; triggers; tunnel; turnstile; types; vectorize; version; versions list; versions secret; versions view;
  vpc; whoami; workflows`);

const FIREBASE = list(`
  ailogic; appcheck; appdistribution:groups; appdistribution:testcases; appdistribution:testers; apphosting:backends;
  apphosting:builds; apphosting:repos; apphosting:rollouts:list; apphosting:secrets; apps; apptesting; auth; crashlytics;
  database:get; database:import; database:instances; database:profile; database:push; database:remove; database:rules:canary;
  database:rules:get; database:rules:list; database:rules:release; database:set; database:settings; database:update;
  dataconnect:compile; dataconnect:execute; dataconnect:sdk; dataconnect:services; dataconnect:sql:diff;
  dataconnect:sql:grant; dataconnect:sql:setup; dataconnect:sql:shell; developerknowledge; emulators; experiments;
  ext:configure; ext:dev:deprecate; ext:dev:init; ext:dev:list; ext:dev:register; ext:dev:undeprecate; ext:dev:usage;
  ext:export; ext:info; ext:install; ext:list; ext:migrate; ext:sdk; ext:uninstall; ext:update; firestore; functions; help;
  hosting:channel:create; hosting:channel:delete; hosting:channel:list; hosting:channel:open; hosting:clone;
  hosting:disable; hosting:sites; init; internaltesting; login; logout; mcp; open; projects; remoteconfig; run:services;
  serve; setup; studio; target; use`);

const FLY = list(`
  agent; app; apps; auth; autoscale; billing; certs; checks; config; console; consul; create; curl; dashboard;
  deployments cancel; deployments diagnose; deployments list; deployments logs; deployments retry; deployments show;
  deployments source; destroy; dig; docs; doctor; ext; extensions; feedback; help; history; image; incidents; info; ips;
  jobs; list; logs; machine api-proxy; machine clone; machine cordon; machine destroy; machine exec; machine kill;
  machine leases; machine list; machine metadata; machine place; machine ps; machine restart; machine start;
  machine status; machine stop; machine suspend; machine uncordon; machine versions; machine wait; mcp; move; mpg; open;
  orgs; pg; ping; platform; postgres; proxy; redis; regions; releases; restart; resume; scale; secrets; services; settings;
  setup; sftp; skills; sprites; ssh; status; storage; suspend; synthetics; tokens; version; vol; volume; volumes; wireguard;
  wg`);

const EAS = list(`
  account; analytics; autocomplete; billing; branch; browse; build:cancel; build:configure; build:delete; build:dev;
  build:download; build:inspect; build:list; build:resign; build:run; build:version; build:view; channel; config; credentials;
  deploy:alias; deploy:delete; deploy:promote; device; diagnostics; env; fingerprint; help; init; integrations; login; logout;
  metadata:lint; metadata:pull; new; observe; project; sim; simulator; status; submit:cancel; submit:list; submit:retry;
  submit:status; submit:view; testflight; update:configure; update:delete; update:edit; update:embedded; update:insights;
  update:list; update:republish; update:revert-update-rollout; update:roll-back-to-embedded; update:rollback; update:view;
  version; webhook; whoami; worker:alias; worker:delete; workflow:cancel; workflow:create; workflow:insights; workflow:logs;
  workflow:runs; workflow:ssh; workflow:status; workflow:validate; workflow:view`);

/** Each deploy tool's commands that ship nothing, by the name it is run as. */
export const SHIPS_NOTHING: Readonly<Record<string, readonly string[]>> = {
  netlify: NETLIFY, ntl: NETLIFY, supabase: SUPABASE, wrangler: WRANGLER, firebase: FIREBASE, fly: FLY, flyctl: FLY, eas: EAS,
};

export const listsItsCommands = (bin: string): boolean => Object.hasOwn(SHIPS_NOTHING, bin);

/** Is `command` the entry, or something under it (`kv key put`, `ext:dev:list`)? */
export const isUnder = (command: string, entry: string): boolean =>
  command === entry || command.startsWith(`${entry} `) || command.startsWith(`${entry}:`);

/** Netlify's operations by name: these take a new deploy or its files. */
const NETLIFY_API_DEPLOYS = /^(?:create|update|upload)\w*(?:Deploy|Build)/;

/** Is this command known to ship no new code? A group on its own prints its help,
 *  or, as `eas build`, releases nothing. `shipping`: the tool's commands that do
 *  ship, for the groups only they are in. */
export function shipsNothing(bin: string, args: readonly string[], shipping: readonly string[] = []): boolean {
  const known = SHIPS_NOTHING[bin] ?? [];
  const command = args.join(" ");
  if ((bin === "netlify" || bin === "ntl") && args[0] === "api" && NETLIFY_API_DEPLOYS.test(args[1] ?? "")) return false;
  return known.some((entry) => isUnder(command, entry) || isUnder(entry, command)) || shipping.some((entry) => entry !== command && isUnder(entry, command));
}
