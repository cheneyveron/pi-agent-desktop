import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Credential } from "@earendil-works/pi-ai";
import { invalidateModelsCache } from "./models-cache";
import { relayPeerOf } from "./relay/mark";
import { fetchRelayPeerJson, getRelayConnector, suggestedComputerName } from "./relay/runtime";
import {
  parseModelSettings,
  sha256,
  shareableCredential,
  SharedModels,
  type ModelSettings,
  type SharedModelsBundle,
} from "./shared-models";

/**
 * `SharedModels` wired to this server: the relay for asking the other computer,
 * pi's settings file for the enabled models and the default. On globalThis so
 * the route handlers and the model runtime (separate module instances in one
 * process) share what was fetched.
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
  // All four keys, every time: a key the other computer does not set (or this one
  // did not, when going back) must leave the file, or the last value would stay.
  // The setters store what they are given, and an undefined field is dropped when
  // the file is written.
  manager.setDefaultProvider(settings.defaultProvider as string);
  manager.setDefaultModel(settings.defaultModel as string);
  manager.setDefaultThinkingLevel(settings.defaultThinkingLevel as Parameters<SettingsManager["setDefaultThinkingLevel"]>[0]);
  manager.setEnabledModels(settings.enabledModels);
  await manager.flush();
  const errors = manager.drainErrors();
  if (errors.length > 0) throw errors[0].error;
}

export function sharedModels(): SharedModels {
  return globalThis.__piWebSharedModels ??= new SharedModels({
    dir: join(getAgentDir(), "pi-web"),
    fetchBundle: (source) => fetchRelayPeerJson(source, "/api/models/shared", { timeoutMs: 20_000, maxBytes: 8 * 1024 * 1024 }),
    fetchStore: async (source) => {
      const answer = await fetchRelayPeerJson(source, "/api/models/shared/store", { timeoutMs: 60_000, maxBytes: 2 * MAX_FILE });
      return isRecord(answer) && typeof answer.text === "string" ? answer.text : null;
    },
    readSettings: () => globalModelSettings(getAgentDir()),
    writeSettings: (settings) => writeGlobalModelSettings(getAgentDir(), settings),
    changed: (kind) => {
      invalidateModelsCache();
      // The shared runtime keeps the paths it was built with; only a change of
      // mode moves them (a rebuild runs every extension, so not for new data).
      if (kind === "mode") globalThis.__piWebSharedModelRuntime = undefined;
    },
  });
}

/** The 409 for a route that would change models here while they come from another computer; null otherwise. */
export function sharedModelsWriteBlock(): Response | null {
  const state = sharedModels().state();
  if (!state) return null;
  return Response.json(
    {
      error: `This computer takes its models from ${state.sourceName || "another computer"}. Change them there, or switch back to this computer's own models in Settings.`,
      sharedModelsSource: state.source,
    },
    { status: 409, headers: { "Cache-Control": "no-store" } },
  );
}

/** For the two routes that give this computer's models away: who may ask, and that it has models of its own to give. */
export function sharedModelsRefusal(req: Request): Response | null {
  // Only another computer of the device group, through its encrypted session:
  // never a page, a phone, or anything on this computer (lib/relay/mark.ts).
  if (!relayPeerOf(req)) return Response.json({ error: "Not found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
  // A computer that takes its models from elsewhere has none of its own to pass
  // on, and passing on another computer's would hide where a sign-in lives.
  const state = sharedModels().state();
  if (state) {
    return Response.json(
      { error: `This computer takes its models from ${state.sourceName || "another computer"}. Choose that computer instead.`, follows: state.source },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }
  return null;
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

/** This computer's catalogs file as text, for a computer that follows it. */
export function sharedModelsStoreText(agentDir = getAgentDir()): string | null {
  return readText(join(agentDir, "models-store.json"));
}

/**
 * What this computer gives a computer of its device group that takes its models
 * from here. Sign-ins that would run out soon are refreshed first, here, where
 * the refresh token lives; the token itself never leaves.
 */
export async function buildSharedModelsBundle(agentDir = getAgentDir()): Promise<SharedModelsBundle> {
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
  const credentials: Record<string, Credential> = {};
  for (const [provider, entry] of Object.entries(stored)) {
    const credential = shareableCredential(entry);
    if (credential) credentials[provider] = credential;
  }
  const store = sharedModelsStoreText(agentDir);
  const own = getRelayConnector()?.accountPeers();
  return {
    v: 1,
    computer: own?.desktops.find((desktop) => desktop.id === own.self)?.name ?? suggestedComputerName(),
    credentials,
    modelsJson: readText(join(agentDir, "models.json")),
    modelsStoreHash: store === null ? null : sha256(store),
    settings: globalModelSettings(agentDir),
  };
}
