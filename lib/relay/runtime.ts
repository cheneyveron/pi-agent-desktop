import { defaultAgentDir as getAgentDir } from "../agent-dir";
import { RelayConnector } from "./connector";
import { hostname } from "node:os";
import { parseDoc, readAccountState, readPendingJoin } from "./account";
import type { AccountSnapshot } from "./connector";
import { agentIdFor, cleanDeviceName, loadOrCreateIdentity, readDevices, readRelayConfig, relayDir } from "./store";

/**
 * The one relay connector of this server process, on globalThis so a hot
 * reload does not start a second connection (same reason as the session
 * registry in rpc-manager.ts).
 */

type RelayGlobal = typeof globalThis & {
  __piRelayConnector?: RelayConnector | null;
  __piRelayStarting?: Promise<RelayConnector | null>;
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
