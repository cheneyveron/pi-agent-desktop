import { defaultAgentDir as getAgentDir } from "../agent-dir";
import { RelayConnector } from "./connector";
import { hostname } from "node:os";
import { parseDoc, parseJoinToken, readAccountState, readPendingJoin, writePendingJoin } from "./account";
import type { AccountSnapshot } from "./connector";
import { PeerProxy, rememberPeerPort, rememberedPeerPort } from "./peer-proxy";
import { agentIdFor, cleanDeviceName, loadOrCreateIdentity, readDevices, readRelayConfig, relayDir, writeRelayConfig } from "./store";

/**
 * The one relay connector of this server process, on globalThis so a hot
 * reload does not start a second connection (same reason as the session
 * registry in rpc-manager.ts).
 */

type RelayGlobal = typeof globalThis & {
  __piRelayConnector?: RelayConnector | null;
  __piRelayStarting?: Promise<RelayConnector | null>;
  __piRelayPeers?: Map<string, Promise<PeerProxy>>;
};
const relayGlobal = globalThis as RelayGlobal;

export function relayFilesDir(): string {
  return relayDir(getAgentDir());
}

/** This server, as the connector reaches it. Next sets PORT for `dev` and `start`; the desktop shell sets it too. */
export function relayLocalOrigin(): string {
  return `http://127.0.0.1:${process.env.PORT || "30141"}`;
}

export function getRelayConnector(): RelayConnector | null {
  return relayGlobal.__piRelayConnector ?? null;
}

/** (Re)start the connector from relay.json; stops it when the relay is off or unset. */
export function restartRelayFromConfig(): Promise<RelayConnector | null> {
  const previous = relayGlobal.__piRelayStarting ?? Promise.resolve(null);
  const next = previous.catch(() => null).then(async () => {
    relayGlobal.__piRelayConnector?.stop();
    relayGlobal.__piRelayConnector = null;
    const dir = relayFilesDir();
    const config = readRelayConfig(dir);
    if (!config?.enabled) return null;
    const identity = await loadOrCreateIdentity(dir);
    const connector = new RelayConnector({
      dir,
      config,
      identity,
      localOrigin: relayLocalOrigin,
      log: (line) => console.log(line),
    });
    connector.start();
    relayGlobal.__piRelayConnector = connector;
    return connector;
  });
  relayGlobal.__piRelayStarting = next;
  return next;
}

/** Whether a relay device id is still paired (push subscriptions check it on each send). */
export function isRelayDevicePaired(deviceId: string): boolean {
  return readDevices(relayFilesDir()).some((device) => device.id === deviceId);
}

/** A name for this computer on the account's list: its host name, without the local-network suffix. */
export function suggestedComputerName(): string {
  return cleanDeviceName(hostname().replace(/\.(local|lan|home|localdomain)$/i, "")).slice(0, 40) || "Computer";
}

/**
 * The device account for Settings. With the relay off there is no connector, so
 * the list this computer keeps on disk is shown as it was last seen.
 */
export async function relayAccountSnapshot(local: boolean): Promise<AccountSnapshot> {
  const connector = getRelayConnector();
  if (connector) return connector.accountSnapshot(local);
  const dir = relayFilesDir();
  const state = readAccountState(dir);
  const waiting = readPendingJoin(dir);
  if (!state) {
    return {
      supported: false, exists: false, joined: false, desktops: [], requests: [],
      ...(waiting ? { waiting: { name: waiting.name, requestedAt: waiting.requestedAt } } : {}),
    };
  }
  const self = agentIdFor((await loadOrCreateIdentity(dir)).signingPublicSpki);
  return {
    supported: false,
    exists: true,
    joined: true,
    id: state.account,
    desktops: parseDoc(state.envelope.doc).desktops.map((desktop) => ({
      id: desktop.id, name: desktop.name, self: desktop.id === self, online: false, addedAt: desktop.addedAt,
    })),
    requests: [],
  };
}

/** The Web Push key pair the computers of this device account share; null on a computer on its own. */
export function accountVapidKeys(): { publicKey: string; privateKey: string } | null {
  try {
    return readAccountState(relayFilesDir())?.secrets.vapid ?? null;
  } catch {
    return null;
  }
}

/** The one proxy to a computer of this device account: its port for the window, its session for this server. */
async function relayPeerProxy(id: string): Promise<{ proxy: PeerProxy; name: string } | null> {
  const target = await getRelayConnector()?.peerTarget(id);
  if (!target) return null;
  const peers = relayGlobal.__piRelayPeers ??= new Map();
  let opening = peers.get(id);
  if (!opening) {
    const dir = relayFilesDir();
    opening = (async () => {
      const proxy = new PeerProxy({
        // Asked again for every connection: the list and the relay may have changed since.
        target: async () => (await getRelayConnector()?.peerTarget(id)) ?? null,
        preferredPort: rememberedPeerPort(dir, id),
        log: (line) => console.log(line),
      });
      rememberPeerPort(dir, id, await proxy.listen());
      return proxy;
    })();
    peers.set(id, opening);
    opening.catch(() => { if (peers.get(id) === opening) peers.delete(id); });
  }
  return { proxy: await opening, name: target.name };
}

/**
 * Open another computer of this device account for the desktop window: a port on
 * 127.0.0.1 whose requests travel to that computer through the encrypted relay
 * (lib/relay/peer-proxy.ts). Null when it is not on the list, or the relay is off.
 */
export async function openRelayPeer(id: string): Promise<{ url: string; name: string } | null> {
  const opened = await relayPeerProxy(id);
  return opened ? { url: `http://127.0.0.1:${opened.proxy.port}/`, name: opened.name } : null;
}

export interface PeerAnswer {
  status: number;
  headers: [string, string][];
  body: ReadableStream<Uint8Array>;
}

/**
 * One request from this server to another computer of the device account,
 * through the encrypted relay. Null when that computer is not on the list (or
 * the relay is off); throws PeerUnavailableError when it cannot be reached.
 * The other computer sees a request from a computer of its account, never a
 * local one.
 */
export async function requestRelayPeer(
  id: string,
  head: { method: string; url: string; headers?: [string, string][] },
  body?: Uint8Array,
  signal?: AbortSignal,
): Promise<PeerAnswer | null> {
  const opened = await relayPeerProxy(id);
  if (!opened) return null;
  return opened.proxy.request({ method: head.method, url: head.url, headers: head.headers ?? [] }, body, signal);
}

/** `requestRelayPeer` for a small JSON answer; null when the peer is unknown, unreachable, or answers anything but 200 JSON. */
export async function fetchRelayPeerJson(id: string, url: string, options: { timeoutMs?: number; maxBytes?: number } = {}): Promise<unknown | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const answer = await requestRelayPeer(id, { method: "GET", url, headers: [["accept", "application/json"]] }, undefined, controller.signal);
    if (!answer) return null;
    if (answer.status !== 200) {
      await answer.body.cancel().catch(() => undefined);
      return null;
    }
    const limit = options.maxBytes ?? 32 * 1024 * 1024;
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = answer.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type JoinStart = "requested" | "invalid" | "already-joined";

/**
 * Ask to join the device account a join token names: point this computer at the
 * token's relay and leave the request on disk for the connector, which sends it
 * until a computer of the account answers. Nothing is trusted yet; that happens
 * when one of them allows it.
 */
export function startJoinFromToken(tokenText: unknown, name: string): JoinStart {
  const token = parseJoinToken(tokenText);
  if (!token) return "invalid";
  const dir = relayFilesDir();
  if (readAccountState(dir)) return "already-joined";
  // The token names the relay too, so a new computer needs nothing else.
  const previous = readRelayConfig(dir);
  writeRelayConfig(dir, {
    enabled: true,
    url: token.relayUrl,
    entryUrl: token.entryUrl,
    ...(previous?.url === token.relayUrl && previous.adminToken ? { adminToken: previous.adminToken } : {}),
  });
  writePendingJoin(dir, { account: token.account, joinSecret: token.joinSecret, name: cleanDeviceName(name), requestedAt: new Date().toISOString() });
  return "requested";
}

/**
 * A server without a window (Docker, a remote host) joins with
 * PI_RELAY_JOIN_TOKEN: there is no local Settings page to paste the token into.
 * It only asks; a computer already on the account still has to allow it. Read
 * at startup, before the connector starts. PI_RELAY_COMPUTER_NAME names it on the list.
 */
export function applyJoinTokenFromEnvironment(env: NodeJS.ProcessEnv = process.env): JoinStart | "unset" | "pending" {
  const text = env.PI_RELAY_JOIN_TOKEN?.trim();
  // Out of the environment once read: every child process (the agent's shell, MCP
  // servers) inherits it, and one `env` would put the token in a transcript.
  delete env.PI_RELAY_JOIN_TOKEN;
  if (!text) return "unset";
  const token = parseJoinToken(text);
  if (!token) {
    console.error("[relay] PI_RELAY_JOIN_TOKEN is not a join token; copy it again from a computer of the device group.");
    return "invalid";
  }
  const dir = relayFilesDir();
  if (readAccountState(dir)) return "already-joined";
  // Already asking with this token: keep the request (and its date) as it is.
  const pending = readPendingJoin(dir);
  if (pending?.account === token.account && pending.joinSecret === token.joinSecret) return "pending";
  const result = startJoinFromToken(text, env.PI_RELAY_COMPUTER_NAME?.trim() || suggestedComputerName());
  if (result === "requested") console.log("[relay] asked to join the device group from PI_RELAY_JOIN_TOKEN; allow this computer on one that is already in it.");
  return result;
}
