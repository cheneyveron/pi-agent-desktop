import { randomBytes } from "node:crypto";
import { DESKTOP_API_TOKEN_HEADER } from "../desktop-api.ts";
import {
  FrameType,
  MAX_FRAME_PAYLOAD,
  decodeFrame,
  decodeJson,
  encodeFrame,
  encodeJson,
  parseRequestHead,
  verificationCode,
  type FrameTypeValue,
  type RequestHead,
} from "./frames.ts";
import {
  AccountError,
  changeAccount,
  createAccount,
  encodeJoinToken,
  joinKeys,
  makeJoinRequest,
  openSecrets,
  parseDoc,
  readAccountState,
  readPendingJoin,
  removeDesktop,
  verifyEnvelope,
  verifyEnvelopeForJoin,
  verifyJoinRequest,
  writeAccountState,
  writePendingJoin,
  type AccountChange,
  type AccountDoc,
  type AccountEnvelope,
  type AccountSecrets,
  type AccountState,
  type JoinRequest,
  type JoinToken,
  type PendingJoin,
} from "./account.ts";
import { RELAY_DEVICE_HEADER, RELAY_MARK_HEADER, RELAY_PEER_HEADER, relayMarkSecret } from "./mark.ts";
import {
  HandshakeState,
  NoiseError,
  base64UrlDecode,
  base64UrlEncode,
  keyPairFromPrivate,
  type KeyPair,
  type Transport,
} from "./noise.ts";
import {
  agentIdFor,
  cleanDeviceName,
  deviceIdFor,
  readDevices,
  writeDevices,
  writeRelayConfig,
  type PairedDevice,
  type RelayConfig,
  type RelayIdentity,
} from "./store.ts";

/**
 * The desktop end of the relay (docs/remote-relay.md). Keeps one outbound
 * connection to the relay, runs a Noise handshake with each phone, accepts only
 * paired devices (or a phone holding a live pairing secret, after the user
 * approves it on this computer), and replays the phone's tunneled requests
 * against the local Pi server with the relay mark (lib/relay/mark.ts).
 */

const KIND_OPEN = 1;
const KIND_DATA = 2;
const KIND_CLOSE = 3;
/** Desktop → relay: this phone is authenticated (relay/server.mjs). */
const KIND_AUTH = 4;
const CLIENT_ID_BYTES = 16;
/** First byte of a phone's first message. */
export const MODE_SESSION = 1;
export const MODE_PAIR = 2;
export const PAIRING_ID_BYTES = 8;
export const PAIRING_TTL_MS = 5 * 60_000;
export interface ConnectorLimits {
  handshakeTimeoutMs: number;
  /** Requests in flight per phone. */
  maxStreams: number;
  maxRequestBody: number;
  /**
   * Phones connected but not yet authenticated. Bounds what anyone who knows this
   * desktop's agent id can hold open through the relay, without a lockout that a
   * stranger's failed attempts could turn against the owner.
   */
  maxPendingHandshakes: number;
}

export const DEFAULT_LIMITS: ConnectorLimits = {
  handshakeTimeoutMs: 15_000,
  maxStreams: 64,
  maxRequestBody: 64 * 1024 * 1024,
  maxPendingHandshakes: 32,
};
const SEND_BUFFER_LIMIT = 4 * 1024 * 1024;
const EMPTY = new Uint8Array(0);

// Hop-by-hop headers, anything that would let a phone claim another identity
// (forwarding, Tailscale, relay mark, desktop token), and what the tunnel
// rebuilds (cookies are not carried; device keys replace the web password).
const DROP_REQUEST_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "content-length", "accept-encoding", "cookie", "origin", "referer",
  "forwarded", "x-real-ip", "authorization", DESKTOP_API_TOKEN_HEADER, RELAY_MARK_HEADER, RELAY_DEVICE_HEADER,
]);
const DROP_REQUEST_PREFIXES = ["sec-fetch-", "x-forwarded-", "tailscale-", "x-pi-relay-"];
const DROP_RESPONSE_HEADERS = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "trailer",
]);

export function sanitizeRequestHeaders(headers: [string, string][]): [string, string][] {
  return headers.filter(([name]) => {
    const lower = name.toLowerCase();
    return !DROP_REQUEST_HEADERS.has(lower) && !DROP_REQUEST_PREFIXES.some((prefix) => lower.startsWith(prefix));
  });
}

export function sanitizeResponseHeaders(headers: Headers): [string, string][] {
  return [...headers].filter(([name]) => !DROP_RESPONSE_HEADERS.has(name.toLowerCase()));
}

export function relayPrologue(agentId: string): Uint8Array {
  return new TextEncoder().encode(`pi-relay/1\n${agentId}`);
}

/** "waiting": connected, but only to ask to join an account; no phone can reach this computer yet. */
export type RelayState = "off" | "connecting" | "waiting" | "online" | "error";

/** The device account as Settings shows it (docs/remote-relay.md, "Device account"). */
export interface AccountSnapshot {
  /** The relay speaks the account protocol (an older relay does not). */
  supported: boolean;
  /** The relay holds an account, whether or not this computer is on it. */
  exists: boolean;
  joined: boolean;
  id?: string;
  desktops: { id: string; name: string; self: boolean; online: boolean; addedAt: string }[];
  /** Computers asking to join, each checked against the join secret. */
  requests: { id: string; name: string }[];
  /** For this computer's own window only: what a new computer pastes to ask to join. */
  joinToken?: string;
  /** This computer asked to join and waits for one on the list to allow it. */
  waiting?: { name: string; requestedAt: string };
  error?: string;
}

interface RelayAccountView {
  accountExists?: boolean;
  account?: { envelope: AccountEnvelope; requests?: unknown[]; online?: unknown[] } | null;
}

type ControlMessage = RelayAccountView & {
  t?: string;
  id?: number;
  nonce?: string;
  agentId?: string;
  ok?: boolean;
  error?: string;
};

export interface RelayStatus {
  state: RelayState;
  error?: string;
  agentId: string;
  phones: number;
}

export interface PendingPairing {
  id: string;
  name: string;
  deviceId: string;
  requestedAt: number;
  /** Shown on the phone too; the user compares the two. */
  code: string;
}

interface Pairing {
  id: string;
  secret: Uint8Array;
  expiresAt: number;
  used: boolean;
}

interface Stream {
  head: RequestHead | null;
  /** RequestEnd seen: the request is being replayed; more body or a second end is ignored. */
  ended: boolean;
  body: Uint8Array[];
  size: number;
  controller: AbortController;
}

type SocketLike = {
  binaryType: string;
  readyState: number;
  bufferedAmount: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
};

export interface ConnectorOptions {
  dir: string;
  config: RelayConfig;
  identity: RelayIdentity;
  /** http://127.0.0.1:<port> of this Pi server. */
  localOrigin: () => string;
  WebSocketImpl?: new (url: string) => SocketLike;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  onChange?: () => void;
  limits?: Partial<ConnectorLimits>;
}

class PhoneSession {
  transport: Transport | null = null;
  deviceId: string | null = null;
  pairing: { pairing: Pairing; phoneKey: Uint8Array; name: string; requestedAt: number; code: string } | null = null;
  /** A pairing handshake whose phone has not yet proven it holds the secret. */
  pairingCandidate: { pairing: Pairing; phoneKey: Uint8Array; code: string } | null = null;
  /**
   * A paired device whose handshake is done but who has sent nothing yet. A replayed
   * first message completes the desktop's side too (without the phone's ephemeral key
   * it can go no further), so a phone counts as connected only after a valid frame.
   */
  pendingDevice: { id: string; name: string } | null = null;
  /** Set when the other end is a computer of this account (not a phone): its id on the list. */
  peerDesktop: string | null = null;
  peerKey: string | null = null;
  readonly streams = new Map<number, Stream>();
  private receiveChain: Promise<void> = Promise.resolve();
  private sendChain: Promise<void> = Promise.resolve();
  closed = false;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly clientId: Uint8Array;
  private readonly connector: RelayConnector;

  constructor(clientId: Uint8Array, connector: RelayConnector) {
    this.clientId = clientId;
    this.connector = connector;
    // Closes a phone that has not finished the handshake, or a pairing phone that
    // finished it but never proved the secret.
    this.timer = setTimeout(() => {
      if (!this.transport || this.pairingCandidate || this.pendingDevice) this.close("handshake timeout");
    }, connector.limits.handshakeTimeoutMs);
  }

  receive(bytes: Uint8Array): void {
    this.receiveChain = this.receiveChain
      .then(() => this.closed ? undefined : this.connector.handlePhoneMessage(this, bytes))
      .catch((error) => this.close(error instanceof Error ? error.message : String(error)));
  }

  /** Encrypt and send one frame; frames go out in order. */
  send(type: FrameTypeValue, stream: number, payload: Uint8Array = EMPTY): Promise<void> {
    const next = this.sendChain.then(async () => {
      if (this.closed || !this.transport) return;
      const ciphertext = await this.transport.send.encrypt(EMPTY, encodeFrame(type, stream, payload));
      this.connector.sendToPhone(this.clientId, ciphertext);
    });
    this.sendChain = next.catch(() => {});
    return next;
  }

  close(reason: string, notifyRelay = true): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const stream of this.streams.values()) stream.controller.abort();
    this.streams.clear();
    this.connector.forgetSession(this, reason, notifyRelay);
  }
}

export class RelayConnector {
  private socket: SocketLike | null = null;
  private state: RelayState = "off";
  private error: string | undefined;
  private stopped = true;
  private retryMs = 1000;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sessions = new Map<string, PhoneSession>();
  private readonly pairings = new Map<string, Pairing>();
  private staticKey: KeyPair | null = null;
  readonly agentId: string;
  readonly limits: ConnectorLimits;
  private config: RelayConfig;
  private readonly options: ConnectorOptions;
  // The device account: what this computer trusts (also on disk), and what the relay last said.
  private account: AccountState | null;
  private pendingJoin: PendingJoin | null;
  private relayAccount = { supported: false, exists: false };
  private joinRequests: JoinRequest[] = [];
  private onlineDesktops = new Set<string>();
  private accountError: string | undefined;
  /** The relay refused the join token (kept apart: a later answer must not hide a refused list). */
  private joinError: string | undefined;
  /** A list this computer is handing to the relay as a new account: the relay may echo it before it answers. */
  private creating: string | null = null;
  private merging = false;
  private nextRequestId = 1;
  private readonly waiting = new Map<number, { resolve: (message: ControlMessage) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: ConnectorOptions) {
    this.options = options;
    this.config = options.config;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    this.agentId = agentIdFor(options.identity.signingPublicSpki);
    this.account = readAccountState(options.dir);
    this.pendingJoin = readPendingJoin(options.dir);
    relayMarkSecret();
  }

  status(): RelayStatus {
    let phones = 0;
    for (const session of this.sessions.values()) if (session.deviceId && !session.peerDesktop) phones += 1;
    return { state: this.state, ...(this.error ? { error: this.error } : {}), agentId: this.agentId, phones };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const session of [...this.sessions.values()]) session.close("relay stopped", false);
    this.socket?.close(1000, "stopped");
    this.socket = null;
    this.setState("off");
  }

  private setState(state: RelayState, error?: string): void {
    this.state = state;
    this.error = error;
    this.options.onChange?.();
  }

  private log(line: string): void {
    this.options.log?.(`[relay] ${line}`);
  }

  private connect(): void {
    if (this.stopped) return;
    const WebSocketImpl = this.options.WebSocketImpl ?? (globalThis.WebSocket as unknown as new (url: string) => SocketLike);
    this.setState("connecting");
    let socket: SocketLike;
    try {
      socket = new WebSocketImpl(`${this.config.url}/agent`);
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : String(error));
      return;
    }
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    let ready = false;

    socket.addEventListener("message", (event) => {
      if (this.socket !== socket) return;
      if (typeof event.data === "string") {
        void this.handleControl(socket, event.data).then((isReady) => {
          if (isReady) {
            ready = true;
            this.retryMs = 1000;
          }
        }).catch((error) => {
          this.log(`hello failed: ${error instanceof Error ? error.message : error}`);
          socket.close(1000, "hello failed");
        });
        return;
      }
      if (!ready) return;
      this.handleRelayFrame(new Uint8Array(event.data as ArrayBuffer));
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      for (const session of [...this.sessions.values()]) session.close("relay connection lost", false);
      for (const [id, pending] of this.waiting) {
        clearTimeout(pending.timer);
        pending.reject(new Error("The relay connection was lost."));
        this.waiting.delete(id);
      }
      this.onlineDesktops.clear();
      const reason = event.reason || `closed (${event.code ?? "?"})`;
      // The relay refused this desktop (no admin token, key mismatch): retrying fast won't help.
      if (event.code === 4401) this.retryMs = Math.max(this.retryMs, 60_000);
      if (event.code === 4410) {
        // Allowed into the account: come back at once, now as a computer on the list.
        this.retryMs = 50;
      } else if (event.code === 4403 && this.pendingJoin && !this.account) {
        this.setPendingJoin(null);
        this.accountError = "The request to join was denied on another computer.";
        this.retryMs = Math.max(this.retryMs, 60_000);
      } else if ((event.code === 4403 || event.code === 4401) && this.account) {
        // Taken off the list by another computer: the relay no longer knows this one.
        this.accountError = "This computer is no longer on the account's list. Leave the account here, then join again with a new join token.";
        this.retryMs = Math.max(this.retryMs, 60_000);
      }
      this.scheduleReconnect(ready ? "relay connection lost" : reason);
    });
    socket.addEventListener("error", () => { /* the close event follows */ });
  }

  private scheduleReconnect(error: string): void {
    if (this.stopped) return;
    this.setState("error", error);
    const delay = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private async handleControl(socket: SocketLike, text: string): Promise<boolean> {
    const message = JSON.parse(text) as ControlMessage;
    if (typeof message.id === "number") {
      const pending = this.waiting.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.waiting.delete(message.id);
        pending.resolve(message);
      }
      return false;
    }
    if (message.t === "challenge" && typeof message.nonce === "string") {
      const key = await crypto.subtle.importKey("jwk", this.options.identity.signingPrivate, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      const signature = new Uint8Array(await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(`pi-relay-agent/1\n${message.nonce}`),
      ));
      socket.send(JSON.stringify({
        t: "hello",
        key: base64UrlEncode(this.options.identity.signingPublicSpki),
        sig: base64UrlEncode(signature),
        ...(this.config.adminToken ? { admin: this.config.adminToken } : {}),
        // A relay that does not know this computer lets it in only to ask to join.
        ...(this.pendingJoin && !this.account ? { join: joinKeys(this.pendingJoin.joinSecret).joinId } : {}),
      }));
      return false;
    }
    if (message.t === "candidate") {
      if (message.agentId !== this.agentId) throw new Error("relay named another agent id");
      this.relayAccount = { supported: true, exists: true };
      this.setState("waiting");
      this.sendJoinRequest();
      return false;
    }
    if (message.t === "ready") {
      if (message.agentId !== this.agentId) throw new Error("relay named another agent id");
      // Registered: the admin token is no longer needed, so it does not stay on disk.
      if (this.config.adminToken) {
        this.config = { ...this.config, adminToken: undefined };
        delete this.config.adminToken;
        writeRelayConfig(this.options.dir, this.config);
      }
      // Before any phone is let in: the list decides which phones those are.
      this.applyRelayAccount(message);
      this.setState("online");
      this.log(`online as ${this.agentId}`);
      this.afterReady();
      return true;
    }
    if (message.t === "account") {
      this.applyRelayAccount(message);
      if (this.state === "online" && this.account?.mergeLocal) void this.mergeLocalDevices();
      this.options.onChange?.();
    }
    return false;
  }

  /** What this computer owes the relay once it is connected. */
  private afterReady(): void {
    if (!this.relayAccount.supported) return;
    const account = this.account;
    if (account && !this.relayAccount.exists) {
      // The relay holds no list (new server, lost data): give it back the one kept here.
      void this.request("account.put", { envelope: account.envelope }).then((reply) => {
        if (reply.ok) {
          this.relayAccount = { supported: true, exists: true };
          this.log("gave the relay the device list it had lost");
        } else {
          this.accountError = `The relay holds no device list and did not take this computer's copy: ${reply.error ?? "unknown error"}`;
        }
        this.options.onChange?.();
      }).catch(() => { /* the next connection tries again */ });
    } else if (!account && this.pendingJoin) {
      // Known to the relay already, but not on the list: ask like any newcomer.
      this.sendJoinRequest();
    } else if (account?.mergeLocal) {
      void this.mergeLocalDevices();
    }
  }

  // ---- the device account (lib/relay/account.ts) ----

  private selfEntry(name: string): { id: string; name: string; signKey: string; noiseKey: string } {
    return {
      id: this.agentId,
      name: cleanDeviceName(name),
      signKey: base64UrlEncode(this.options.identity.signingPublicSpki),
      noiseKey: base64UrlEncode(this.options.identity.noisePublic),
    };
  }

  private setAccount(state: AccountState | null): void {
    this.account = state;
    writeAccountState(this.options.dir, state);
    this.dropStalePeers();
  }

  private setPendingJoin(join: PendingJoin | null): void {
    this.pendingJoin = join;
    writePendingJoin(this.options.dir, join);
  }

  /** Send a request on the relay socket and wait for the reply that carries its id. */
  private request(t: string, fields: Record<string, unknown> = {}): Promise<ControlMessage> {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1 || (this.state !== "online" && this.state !== "waiting")) {
      return Promise.reject(new AccountError("Connect to the relay first."));
    }
    const id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new AccountError("The relay did not answer."));
      }, 15_000);
      this.waiting.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ t, id, ...fields }));
    });
  }

  private sendJoinRequest(): void {
    const join = this.pendingJoin;
    if (!join || this.account) return;
    const request = makeJoinRequest(join.account, join.joinSecret, this.selfEntry(join.name));
    void this.request("account.join", { join: joinKeys(join.joinSecret).joinId, request }).then((reply) => {
      this.joinError = reply.ok ? undefined : "The relay did not take the join token. It may have been replaced: copy a new one from a computer on the account.";
      this.options.onChange?.();
    }).catch(() => { /* the next connection asks again */ });
  }

  /**
   * Take in what the relay says about the account. The relay is believed about who is
   * online and that a list exists; the list itself counts only if it carries the
   * account key's signature (or, for a computer just allowed in, the join secret's).
   */
  private applyRelayAccount(view: RelayAccountView): void {
    if (typeof view.accountExists !== "boolean") {
      this.relayAccount = { supported: false, exists: false };
      return;
    }
    this.relayAccount = { supported: true, exists: view.accountExists };
    const member = view.account;
    if (!member) {
      this.joinRequests = [];
      this.onlineDesktops.clear();
      if (this.account && view.accountExists) {
        this.accountError = "This computer is no longer on the account's list. Leave the account here, then join again with a new join token.";
      }
      return;
    }
    try {
      this.acceptEnvelope(member.envelope);
      this.accountError = undefined;
    } catch (error) {
      // Not believed: keep the list this computer already trusts.
      this.accountError = error instanceof Error ? error.message : String(error);
      this.log(`device list refused: ${this.accountError}`);
      return;
    }
    const account = this.account;
    if (!account) return;
    this.joinRequests = (member.requests ?? []).filter((request): request is JoinRequest =>
      verifyJoinRequest(account.account, account.secrets.joinSecret, request));
    this.onlineDesktops = new Set((member.online ?? []).filter((id): id is string => typeof id === "string"));
  }

  /** Verify a list from the relay and make it this computer's own. Throws when it is not to be believed. */
  private acceptEnvelope(envelope: AccountEnvelope): void {
    const { noisePrivate, noisePublic } = this.options.identity;
    if (this.account) {
      const doc = verifyEnvelope(envelope, this.account);
      if (!doc.desktops.some((desktop) => desktop.id === this.agentId)) throw new AccountError("This computer is no longer on the account's list.");
      if (doc.version === this.account.version && envelope.doc === this.account.envelope.doc) return;
      // A new account key (a computer was removed): the new secrets are sealed to this one.
      const secrets = doc.key === this.account.key ? this.account.secrets : openSecrets(doc, this.agentId, noisePrivate, noisePublic);
      this.adopt(doc, envelope, secrets, this.account.mergeLocal);
      return;
    }
    // The echo of the account this computer is creating right now: its own answer follows.
    if (this.creating === envelope.doc) return;
    if (!this.pendingJoin) {
      throw new AccountError("The relay lists this computer on an account, but its account key is not here. Join again with a join token.");
    }
    const doc = verifyEnvelopeForJoin(envelope, this.pendingJoin);
    const secrets = openSecrets(doc, this.agentId, noisePrivate, noisePublic);
    // Phones paired with this computer before it joined go onto the shared list.
    const local = readDevices(this.options.dir).filter((device) => !doc.devices.some((d) => d.id === device.id));
    this.setPendingJoin(null);
    this.adopt(doc, envelope, secrets, local.length > 0);
    this.log(`joined account ${doc.account}`);
  }

  private adopt(doc: AccountDoc, envelope: AccountEnvelope, secrets: AccountSecrets, mergeLocal: boolean | undefined): void {
    this.setAccount({
      account: doc.account,
      key: doc.key,
      version: doc.version,
      envelope: { doc: envelope.doc, sig: envelope.sig, chain: envelope.chain ?? [] },
      secrets,
      ...(mergeLocal ? { mergeLocal: true } : {}),
    });
    this.mirrorDevices(doc, Boolean(mergeLocal));
  }

  /**
   * The list is who may connect: keep the local device file equal to it, and drop
   * anyone gone from it. `keepLocal`: this computer just joined and its own phones
   * are not on the list yet, so they stay until they are.
   */
  private mirrorDevices(doc: AccountDoc, keepLocal: boolean): void {
    const previous = readDevices(this.options.dir);
    const seen = new Map(previous.map((device) => [device.id, device.lastSeenAt]));
    const next: PairedDevice[] = doc.devices.map((device) => ({
      id: device.id,
      name: device.name,
      publicKey: device.publicKey,
      pairedAt: device.pairedAt,
      ...(seen.get(device.id) ? { lastSeenAt: seen.get(device.id) } : {}),
    }));
    if (keepLocal) for (const device of previous) if (!next.some((d) => d.id === device.id)) next.push(device);
    if (JSON.stringify(previous) !== JSON.stringify(next)) writeDevices(this.options.dir, next);
    const allowed = new Set(next.map((device) => device.id));
    for (const session of [...this.sessions.values()]) {
      if (session.peerDesktop) continue;
      const id = session.deviceId ?? session.pendingDevice?.id;
      if (id && !allowed.has(id)) session.close("revoked");
    }
  }

  /** Another computer of this account, by the key it proves in a session; null for anyone else. */
  private peerByNoiseKey(noiseKey: string): AccountDoc["desktops"][number] | null {
    if (!this.account) return null;
    return parseDoc(this.account.envelope.doc).desktops
      .find((desktop) => desktop.noiseKey === noiseKey && desktop.id !== this.agentId) ?? null;
  }

  /** Close the sessions of computers that are no longer on the list (removed, or this computer left). */
  private dropStalePeers(): void {
    const listed = new Set(this.account ? parseDoc(this.account.envelope.doc).desktops.map((desktop) => `${desktop.id} ${desktop.noiseKey}`) : []);
    for (const session of [...this.sessions.values()]) {
      if (session.peerDesktop && !listed.has(`${session.peerDesktop} ${session.peerKey}`)) session.close("revoked");
    }
  }

  /**
   * What this computer needs to open an encrypted session to another computer of
   * its account, the way a paired phone does: the other computer accepts the key
   * because the signed list names it. Null when that computer is not on the list.
   */
  async peerTarget(id: string): Promise<{ relayUrl: string; agentId: string; desktopKey: Uint8Array; device: KeyPair; name: string } | null> {
    if (!this.account || id === this.agentId) return null;
    const desktop = parseDoc(this.account.envelope.doc).desktops.find((entry) => entry.id === id);
    if (!desktop) return null;
    return {
      relayUrl: this.config.url,
      agentId: desktop.id,
      desktopKey: base64UrlDecode(desktop.noiseKey),
      device: await this.staticKeyPair(),
      name: desktop.name,
    };
  }

  /** Put the phones this computer paired before it joined onto the shared list, once. */
  private async mergeLocalDevices(): Promise<void> {
    if (!this.account?.mergeLocal || this.merging) return;
    this.merging = true;
    try {
      const listed = new Set(parseDoc(this.account.envelope.doc).devices.map((device) => device.id));
      const missing = readDevices(this.options.dir)
        .filter((device) => !listed.has(device.id))
        .map(({ id, name, publicKey, pairedAt }) => ({ id, name, publicKey, pairedAt }));
      if (missing.length) await this.changeList({ addDevices: missing });
      // Whichever arrived first, the relay's answer or its broadcast of the new list: done.
      const state = this.account;
      if (state?.mergeLocal) {
        this.setAccount({ ...state, mergeLocal: undefined });
        this.mirrorDevices(parseDoc(state.envelope.doc), false);
      }
    } catch (error) {
      this.log(`could not add this computer's phones to the list yet: ${error instanceof Error ? error.message : error}`);
    } finally {
      this.merging = false;
    }
  }

  /** Sign the next list and hand it to the relay; on a conflict, redo the change on top of the newer list. */
  private async putList(build: (state: AccountState, doc: AccountDoc) => { envelope: AccountEnvelope; doc: AccountDoc; secrets?: AccountSecrets }): Promise<AccountDoc> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const state = this.account;
      if (!state) throw new AccountError("This computer is not on an account.");
      const current = parseDoc(state.envelope.doc);
      const next = build(state, current);
      const rotated = next.doc.key !== current.key;
      const reply = await this.request("account.put", {
        envelope: { doc: next.envelope.doc, sig: next.envelope.sig, ...(rotated ? { link: next.envelope.chain.at(-1) } : {}) },
      });
      if (reply.ok) {
        // Unless a newer list arrived while the relay answered.
        if (this.account && this.account.version < next.doc.version) this.adopt(next.doc, next.envelope, next.secrets ?? state.secrets, false);
        this.options.onChange?.();
        return next.doc;
      }
      if (reply.error !== "conflict") throw new AccountError(reply.error || "The relay refused the change.");
      this.applyRelayAccount(reply);
      if (this.accountError) throw new AccountError(this.accountError);
    }
    throw new AccountError("The device list kept changing; try again.");
  }

  private changeList(change: AccountChange): Promise<AccountDoc> {
    return this.putList((state, doc) => changeAccount({ doc, chain: state.envelope.chain, secrets: state.secrets, by: this.agentId, change }));
  }

  accountSnapshot(local: boolean): AccountSnapshot {
    const account = this.account;
    const doc = account ? parseDoc(account.envelope.doc) : null;
    return {
      supported: this.relayAccount.supported,
      exists: this.relayAccount.exists || Boolean(account),
      joined: Boolean(account),
      ...(account ? { id: account.account } : {}),
      desktops: (doc?.desktops ?? []).map((desktop) => ({
        id: desktop.id,
        name: desktop.name,
        self: desktop.id === this.agentId,
        online: desktop.id === this.agentId ? this.state === "online" : this.onlineDesktops.has(desktop.id),
        addedAt: desktop.addedAt,
      })),
      requests: local ? this.joinRequests.map((request) => ({ id: request.id, name: request.name })) : [],
      ...(local && account ? {
        joinToken: encodeJoinToken({ relayUrl: this.config.url, entryUrl: this.config.entryUrl, account: account.account, joinSecret: account.secrets.joinSecret }),
      } : {}),
      ...(this.pendingJoin && !account ? { waiting: { name: this.pendingJoin.name, requestedAt: this.pendingJoin.requestedAt } } : {}),
      ...(this.accountError || this.joinError ? { error: this.accountError ?? this.joinError } : {}),
    };
  }

  /**
   * The computers a paired phone may switch between: public keys and names only.
   * A phone learns them from a computer it already trusts, never from the relay.
   */
  accountPeers(): { self: string; desktops: { id: string; name: string; noiseKey: string; online: boolean }[] } {
    const doc = this.account ? parseDoc(this.account.envelope.doc) : null;
    return {
      self: this.agentId,
      desktops: (doc?.desktops ?? []).map((desktop) => ({
        id: desktop.id,
        name: desktop.name,
        noiseKey: desktop.noiseKey,
        online: desktop.id === this.agentId || this.onlineDesktops.has(desktop.id),
      })),
    };
  }

  /** Start an account on this relay with this computer and the phones it has paired. */
  async createDeviceAccount(name: string, vapid?: AccountSecrets["vapid"]): Promise<void> {
    if (this.account) throw new AccountError("This computer is already on an account.");
    if (this.state !== "online") throw new AccountError("Connect to the relay first.");
    if (!this.relayAccount.supported) throw new AccountError("This relay is too old for device accounts. Update the relay server first.");
    if (this.relayAccount.exists) throw new AccountError("This relay already holds an account. Join it with a join token from a computer on it.");
    const devices = readDevices(this.options.dir).map(({ id, name: deviceName, publicKey, pairedAt }) => ({ id, name: deviceName, publicKey, pairedAt }));
    const created = createAccount({ self: this.selfEntry(name), devices, ...(vapid ? { vapid } : {}) });
    this.creating = created.envelope.doc;
    let reply: ControlMessage;
    try {
      reply = await this.request("account.put", { envelope: created.envelope });
    } finally {
      this.creating = null;
    }
    if (!reply.ok) throw new AccountError(reply.error || "The relay refused the new account.");
    this.setPendingJoin(null);
    this.relayAccount = { supported: true, exists: true };
    this.accountError = undefined;
    this.adopt(created.doc, created.envelope, created.secrets, false);
    this.onlineDesktops = new Set([this.agentId]);
    this.log(`created account ${created.doc.account}`);
    this.options.onChange?.();
  }

  /** Ask to join the account a token names. A computer on it has to allow this one. */
  requestJoin(token: JoinToken, name: string): void {
    if (this.account) throw new AccountError("This computer is already on an account. Leave it first.");
    this.setPendingJoin({ account: token.account, joinSecret: token.joinSecret, name: cleanDeviceName(name), requestedAt: new Date().toISOString() });
    this.accountError = undefined;
    this.joinError = undefined;
    if (this.state === "online") {
      this.sendJoinRequest();
    } else if (!this.stopped) {
      // Not connected (a relay that does not know this computer refused it): connect
      // again now, this time with the join id that gets it a hearing.
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      const socket = this.socket;
      this.socket = null;
      socket?.close(1000, "joining");
      this.retryMs = 1000;
      this.connect();
    }
    this.options.onChange?.();
  }

  cancelJoin(): void {
    this.setPendingJoin(null);
    this.accountError = undefined;
    this.joinError = undefined;
    this.options.onChange?.();
  }

  /** Let a computer that asked to join onto the list; it gets the account secrets, sealed to its key. */
  async approveJoin(id: string): Promise<boolean> {
    const request = this.joinRequests.find((r) => r.id === id);
    if (!request) return false;
    await this.changeList({ addDesktop: { id: request.id, name: request.name, signKey: request.signKey, noiseKey: request.noiseKey } });
    this.joinRequests = this.joinRequests.filter((r) => r.id !== id);
    this.log(`allowed "${request.name}" (${request.id}) onto the account`);
    return true;
  }

  async denyJoin(id: string): Promise<boolean> {
    const reply = await this.request("account.deny", { agent: id });
    this.joinRequests = this.joinRequests.filter((r) => r.id !== id);
    this.options.onChange?.();
    return reply.ok === true;
  }

  /** Take another computer off the list. It knew the account key, so the key and join secret are replaced. */
  async removeDesktopFromAccount(id: string): Promise<void> {
    if (id === this.agentId) throw new AccountError("To take this computer off the list, leave the account.");
    await this.putList((state, doc) => removeDesktop({ doc, chain: state.envelope.chain, secrets: state.secrets, by: this.agentId, remove: id }));
    this.log(`removed computer ${id} from the account`);
  }

  async renameSelf(name: string): Promise<void> {
    await this.changeList({ renameDesktop: { id: this.agentId, name } });
  }

  /**
   * Take this computer off the list. Its phones stay paired with it alone. The last
   * computer closes the account. When the relay cannot be reached (or no longer
   * lists this computer), only the local copy is dropped.
   */
  async leaveAccount(): Promise<void> {
    const state = this.account;
    if (!state) return;
    const doc = parseDoc(state.envelope.doc);
    const listed = this.state === "online" && this.relayAccount.exists && !this.accountError;
    if (listed) {
      if (doc.desktops.length === 1) {
        const reply = await this.request("account.delete");
        if (!reply.ok) throw new AccountError(reply.error || "The relay refused to close the account.");
      } else {
        await this.changeList({ leave: this.agentId });
      }
    }
    this.setAccount(null);
    this.joinRequests = [];
    this.accountError = undefined;
    this.log(`left account ${state.account}`);
    this.options.onChange?.();
  }

  private handleRelayFrame(bytes: Uint8Array): void {
    if (bytes.length < 1 + CLIENT_ID_BYTES) return;
    const kind = bytes[0];
    const clientId = bytes.slice(1, 1 + CLIENT_ID_BYTES);
    const key = Buffer.from(clientId).toString("hex");
    if (kind === KIND_OPEN) {
      this.sessions.get(key)?.close("replaced", false);
      let pending = 0;
      for (const session of this.sessions.values()) if (!session.transport || session.pairingCandidate || session.pendingDevice) pending += 1;
      const session = new PhoneSession(clientId, this);
      this.sessions.set(key, session);
      if (pending >= this.limits.maxPendingHandshakes) session.close("too many unauthenticated phones");
    } else if (kind === KIND_DATA) {
      this.sessions.get(key)?.receive(bytes.slice(1 + CLIENT_ID_BYTES));
    } else if (kind === KIND_CLOSE) {
      this.sessions.get(key)?.close("phone left", false);
    }
  }

  /** Tell the relay this phone proved itself, so its limits for strangers no longer apply. */
  private authenticated(session: PhoneSession): void {
    if (this.socket?.readyState !== 1) return;
    const out = new Uint8Array(1 + CLIENT_ID_BYTES);
    out[0] = KIND_AUTH;
    out.set(session.clientId, 1);
    this.socket.send(out);
  }

  sendToPhone(clientId: Uint8Array, payload: Uint8Array): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) return;
    const out = new Uint8Array(1 + CLIENT_ID_BYTES + payload.length);
    out[0] = KIND_DATA;
    out.set(clientId, 1);
    out.set(payload, 1 + CLIENT_ID_BYTES);
    socket.send(out);
  }

  forgetSession(session: PhoneSession, reason: string, notifyRelay: boolean): void {
    const key = Buffer.from(session.clientId).toString("hex");
    if (this.sessions.get(key) === session) this.sessions.delete(key);
    if (notifyRelay && this.socket?.readyState === 1) {
      // Only these mean "pair again" on the phone; anything else is worth reconnecting after.
      const notPaired = reason === "unknown device" || reason === "revoked";
      const out = new Uint8Array(1 + CLIENT_ID_BYTES + 1);
      out[0] = KIND_CLOSE;
      out.set(session.clientId, 1);
      out[1 + CLIENT_ID_BYTES] = notPaired ? 1 : 0;
      this.socket.send(out);
    }
    if (session.pairing) this.options.onChange?.();
    if (session.deviceId) this.log(`${session.peerDesktop ? "computer" : "phone"} ${session.peerDesktop ?? session.deviceId} left: ${reason}`);
    this.options.onChange?.();
  }

  private async staticKeyPair(): Promise<KeyPair> {
    this.staticKey ??= await keyPairFromPrivate(this.options.identity.noisePrivate);
    return this.staticKey;
  }

  async handlePhoneMessage(session: PhoneSession, bytes: Uint8Array): Promise<void> {
    if (!session.transport) return this.handshake(session, bytes);
    let plaintext: Uint8Array;
    try {
      plaintext = await session.transport.receive.decrypt(EMPTY, bytes);
    } catch {
      return session.close("bad ciphertext");
    }
    if (!session.deviceId && session.pendingDevice) {
      // The first valid frame proves the phone holds the keys of this session.
      const { id, name } = session.pendingDevice;
      session.pendingDevice = null;
      session.deviceId = id;
      clearTimeout(session.timer);
      this.touchDevice(id);
      this.authenticated(session);
      this.log(`${session.peerDesktop ? "computer" : "phone"} ${session.peerDesktop ?? id} (${name}) connected`);
      this.options.onChange?.();
    }
    if (!session.deviceId) {
      // Pairing: only a phone that holds the secret can produce this message.
      const candidate = session.pairingCandidate;
      if (!candidate || session.pairing) return;
      const frame = decodeFrame(plaintext);
      if (frame.type !== FrameType.PairRequest || candidate.pairing.used || candidate.pairing.expiresAt < Date.now()) {
        return session.close("unexpected pairing message");
      }
      candidate.pairing.used = true;
      let name = "Phone";
      try { name = cleanDeviceName(decodeJson<{ name?: unknown }>(frame.payload).name); } catch { /* keep default */ }
      session.pairingCandidate = null;
      session.pairing = { pairing: candidate.pairing, phoneKey: candidate.phoneKey, name, requestedAt: Date.now(), code: candidate.code };
      this.authenticated(session);
      this.log(`pairing request from "${name}"`);
      this.options.onChange?.();
      return;
    }
    const frame = decodeFrame(plaintext);
    this.handleFrame(session, frame.type, frame.stream, frame.payload);
  }

  private async handshake(session: PhoneSession, bytes: Uint8Array): Promise<void> {
    const mode = bytes[0];
    const prologue = relayPrologue(this.agentId);
    const s = await this.staticKeyPair();
    try {
      if (mode === MODE_SESSION) {
        const state = await HandshakeState.create({ pattern: "IK", initiator: false, prologue, s });
        await state.readMessage(bytes.subarray(1));
        const phoneKey = state.remoteStatic!;
        const deviceId = deviceIdFor(phoneKey);
        const device = readDevices(this.options.dir).find((d) => d.id === deviceId && d.publicKey === base64UrlEncode(phoneKey));
        // Not a phone: another computer of the account may connect with the key the signed list gives it.
        const peer = device ? null : this.peerByNoiseKey(base64UrlEncode(phoneKey));
        if (!device && !peer) {
          return session.close("unknown device");
        }
        session.transport = await this.finish(state, session);
        session.pendingDevice = { id: deviceId, name: device?.name ?? peer!.name };
        if (peer) {
          session.peerDesktop = peer.id;
          session.peerKey = peer.noiseKey;
        }
        return;
      }
      if (mode === MODE_PAIR) {
        const id = base64UrlEncode(bytes.subarray(1, 1 + PAIRING_ID_BYTES));
        const pairing = this.pairings.get(id);
        if (!pairing || pairing.used || pairing.expiresAt < Date.now()) {
          return session.close("no such pairing");
        }
        const state = await HandshakeState.create({ pattern: "IKpsk2", initiator: false, prologue, s, psk: pairing.secret });
        await state.readMessage(bytes.subarray(1 + PAIRING_ID_BYTES));
        session.transport = await this.finish(state, session);
        // Not a request yet: the phone proves the secret with its first transport message.
        // The handshake timer keeps running until then.
        session.pairingCandidate = { pairing, phoneKey: state.remoteStatic!, code: verificationCode(session.transport.handshakeHash) };
        return;
      }
      session.close("unknown mode");
    } catch (error) {
      session.close(error instanceof NoiseError ? "handshake failed" : `handshake error: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async finish(state: HandshakeState, session: PhoneSession): Promise<Transport> {
    const reply = await state.writeMessage(encodeJson({ v: 1 }));
    this.sendToPhone(session.clientId, reply);
    return state.split();
  }

  private touchDevice(deviceId: string): void {
    const devices = readDevices(this.options.dir);
    const device = devices.find((d) => d.id === deviceId);
    if (!device) return;
    device.lastSeenAt = new Date().toISOString();
    writeDevices(this.options.dir, devices);
  }

  private handleFrame(session: PhoneSession, type: number, streamId: number, payload: Uint8Array): void {
    if (type === FrameType.Ping) {
      void session.send(FrameType.Pong, streamId, payload);
      return;
    }
    if (type === FrameType.Cancel) {
      session.streams.get(streamId)?.controller.abort();
      session.streams.delete(streamId);
      return;
    }
    if (type === FrameType.RequestHead) {
      if (session.streams.has(streamId) || session.streams.size >= this.limits.maxStreams) {
        void session.send(FrameType.ResponseError, streamId, encodeJson({ message: "too many requests in flight" }));
        return;
      }
      const head = parseRequestHead(payload);
      if (!head) {
        void session.send(FrameType.ResponseError, streamId, encodeJson({ message: "malformed request" }));
        return;
      }
      session.streams.set(streamId, { head, ended: false, body: [], size: 0, controller: new AbortController() });
      return;
    }
    const stream = session.streams.get(streamId);
    if (!stream || stream.ended) return;
    if (type === FrameType.RequestBody) {
      stream.size += payload.length;
      if (stream.size > this.limits.maxRequestBody) {
        session.streams.delete(streamId);
        void session.send(FrameType.ResponseError, streamId, encodeJson({ message: "request body too large" }));
        return;
      }
      stream.body.push(payload.slice());
    } else if (type === FrameType.RequestEnd) {
      stream.ended = true;
      void this.replay(session, streamId, stream);
    }
  }

  private async replay(session: PhoneSession, streamId: number, stream: Stream): Promise<void> {
    const head = stream.head!;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const hasBody = head.method !== "GET" && head.method !== "HEAD" && stream.size > 0;
    let body: Uint8Array | undefined;
    if (hasBody) {
      body = new Uint8Array(stream.size);
      let offset = 0;
      for (const chunk of stream.body) {
        body.set(chunk, offset);
        offset += chunk.length;
      }
    }
    try {
      // Inside the try: a header the Fetch spec refuses (CR, LF) fails this one request.
      const headers = new Headers(sanitizeRequestHeaders(head.headers));
      headers.set(RELAY_MARK_HEADER, relayMarkSecret());
      headers.set(RELAY_DEVICE_HEADER, session.deviceId!);
      // Another computer of the account, not a phone (client headers named x-pi-relay-* were dropped above).
      if (session.peerDesktop) headers.set(RELAY_PEER_HEADER, session.peerDesktop);
      const response = await fetchImpl(`${this.options.localOrigin()}${head.url}`, {
        method: head.method,
        headers,
        body: body as BodyInit | undefined,
        redirect: "manual",
        signal: stream.controller.signal,
      });
      await session.send(FrameType.ResponseHead, streamId, encodeJson({
        status: response.status,
        headers: sanitizeResponseHeaders(response.headers),
      }));
      if (response.body) {
        const reader = response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (let offset = 0; offset < value.length; offset += MAX_FRAME_PAYLOAD) {
              await this.waitForBuffer(stream.controller.signal);
              await session.send(FrameType.ResponseBody, streamId, value.subarray(offset, offset + MAX_FRAME_PAYLOAD));
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      await session.send(FrameType.ResponseEnd, streamId);
    } catch (error) {
      if (!stream.controller.signal.aborted) {
        await session.send(FrameType.ResponseError, streamId, encodeJson({ message: error instanceof Error ? error.message : String(error) }));
      }
    } finally {
      if (session.streams.get(streamId) === stream) session.streams.delete(streamId);
    }
  }

  /** Hold a response while the relay socket has too much queued, so one big download cannot balloon memory. */
  private async waitForBuffer(signal: AbortSignal): Promise<void> {
    while (this.socket && this.socket.bufferedAmount > SEND_BUFFER_LIMIT && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (signal.aborted) throw new Error("cancelled");
  }

  // ---- pairing and devices, driven by local-only settings routes ----

  createPairing(): { id: string; url: string; expiresAt: number } {
    // One live QR at a time: a new one retires any older code nobody has used yet.
    for (const [id, pairing] of this.pairings) if (!pairing.used || pairing.expiresAt < Date.now()) this.pairings.delete(id);
    const now = Date.now();
    const id = base64UrlEncode(randomBytes(PAIRING_ID_BYTES));
    const secret = new Uint8Array(randomBytes(32));
    const expiresAt = now + PAIRING_TTL_MS;
    this.pairings.set(id, { id, secret, expiresAt, used: false });
    const ticket = base64UrlEncode(encodeJson({
      v: 1,
      r: this.config.url,
      a: this.agentId,
      k: base64UrlEncode(this.options.identity.noisePublic),
      i: id,
      s: base64UrlEncode(secret),
    }));
    // The fragment never reaches the entry host or the relay.
    return { id, url: `${this.config.entryUrl}/__shell/#pair=${ticket}`, expiresAt };
  }

  pendingPairings(): PendingPairing[] {
    const out: PendingPairing[] = [];
    for (const session of this.sessions.values()) {
      if (!session.pairing) continue;
      out.push({
        id: session.pairing.pairing.id,
        name: session.pairing.name,
        deviceId: deviceIdFor(session.pairing.phoneKey),
        requestedAt: session.pairing.requestedAt,
        code: session.pairing.code,
      });
    }
    return out;
  }

  private findPairingSession(id: string): PhoneSession | undefined {
    return [...this.sessions.values()].find((session) => session.pairing?.pairing.id === id);
  }

  async approvePairing(id: string): Promise<PairedDevice | null> {
    const session = this.findPairingSession(id);
    if (!session?.pairing || session.pairing.pairing.expiresAt < Date.now()) return null;
    const { phoneKey, name } = session.pairing;
    const device: PairedDevice = {
      id: deviceIdFor(phoneKey),
      name,
      publicKey: base64UrlEncode(phoneKey),
      pairedAt: new Date().toISOString(),
    };
    if (this.account) {
      // On an account the phone goes onto the shared list, so every computer on it lets it in.
      await this.changeList({ addDevices: [device] });
    } else {
      const devices = readDevices(this.options.dir).filter((d) => d.id !== device.id);
      writeDevices(this.options.dir, [...devices, device]);
    }
    await session.send(FrameType.PairResult, 0, encodeJson({ ok: true, deviceId: device.id }));
    session.pairing = null;
    session.close("paired");
    this.log(`paired "${name}" (${device.id})`);
    return device;
  }

  async denyPairing(id: string): Promise<boolean> {
    const session = this.findPairingSession(id);
    if (!session) return false;
    await session.send(FrameType.PairResult, 0, encodeJson({ ok: false, reason: "denied" }));
    session.pairing = null;
    session.close("pairing denied");
    return true;
  }

  devices(): PairedDevice[] {
    return readDevices(this.options.dir);
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    const devices = readDevices(this.options.dir);
    const remaining = devices.filter((d) => d.id !== deviceId);
    if (remaining.length === devices.length) return false;
    // On an account: off the shared list first, so the other computers drop the phone too.
    if (this.account) await this.changeList({ removeDevice: deviceId });
    writeDevices(this.options.dir, remaining);
    // Including a phone that has finished the handshake but not yet sent its first frame.
    for (const session of [...this.sessions.values()]) {
      if (session.deviceId === deviceId || session.pendingDevice?.id === deviceId) session.close("revoked");
    }
    this.log(`revoked ${deviceId}`);
    return true;
  }

  /** Whether a device is still paired (push subscriptions check this on each send). */
  isDevicePaired(deviceId: string): boolean {
    return readDevices(this.options.dir).some((d) => d.id === deviceId);
  }
}
