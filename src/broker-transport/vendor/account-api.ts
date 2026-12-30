// Typed client for the agentxos account API (app.agentxos.ai), shared by the desktop
// and the phone: device-code login (RFC 8628), device registration, pairing (the desktop
// issues a QR challenge and can revoke; the phone redeems a scanned one), discovering
// the paired peer, and session renewal. Authenticated calls send the session token as
// `Authorization: Bearer` (apps/web/lib/require-session.ts accepts it).
//
// Pure over an injected `fetch` + base URL, so it unit-tests offline against a fake
// fetch; networked calls only run on a real device. Each method throws an ApiError
// carrying the route's actionable message (constitution §16) so the caller can show it.

import { deviceProofMessage, type DeviceProofPurpose } from "./protocol.js";

/** The agentxos account API base. Each app overrides it for staging/dev. */
export const DEFAULT_ACCOUNT_API_URL = "https://app.agentxos.ai";

/** A failed API call — carries the HTTP status + the route's machine code + message.
 *  Status 0 means no usable answer arrived, worth retrying: a network/DNS/TLS failure
 *  (code `network_error`), or a 2xx whose body can't be read (code `unreadable_answer`:
 *  cut off, not JSON, or missing any field the call's answer must have). Neither says anything about
 *  the account, so a caller must not act on one as if it did. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The server's clock (epoch ms), sent when it refused a signature as too old or new. */
  readonly serverTime: number | undefined;

  constructor(status: number, code: string, message: string, serverTime?: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.serverTime = serverTime;
  }
}

export interface StartedDeviceCode {
  deviceCode: string;
  userCode: string;
  userCodeDisplay: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
}

export type DeviceCodePoll =
  | { status: "pending" }
  | { status: "approved"; token: string; accountId: string; email: string }
  | { status: "expired" }
  | { status: "denied" };

export interface RegisteredDevice {
  deviceId: string;
  created: boolean;
}

/** A pairing challenge issued to a desktop; it renders `qrPayload` as a QR. */
export interface IssuedPairing {
  code: string;
  expiresAt: number;
  /** The JSON string the desktop renders as a QR (the protocol package's pairing-qr contract). */
  qrPayload: string;
}

/** A challenge redeemed by a phone; `pairingId` names the pairing in listPairings. */
export interface RedeemedPairing {
  pairingId: string;
}

export interface PairingEntry {
  pairingId: string;
  desktopDeviceId: string;
  phoneDeviceId: string;
  desktopLabel: string | null;
  phoneLabel: string | null;
  createdAt: number;
}

/** The fetch surface this client needs (the Node and React Native globals satisfy it). */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Signs a UTF-8 message with this desktop's registered ed25519 key: 64 bytes, unpadded
 *  base64url. */
export type SignMessage = (message: string) => string;

/** Why a pairing is revoked. "removed": the person took this phone away, and it is signed
 *  out. "replaced": the desktop now pairs with another phone; only the pairing ends. */
export type RevokeReason = "removed" | "replaced";

export class AgentxosApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(baseUrl: string = DEFAULT_ACCOUNT_API_URL, fetchImpl: FetchLike = fetch) {
    // Normalize: drop a trailing slash so we don't build "//api".
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
    this.fetchImpl = fetchImpl;
  }

  /** Begin device-code login. Unauthenticated — no token yet. */
  async startDeviceCode(): Promise<StartedDeviceCode> {
    return withFields<StartedDeviceCode>(await this.post("/api/device-code/start", {}), {
      deviceCode: isText,
      userCode: isText,
      userCodeDisplay: isText,
      verificationUri: isText,
      verificationUriComplete: isText,
      expiresIn: isFiniteNumber,
      interval: isFiniteNumber,
    });
  }

  /** Poll for approval. Unauthenticated — the deviceCode secret is the credential. A
   *  status this client does not know is an error, not one more "pending". */
  async pollDeviceCode(deviceCode: string): Promise<DeviceCodePoll> {
    const data = await this.post("/api/device-code/poll", { deviceCode });
    switch (data.status) {
      case "pending":
      case "expired":
      case "denied":
        return { status: data.status };
      case "approved":
        return withFields<Extract<DeviceCodePoll, { status: "approved" }>>(data, {
          status: isText,
          token: isText,
          accountId: isText,
          email: isText,
        });
      default:
        throw unreadableAnswer();
    }
  }

  /** Register this device under the account. `publicKey` is its public identity; the
   *  private material never leaves the device. Idempotent on publicKey. A desktop passes
   *  `sign` to prove it holds the key; a phone has no such key. */
  async registerDevice(
    token: string,
    input: { kind: "desktop" | "phone"; publicKey: string; label: string },
    sign?: SignMessage,
  ): Promise<RegisteredDevice> {
    const data = await withDeviceProof("register", input.publicKey.trim(), sign, (proof) =>
      this.post("/api/devices/register", { ...input, ...proof }, token),
    );
    return withFields<RegisteredDevice>(data, {
      deviceId: isText,
      created: isBoolean,
    });
  }

  /** Request a one-time pairing challenge for a desktop; it renders `qrPayload` as a QR.
   *  With `sign` the request proves it comes from that desktop, not from another device
   *  signed in to the account. */
  async requestPairingChallenge(token: string, desktopDeviceId: string, sign?: SignMessage): Promise<IssuedPairing> {
    const data = await withDeviceProof("challenge", desktopDeviceId, sign, (proof) =>
      this.post("/api/pairings/challenge", { desktopDeviceId, ...proof }, token),
    );
    return withFields<IssuedPairing>(data, {
      code: isText,
      expiresAt: isFiniteNumber,
      qrPayload: isText,
    });
  }

  /** Redeem a scanned pairing code. `connectUrl` is the absolute redeem endpoint carried
   *  in the QR payload — POSTed verbatim so the phone never hardcodes the route. */
  async redeemPairing(
    token: string,
    connectUrl: string,
    input: { code: string; phoneDeviceId: string },
  ): Promise<RedeemedPairing> {
    return withFields<RedeemedPairing>(await this.request(connectUrl, "POST", input, token), { pairingId: isText });
  }

  /** List the account's active pairings — how each device discovers its paired peer. An
   *  empty list means the server said there are none: a phone unpairs and erases its data
   *  on that, so an answer without a list is an error, and so is a list with any entry
   *  that is not a whole pairing: dropped, it could be the one the caller looks for. */
  async listPairings(token: string): Promise<PairingEntry[]> {
    const { pairings } = await this.get("/api/pairings", token);
    if (!Array.isArray(pairings)) throw unreadableAnswer();
    return pairings.map((entry: unknown) =>
      withFields<PairingEntry>(entry, {
        pairingId: isText,
        desktopDeviceId: isText,
        phoneDeviceId: isText,
        desktopLabel: isStringOrNull,
        phoneLabel: isStringOrNull,
        createdAt: isFiniteNumber,
      }),
    );
  }

  /** Swap a still-valid session token for a fresh one. The server renews only for a
   *  device of this account that is still paired, so a revoked pairing ends the chain. A
   *  desktop passes `sign`, as for the challenge; a phone has no registered key. */
  async refreshSession(token: string, deviceId: string, sign?: SignMessage): Promise<string> {
    const data = await withDeviceProof("renew", deviceId, sign, (proof) =>
      this.post("/api/session/refresh", { deviceId, ...proof }, token),
    );
    return withFields<{ token: string }>(data, { token: isText }).token;
  }

  /** Revoke a pairing — the desktop's "Disconnect phone" action. Server-side and permanent;
   *  the phone can only rejoin by scanning a new QR (constitution §11, no remote add). The
   *  server confirms with `ok: true`; on a 2xx without it nothing is known to be revoked,
   *  and a phone that took it for a yes would erase the desktop's saved data. */
  async revokePairing(token: string, pairingId: string, reason?: RevokeReason): Promise<void> {
    const data = await this.post("/api/devices/revoke", { pairingId, ...(reason ? { reason } : {}) }, token);
    if (data.ok !== true) throw unreadableAnswer();
  }

  private post(path: string, body: unknown, token?: string): Promise<Record<string, unknown>> {
    return this.request(this.baseUrl + path, "POST", body, token);
  }

  private get(path: string, token?: string): Promise<Record<string, unknown>> {
    return this.request(this.baseUrl + path, "GET", undefined, token);
  }

  /** Send, and read the answer: a JSON object, whose fields the caller checks. */
  private async request(url: string, method: "GET" | "POST", body: unknown, token?: string): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers["authorization"] = `Bearer ${token}`;

    const init: RequestInit = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);

    let res: Response;
    try {
      res = await this.fetchImpl(url, init);
    } catch (e) {
      throw new ApiError(0, "network_error", `Couldn't reach AgentXOS: ${(e as Error).message}`);
    }

    const parsed: unknown = await res.json().catch(() => null);
    const data = isObject(parsed) ? parsed : null;
    if (!res.ok) {
      const code = typeof data?.code === "string" ? data.code : `http_${res.status}`;
      const message = typeof data?.message === "string" ? data.message : `Request failed (${res.status}).`;
      throw new ApiError(res.status, code, message, typeof data?.serverTime === "number" ? data.serverTime : undefined);
    }
    if (data === null) throw unreadableAnswer();
    return data;
  }
}

// Signing and reading. These stay outside the class: a member there, private or not, takes
// its name from every subclass.

/** Send with a fresh signature, or none without `sign`. A computer whose clock is wrong is
 *  told the server's time and signs once more with that. */
async function withDeviceProof<T>(
  purpose: DeviceProofPurpose,
  subject: string,
  sign: SignMessage | undefined,
  send: (proof: { ts?: number; sig?: string }) => Promise<T>,
): Promise<T> {
  if (!sign) return send({});
  const signedAt = (ts: number): Promise<T> => send({ ts, sig: sign(deviceProofMessage(purpose, subject, ts)) });
  try {
    return await signedAt(Date.now());
  } catch (e) {
    if (e instanceof ApiError && e.code === "clock_skew" && e.serverTime !== undefined) return signedAt(e.serverTime);
    throw e;
  }
}

type FieldCheck = (value: unknown) => boolean;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isText: FieldCheck = (v) => typeof v === "string" && v !== "";
const isStringOrNull: FieldCheck = (v) => typeof v === "string" || v === null;
const isFiniteNumber: FieldCheck = (v) => typeof v === "number" && Number.isFinite(v);
const isBoolean: FieldCheck = (v) => typeof v === "boolean";

/** `data` as a `T`, or an unreadable answer when any field fails its check. `checks` must
 *  name every field of `T`, so a field added to an answer's type needs its check here. */
function withFields<T>(data: unknown, checks: { [K in keyof T]-?: FieldCheck }): T {
  if (!isObject(data)) throw unreadableAnswer();
  for (const [field, check] of Object.entries<FieldCheck>(checks)) {
    if (!check(data[field])) throw unreadableAnswer();
  }
  return data as T;
}

function unreadableAnswer(): ApiError {
  return new ApiError(0, "unreadable_answer", "AgentXOS sent an answer that couldn't be read. Try again.");
}
