// This machine as an MCP server, from Settings and from the agent in chat,
// and pairing this machine with another Agent X as its caller.
//
// Who may do what is the owner's answer to Q4 (2026-12-01): the agent may
// show the status, open a pairing window, revoke a caller, decline an app's
// request, forget a paired machine and turn serving (or only the home network)
// off. Turning serving or the home network on, moving a port, Allow, approving
// an app on this computer, and pairing this machine with another are the
// owner's alone, in Settings: those routes sit under /api/mcp-serve/owner/,
// which rbac-agent-denials.ts refuses the agent principal, and each refuses
// any role but the operator's itself. A turn someone else started (another
// Agent X, an app, a bridge contact) reaches none of the changes: every POST
// to this app's own server is refused to such a turn before it is sent
// (tool-execution/own-server-change-gate.ts).
//
//   GET  /api/mcp-serve                          status: serving, peers, pairing, waiting apps, paired machines
//   GET  /api/mcp-serve/activity                 every thread the activity log names, each with its session id
//   POST /api/mcp-serve/off                      { homeNetworkOnly? }       agent or owner
//   POST /api/mcp-serve/pairing/open | /close                               agent or owner
//   POST /api/mcp-serve/peers/revoke             { id }                     agent or owner
//   POST /api/mcp-serve/apps/decline             { id }                     agent or owner
//   POST /api/mcp-serve/machines/forget          { server }                 agent or owner (this machine's side)
//   POST /api/mcp-serve/machines/cancel          { id }                     agent or owner
//   POST /api/mcp-serve/owner/serving            { enabled?, homeNetwork?, port?, lanPort? }
//   POST /api/mcp-serve/owner/pairing/allow      { name, code }             the code the owner's screen showed
//   POST /api/mcp-serve/owner/apps/approve       { id, name }
//   POST /api/mcp-serve/owner/machines/pair      { address, name, myName? }
//   POST /api/mcp-serve/owner/machines/confirm   { id }
//   POST /api/mcp-serve/owner/machines/address   { server, address }        a paired machine's new address
//   POST /api/mcp-serve/owner/peers/limit        { id, turnsPerDay }        a caller's turns a day (Q6)
//
// Every change goes through the setting's one writer (writeMcpServeConfig,
// which stops a dropped peer's running turns) and is broadcast as
// settings_changed. No answer carries a token or a token's hash.
import { hostname } from "node:os";
import type { IncomingMessage } from "node:http";
import type { RouteHandler, ServerContext } from "../server-context.js";
import type { Role } from "../rbac.js";
import { jsonResponse, safeParseBody } from "../server-utils.js";
import { agentOriginPorts } from "../security/layer/agent-origin-port.js";
import { MCPManager } from "../mcp-client/index.js";
import { cancelPeerPairing, confirmPeerPairing, forgetPairedMachine, movePairedMachine, peerPairings, startPeerPairing } from "../mcp-client/peer-pairing.js";
import { isPeerName, MAX_PEER_TURNS_PER_DAY, peerTurnsPerDay, readMcpServeConfig, serveLanPort, writeMcpServeConfig, type McpServeConfig } from "../mcp-serve/config.js";
import { revokePeer } from "../mcp-serve/peer-auth.js";
import { servePairing } from "../mcp-serve/pairing.js";
import { localAppRequests } from "../mcp-serve/app-requests.js";
import { applyServingSetting, servingNow } from "../mcp-serve/serve-runtime.js";
import { serveCertificate } from "../mcp-serve/cert.js";
import { homeNetworkSystemPrompt } from "../mcp-serve/serve-reach.js";
import { callersFacts, threadActivity } from "../mcp-serve/serve-panel.js";

const PREFIX = "/api/mcp-serve";
const PLACE = "Settings → Tools & Integrations → This machine as an MCP server";

type Body = Record<string, unknown>;
interface Answer { status: number; body: Body; machines?: true }
type Action = (body: Body, ctx: ServerContext) => Answer | Promise<Answer>;

const ok = (body: Body = {}): Answer => ({ status: 200, body: { ok: true, ...body } });
const refuse = (status: number, error: string): Answer => ({ status, body: { error } });
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isPort = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 65535;

function pairedMachines(ctx: ServerContext): Body[] {
  return MCPManager.getInstance(ctx.dataDir).getServers()
    .flatMap((s) => (s.kind === "remote" && s.peer ? [{ server: s.name, url: s.url, tlsPin: s.peer.tlsPin, connected: s.connected }] : []));
}

/** This machine's name as the panel shows it, and as it offers itself when pairing with another. */
const thisMachine = (): string => hostname().slice(0, 80);

/**
 * Everything the panel and the agent may see. Never a token or its hash. What
 * the operating system may ask (`systemPrompt`) is given before the home
 * network is turned on too, so the owner reads it before the prompt shows.
 */
function status(ctx: ServerContext): Body {
  const config = readMcpServeConfig();
  const lanPort = serveLanPort(config);
  const facts = callersFacts(ctx, config.peers);
  return {
    serving: { enabled: config.enabled, port: config.port, homeNetwork: config.homeNetwork === true, lanPort, listening: servingNow() },
    thisMachine: thisMachine(),
    systemPrompt: homeNetworkSystemPrompt(process.platform, lanPort),
    ...(config.enabled && config.homeNetwork ? { pin: serveCertificate().pin } : {}),
    peers: config.peers.map((p) => ({ id: p.id, kind: p.kind, name: p.name, ...(p.access ? { access: p.access } : {}), createdAt: p.createdAt, turnsPerDay: peerTurnsPerDay(p), ...facts[p.id] })),
    pairing: servePairing().view(),
    appRequests: localAppRequests().waiting(),
    machines: pairedMachines(ctx),
    machinePairings: peerPairings(),
  };
}

/**
 * Why `name` cannot be a new caller's name here, or null. Taken are the
 * approved callers' names and the names an Allow or an Approve gave a caller
 * whose claim has not come yet (issuePeerToken refuses a taken name again at
 * the claim, so a race between two answers fails closed).
 */
function nameRefusal(config: McpServeConfig, name: string): Answer | null {
  if (!isPeerName(name)) return refuse(400, "A name is one line of at most 80 printable characters");
  const taken = [...config.peers.map((p) => p.name), servePairing().allowedName(), ...localAppRequests().approvedNames()];
  if (taken.includes(name)) return refuse(409, `A caller named "${name}" is already approved; remove it first or use another name`);
  return null;
}

/** The ports serving may not take: the UI server's and the agent origins'. */
function appPorts(ctx: ServerContext): number[] {
  return [ctx.config.port, ...agentOriginPorts().map(Number)];
}

async function servingOff(body: Body): Promise<Answer> {
  const config = readMcpServeConfig();
  const homeOnly = body.homeNetworkOnly === true;
  writeMcpServeConfig(homeOnly ? { ...config, homeNetwork: false } : { ...config, enabled: false });
  servePairing().close();
  if (!homeOnly) localAppRequests().clear();
  return ok({ listening: await applyServingSetting() });
}

async function ownerServing(body: Body, ctx: ServerContext): Promise<Answer> {
  const config = readMcpServeConfig();
  const next: McpServeConfig = { ...config };
  for (const key of ["enabled", "homeNetwork"] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== "boolean") return refuse(400, `${key} must be true or false`);
    next[key] = body[key] as boolean;
  }
  for (const key of ["port", "lanPort"] as const) {
    if (body[key] === undefined) continue;
    if (!isPort(body[key])) return refuse(400, `${key} must be a port number from 1 to 65535`);
    if (appPorts(ctx).includes(body[key] as number)) return refuse(409, `Port ${body[key] as number} is one Local Agent X itself uses; pick another`);
    next[key] = body[key] as number;
  }
  if (next.homeNetwork && serveLanPort(next) === next.port) return refuse(409, "The home network needs a port of its own, not this computer's serving port");
  writeMcpServeConfig(next);
  if (!next.enabled || !next.homeNetwork) servePairing().close();
  if (!next.enabled) localAppRequests().clear();
  return ok({ listening: await applyServingSetting() });
}

function openPairing(): Answer {
  const config = readMcpServeConfig();
  if (!config.enabled || !config.homeNetwork) return refuse(409, `Another Agent X pairs over the home network: turn serving and the home network on in ${PLACE} first`);
  return ok({ pairing: servePairing().open() });
}

/** Deny: an attempt under way is declined (its caller hears so) and the window closes; with none, the window just closes. */
function closePairing(): Answer {
  if (!servePairing().deny()) servePairing().close();
  return ok({ pairing: servePairing().view() });
}

/** Allow, for the code the owner's screen showed: a pairing that replaced the one they looked at is not allowed. */
function allowPairing(body: Body): Answer {
  const name = str(body.name);
  const refused = nameRefusal(readMcpServeConfig(), name);
  if (refused) return refused;
  const outcome = servePairing().allow(name, str(body.code));
  if (outcome === "code-changed") return refuse(409, "The code changed since you looked: compare the codes on both screens again");
  if (outcome !== "allowed") return refuse(409, "No pairing is waiting for your answer; the code must be showing on both screens");
  return ok({ pairing: servePairing().view() });
}

/** A caller's turns a day (the owner's answer to Q6: 200 unless changed here). */
function peerLimit(body: Body): Answer {
  const perDay = body.turnsPerDay;
  if (!Number.isInteger(perDay) || (perDay as number) < 0 || (perDay as number) > MAX_PEER_TURNS_PER_DAY) {
    return refuse(400, `turnsPerDay must be a whole number from 0 to ${MAX_PEER_TURNS_PER_DAY}`);
  }
  const config = readMcpServeConfig();
  const id = str(body.id);
  const peer = config.peers.find((p) => p.id === id);
  if (!peer) return refuse(404, "No caller with that id");
  if (peer.access === "watch") return refuse(409, "This app only watches: it starts no turns");
  writeMcpServeConfig({ ...config, peers: config.peers.map((p) => (p.id === id ? { ...p, turnsPerDay: perDay as number } : p)) });
  return ok();
}

function revoke(body: Body): Answer {
  return revokePeer(str(body.id)) ? ok() : refuse(404, "No caller with that id");
}

function approveApp(body: Body): Answer {
  const name = str(body.name);
  const refused = nameRefusal(readMcpServeConfig(), name);
  if (refused) return refused;
  return localAppRequests().approve(str(body.id), name) === "approved" ? ok() : refuse(404, "No request with that id is waiting");
}

function declineApp(body: Body): Answer {
  return localAppRequests().deny(str(body.id)) ? ok() : refuse(404, "No request with that id is waiting");
}

async function pairMachine(body: Body, ctx: ServerContext): Promise<Answer> {
  const myName = str(body.myName) || thisMachine();
  const started = await startPeerPairing({ address: str(body.address), serverName: str(body.name), myName }, MCPManager.getInstance(ctx.dataDir));
  return "error" in started ? refuse(started.status, started.error) : { ...ok({ pairing: started.pairing }), machines: true };
}

function confirmMachine(body: Body, ctx: ServerContext): Answer {
  const settled = () => ctx.broadcastAll({ type: "settings_changed", settings: { mcpServe: true, mcpServers: true } });
  const pairing = confirmPeerPairing(str(body.id), MCPManager.getInstance(ctx.dataDir), settled);
  return pairing ? { ...ok({ pairing }), machines: true } : refuse(404, "No pairing with that id is waiting for you to confirm");
}

async function forgetMachine(body: Body, ctx: ServerContext): Promise<Answer> {
  const forgotten = await forgetPairedMachine(str(body.server), MCPManager.getInstance(ctx.dataDir));
  return forgotten ? { ...ok(), machines: true } : refuse(404, "No paired Agent X by that name");
}

/** A paired machine's new address (a new DHCP lease): its pin and key stay, so it is not paired again. */
async function moveMachine(body: Body, ctx: ServerContext): Promise<Answer> {
  const moved = await movePairedMachine(str(body.server), str(body.address), MCPManager.getInstance(ctx.dataDir));
  return "error" in moved ? refuse(moved.status, moved.error) : { ...ok({ url: moved.url }), machines: true };
}

function cancelMachine(body: Body): Answer {
  return cancelPeerPairing(str(body.id)) ? { ...ok(), machines: true } : refuse(404, "No pairing with that id is under way");
}

/** Changes the agent may make when the owner asks in chat. */
const AGENT_OR_OWNER: Record<string, Action> = {
  "/off": servingOff, "/pairing/open": openPairing, "/pairing/close": closePairing, "/peers/revoke": revoke,
  "/apps/decline": declineApp, "/machines/forget": forgetMachine, "/machines/cancel": cancelMachine,
};

/** Changes only the owner makes, in Settings. */
const OWNER_ONLY: Record<string, Action> = {
  "/owner/serving": ownerServing, "/owner/pairing/allow": allowPairing, "/owner/apps/approve": approveApp,
  "/owner/machines/pair": pairMachine, "/owner/machines/confirm": confirmMachine, "/owner/machines/address": moveMachine,
  "/owner/peers/limit": peerLimit,
};

/** Every path that changes something, and the owner's alone among them, for the tests that pin who reaches each. */
export const MCP_SERVE_AGENT_ROUTES: readonly string[] = Object.keys(AGENT_OR_OWNER).map((p) => PREFIX + p);
export const MCP_SERVE_OWNER_ROUTES: readonly string[] = Object.keys(OWNER_ONLY).map((p) => PREFIX + p);

/** The action for `path` and whether `role` may take it; a refusal when it may not. */
function actionFor(path: string, role: Role): Action | Answer | null {
  const owner = OWNER_ONLY[path];
  if (owner) return role === "operator" ? owner : refuse(403, `Only the owner does this, in ${PLACE}.`);
  const shared = AGENT_OR_OWNER[path];
  if (shared) return role === "operator" || role === "agent" ? shared : refuse(403, `Only the owner or their agent does this, in ${PLACE}.`);
  return null;
}

async function run(action: Action, req: IncomingMessage, ctx: ServerContext): Promise<Answer> {
  const body = await safeParseBody(req);
  if (body === null || typeof body !== "object" || Array.isArray(body)) return refuse(400, "Invalid JSON");
  return action(body as Body, ctx);
}

export const handleMcpServeRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  if (method === "GET" && url.pathname === PREFIX) { json(200, status(ctx)); return true; }
  if (method === "GET" && url.pathname === `${PREFIX}/activity`) { json(200, { threads: threadActivity(ctx) }); return true; }
  if (method !== "POST") return false;
  const action = actionFor(url.pathname.slice(PREFIX.length), role);
  if (!action) return false;
  const answer = typeof action === "function" ? await run(action, req, ctx) : action;
  if (answer.status === 200) ctx.broadcastAll({ type: "settings_changed", settings: answer.machines ? { mcpServe: true, mcpServers: true } : { mcpServe: true } });
  json(answer.status, answer.body);
  return true;
};
