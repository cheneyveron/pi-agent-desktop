import { existsSync, lstatSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Credential } from "@earendil-works/pi-ai";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { invalidateModelsCache } from "./models-cache";
import { applyStoredApiKeys, removeStoredCredentialIfType } from "./provider-credential-store";
import { readAccountState } from "./relay/account";
import { relayPeerOf } from "./relay/mark";
import { fetchRelayPeerJson, getRelayConnector, relayFilesDir, requestRelayPeer, suggestedComputerName } from "./relay/runtime";
import {
  parseModelSettings,
  sha256,
  shareableSignIn,
  SharedModels,
  type LocalModelFiles,
  type LocalModels,
  type ModelSettings,
  type SharedGroup,
} from "./shared-models";

/**
 * `SharedModels` wired to this server: the relay for asking the other computers
 * of the device group, and this computer's own auth.json, models.json,
 * models-store.json and settings.json as the files the set lives in. On
 * globalThis so the route handlers and the model runtime (separate module
 * instances in one process) share one.
 */

declare global {
  var __piWebSharedModels: SharedModels | undefined;
}

/** A sign-in handed to another computer is good for at least this long. */
const SHARE_VALIDITY_MS = 20 * 60_000;
const MAX_FILE = 32 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function globalModelSettings(agentDir: string): ModelSettings {
  return parseModelSettings(SettingsManager.create(agentDir, agentDir).getGlobalSettings());
}

async function writeGlobalModelSettings(agentDir: string, settings: ModelSettings): Promise<void> {
  const manager = SettingsManager.create(agentDir, agentDir);
  const loadError = manager.drainErrors().find((entry) => entry.scope === "global");
  if (loadError) throw loadError.error;
  // All four keys, every time: a key the set does not have must leave the file,
  // or the last value would stay. The setters store what they are given, and an
  // undefined field is dropped when the file is written.
  manager.setDefaultProvider(settings.defaultProvider as string);
  manager.setDefaultModel(settings.defaultModel as string);
  manager.setDefaultThinkingLevel(settings.defaultThinkingLevel as Parameters<SettingsManager["setDefaultThinkingLevel"]>[0]);
  manager.setEnabledModels(settings.enabledModels);
  await manager.flush();
  const errors = manager.drainErrors();
  if (errors.length > 0) throw errors[0].error;
}

function readText(path: string): string | null {
  try {
    if (!existsSync(path)) return null;
    const text = readFileSync(path, "utf8");
    return text.length <= MAX_FILE ? text : null;
  } catch {
    return null;
  }
}

function storedCredentials(authPath: string): Record<string, unknown> {
  const text = readText(authPath)?.replace(/^\uFEFF/, "");
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Write through a symbolic link (a dotfiles setup) instead of replacing it; null removes the file. */
function writeModelFile(path: string, text: string | null): void {
  if (text === null) {
    rmSync(path, { force: true });
    return;
  }
  let target = path;
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) target = realpathSync(path);
  writePrivateFileAtomicSync(target, text);
}

/** This computer's own model files (lib/shared-models.ts, `LocalModelFiles`). */
export function localModelFiles(agentDir: () => string = getAgentDir): LocalModelFiles {
  // The catalogs file can be megabytes: hashed again only when it changed.
  let storeHash: { stamp: string; hash: string | null } | null = null;
  const hashOfStore = (path: string): string | null => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (storeHash?.stamp === stamp) return storeHash.hash;
    const text = readText(path);
    storeHash = { stamp, hash: text === null ? null : sha256(text) };
    return storeHash.hash;
  };
  return {
    read(): LocalModels {
      const dir = agentDir();
      const apiKeys: Record<string, Credential> = {};
      const signedIn: string[] = [];
      for (const [provider, entry] of Object.entries(storedCredentials(join(dir, "auth.json")))) {
        if (isRecord(entry) && entry.type === "api_key") apiKeys[provider] = entry as unknown as Credential;
        else signedIn.push(provider);
      }
      return {
        apiKeys,
        signedIn,
        modelsJson: readText(join(dir, "models.json")),
        modelsStoreHash: hashOfStore(join(dir, "models-store.json")),
        settings: globalModelSettings(dir),
      };
    },
    writeApiKeys: (set, remove) => applyStoredApiKeys(set, remove, join(agentDir(), "auth.json")),
    writeModelsJson: (text) => writeModelFile(join(agentDir(), "models.json"), text),
    writeModelsStore: (text) => writeModelFile(join(agentDir(), "models-store.json"), text),
    writeSettings: (settings) => writeGlobalModelSettings(agentDir(), settings),
    signIns: () => ownSignIns(agentDir()),
  };
}

/**
 * This computer's own sign-ins for a computer of its group that has none for
 * that provider. One that would run out soon is renewed first, here, where the
 * refresh token lives; the refresh token itself never leaves.
 */
async function ownSignIns(agentDir: string): Promise<Record<string, Credential>> {
  const authPath = join(agentDir, "auth.json");
  let stored = storedCredentials(authPath);
  const soon = Date.now() + SHARE_VALIDITY_MS;
  const expiring = Object.entries(stored)
    .filter(([, credential]) => isRecord(credential) && credential.type === "oauth" && typeof credential.expires === "number" && credential.expires < soon)
    .map(([provider]) => provider);
  if (expiring.length > 0) {
    try {
      const { getModelRuntimeWithExtensions } = await import("./model-runtime");
      const runtime = await getModelRuntimeWithExtensions();
      // One at a time fails alone: a provider that is signed out must not hold back the others.
      await Promise.all(expiring.map((provider) => runtime.getAuth(provider, { minOAuthValidityMs: SHARE_VALIDITY_MS }).catch(() => undefined)));
      stored = storedCredentials(authPath);
    } catch { /* hand out what is stored; the other computer reports what has run out */ }
  }
  const signIns: Record<string, Credential> = {};
  for (const [provider, entry] of Object.entries(stored)) {
    const credential = shareableSignIn(entry);
    if (credential) signIns[provider] = credential;
  }
  return signIns;
}

/**
 * This computer's device group now. Null: it is in none. Undefined: it is in
 * one, but the relay connection that knows who else is there is not up.
 */
export function currentSharedGroup(): SharedGroup | null | undefined {
  const account = readAccountState(relayFilesDir());
  if (!account) return null;
  const peers = getRelayConnector()?.accountPeers();
  if (!peers?.self || !peers.desktops.some((desktop) => desktop.id === peers.self)) return undefined;
  return {
    id: account.account,
    self: peers.self,
    name: peers.desktops.find((desktop) => desktop.id === peers.self)?.name ?? suggestedComputerName(),
    peers: peers.desktops.filter((desktop) => desktop.id !== peers.self).map(({ id, name, online }) => ({ id, name, online })),
  };
}

export function sharedModels(): SharedModels {
  return globalThis.__piWebSharedModels ??= new SharedModels({
    dir: join(getAgentDir(), "pi-web"),
    group: currentSharedGroup,
    fetchAnswer: (peer) => fetchRelayPeerJson(peer, "/api/models/shared", { timeoutMs: 20_000, maxBytes: 16 * 1024 * 1024 }),
    fetchStore: async (peer) => {
      const answer = await fetchRelayPeerJson(peer, "/api/models/shared/store", { timeoutMs: 60_000, maxBytes: 2 * MAX_FILE });
      return isRecord(answer) && typeof answer.text === "string" ? answer.text : null;
    },
    poke: (peer) => {
      void requestRelayPeer(peer, { method: "POST", url: "/api/models/shared", headers: [["content-length", "0"]] })
        .then((answer) => answer?.body.cancel())
        .catch(() => undefined);
    },
    local: localModelFiles(),
    changed: (kind) => {
      invalidateModelsCache();
      // The shared runtime keeps the credential store it was built with; only
      // starting or stopping changes it (a rebuild runs every extension, so not for new values).
      if (kind === "mode") globalThis.__piWebSharedModelRuntime = undefined;
    },
  });
}

/**
 * After a route changed this computer's keys, models or model choices: when
 * the group shares them, the other computers hear of it now.
 */
export function sharedModelsChangedHere(): void {
  const shared = sharedModels();
  if (shared.isOn()) shared.syncSoon();
}

/** For the routes only another computer of the device group may call, through its encrypted session: the 404 for anybody else. */
export function sharedModelsPeerOnly(req: Request): Response | null {
  // Never a page, a phone, or anything on this computer (lib/relay/mark.ts).
  if (relayPeerOf(req)) return null;
  return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
}

/** This computer's catalogs file as text, for a computer of the group that is taking that value. */
export function sharedModelsStoreText(agentDir = getAgentDir()): string | null {
  return readText(join(agentDir, "models-store.json"));
}

/**
 * Sign out of `provider` on the computer this one borrows that sign-in from.
 * Resolves to that computer's name when it did, null when this computer
 * borrows none for it, and throws when that computer could not be asked.
 */
export async function signOutWhereBorrowed(provider: string): Promise<string | null> {
  const shared = sharedModels();
  const from = shared.borrowedFrom(provider);
  if (!from) return null;
  const body = new TextEncoder().encode(JSON.stringify({ provider }));
  const answer = await requestRelayPeer(
    from.id,
    { method: "POST", url: "/api/models/shared/sign-out", headers: [["content-type", "application/json"], ["content-length", String(body.length)]] },
    body,
  ).catch(() => null);
  const ok = answer?.status === 200;
  await answer?.body.cancel().catch(() => undefined);
  if (!ok) throw new Error(`The sign-in for ${provider} is on ${from.name || "another computer"}, which could not be reached. Sign out there, or try again when it is online.`);
  await shared.sync(0);
  return from.name;
}

/** The other half of `signOutWhereBorrowed`, on the computer that holds the sign-in. */
export async function signOutForGroup(provider: string): Promise<void> {
  await removeStoredCredentialIfType(provider, "oauth");
  invalidateModelsCache();
}
