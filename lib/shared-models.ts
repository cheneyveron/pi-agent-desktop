import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import type { CreateModelRuntimeOptions } from "@earendil-works/pi-coding-agent";
import { writePrivateFileAtomicSync } from "./atomic-file";

/**
 * One set of models for the device group (docs/remote-relay.md, "Shared models").
 *
 * A computer may take its models from another computer of its device group:
 * that computer's sign-ins and API keys, its custom providers (models.json),
 * its downloaded catalogs, and which models are enabled and the default. The
 * other computer stays the only place where any of that is changed.
 *
 * Subscription sign-ins are not copied. Their refresh tokens are single-use, so
 * two computers refreshing would sign each other out. The computer that holds
 * the sign-in keeps refreshing it and hands out the current access token on
 * request; this one never sees a refresh token and asks again before the token
 * it has runs out.
 *
 * Everything travels through the encrypted relay session between the two
 * computers. What arrives is kept under `<agent dir>/pi-web/shared-models/`
 * (private files), so sessions keep working through a restart while the other
 * computer is briefly away, for as long as the tokens last.
 */

type CredentialStore = NonNullable<CreateModelRuntimeOptions["credentials"]>;

/** The settings.json keys that are part of "the models": which are shown, and the default. */
export interface ModelSettings {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  enabledModels?: string[];
}

export interface SharedModelsBundle {
  v: 1;
  /** The name of the computer that answered, for messages. */
  computer: string;
  credentials: Record<string, Credential>;
  /** That computer's models.json as it is on disk, or null when it has none. */
  modelsJson: string | null;
  /** sha256 of its models-store.json (downloaded catalogs), or null when it has none. */
  modelsStoreHash: string | null;
  settings: ModelSettings;
}

export interface SharedModelsState {
  /** The computer of the device group the models come from. */
  source: string;
  sourceName: string;
  /** This computer's own values, put back when it stops following. */
  previous: ModelSettings;
  /** What was last written to settings.json from the other computer, to write only changes. */
  applied?: ModelSettings;
}

export interface SharedModelsStatus {
  /** Epoch ms of the last answer from the other computer; null before the first. */
  syncedAt: number | null;
  /** Why the last try failed; null after a success. */
  error: string | null;
}

const MAX_MODELS_JSON = 4 * 1024 * 1024;
const MAX_STORE = 32 * 1024 * 1024;
const COMPUTER_ID = /^[A-Za-z0-9_-]{16,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCredential(value: unknown): Credential | null {
  if (!isRecord(value)) return null;
  if (value.type === "api_key") {
    if (value.key !== undefined && typeof value.key !== "string") return null;
    if (value.env !== undefined && !isRecord(value.env)) return null;
    return value as unknown as Credential;
  }
  if (value.type === "oauth") {
    if (typeof value.access !== "string" || typeof value.expires !== "number" || !Number.isFinite(value.expires)) return null;
    // Whatever was sent, this computer keeps no refresh token: it must never be the one to refresh.
    return { ...value, refresh: "" } as unknown as Credential;
  }
  return null;
}

export function parseModelSettings(value: unknown): ModelSettings {
  if (!isRecord(value)) return {};
  const out: ModelSettings = {};
  if (typeof value.defaultProvider === "string" && value.defaultProvider) out.defaultProvider = value.defaultProvider.slice(0, 256);
  if (typeof value.defaultModel === "string" && value.defaultModel) out.defaultModel = value.defaultModel.slice(0, 256);
  if (typeof value.defaultThinkingLevel === "string" && value.defaultThinkingLevel) out.defaultThinkingLevel = value.defaultThinkingLevel.slice(0, 32);
  if (Array.isArray(value.enabledModels)) {
    out.enabledModels = value.enabledModels.filter((entry): entry is string => typeof entry === "string" && entry.length <= 512).slice(0, 5000);
  }
  return out;
}

/** What another computer sent, or null when it is not a bundle this version understands. */
export function parseSharedModelsBundle(value: unknown): SharedModelsBundle | null {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.credentials)) return null;
  const credentials: Record<string, Credential> = {};
  for (const [provider, entry] of Object.entries(value.credentials)) {
    if (!provider || provider.length > 256) continue;
    const credential = parseCredential(entry);
    if (credential) credentials[provider] = credential;
  }
  const modelsJson = typeof value.modelsJson === "string" && value.modelsJson.length <= MAX_MODELS_JSON ? value.modelsJson : null;
  if (typeof value.modelsJson === "string" && modelsJson === null) return null;
  return {
    v: 1,
    computer: typeof value.computer === "string" ? value.computer.slice(0, 80) : "",
    credentials,
    modelsJson,
    modelsStoreHash: typeof value.modelsStoreHash === "string" && /^[0-9a-f]{64}$/.test(value.modelsStoreHash) ? value.modelsStoreHash : null,
    settings: parseModelSettings(value.settings),
  };
}

/** A sign-in or key as another computer of the group may have it: never the refresh token. */
export function shareableCredential(value: unknown): Credential | null {
  return parseCredential(value);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function sameSettings(a: ModelSettings | undefined, b: ModelSettings): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b);
}

export class SharedModelsError extends Error {}

export interface SharedModelsDeps {
  /** `<agent dir>/pi-web`. */
  dir: string;
  /** `GET /api/models/shared` of that computer, as parsed JSON; null when it cannot be reached or refuses. */
  fetchBundle(source: string): Promise<unknown | null>;
  /** `GET /api/models/shared/store` of that computer: its models-store.json; null when unavailable. */
  fetchStore(source: string): Promise<string | null>;
  readSettings(): ModelSettings | Promise<ModelSettings>;
  /** Write these keys to the global settings.json; an absent `enabledModels` clears it. */
  writeSettings(settings: ModelSettings): Promise<void>;
  /**
   * After what the model lists are built from changed. "mode": this computer
   * started or stopped following, so the files the model runtime reads moved;
   * "data": the other computer's answer differs from the last one.
   */
  changed?(kind: "mode" | "data"): void;
  now?(): number;
}

const FRESH_MS = 60_000;
const RETRY_AFTER_FAILURE_MS = 30_000;
const MIN_FORCED_GAP_MS = 2_000;
/** The SDK refreshes a sign-in with less than this left (pi-ai, auth/resolve.js). */
const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60_000;

/** This computer's side of taking its models from another computer. */
export class SharedModels {
  private readonly deps: SharedModelsDeps;
  private stateCache: SharedModelsState | null | undefined;
  private credentials: Record<string, Credential> | null = null;
  private syncedAt: number | null = null;
  private attemptedAt = 0;
  private failed = false;
  private error: string | null = null;
  private inflight: Promise<boolean> | null = null;

  constructor(deps: SharedModelsDeps) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get stateFile(): string { return join(this.deps.dir, "shared-models.json"); }
  private get mirrorDir(): string { return join(this.deps.dir, "shared-models"); }
  private get credentialsFile(): string { return join(this.mirrorDir, "credentials.json"); }
  /** The other computer's models.json, where the model runtime reads it. Its catalogs sit beside it. */
  get modelsPath(): string { return join(this.mirrorDir, "models.json"); }
  get modelsStorePath(): string { return join(this.mirrorDir, "models-store.json"); }
  private get storeHashFile(): string { return join(this.mirrorDir, "models-store.sha256"); }

  /** Which computer the models come from; null when they are this computer's own. */
  state(): SharedModelsState | null {
    if (this.stateCache !== undefined) return this.stateCache;
    let state: SharedModelsState | null = null;
    try {
      const value: unknown = JSON.parse(readFileSync(this.stateFile, "utf8"));
      if (isRecord(value) && typeof value.source === "string" && COMPUTER_ID.test(value.source)) {
        state = {
          source: value.source,
          sourceName: typeof value.sourceName === "string" ? value.sourceName.slice(0, 80) : "",
          previous: parseModelSettings(value.previous),
          ...(value.applied !== undefined ? { applied: parseModelSettings(value.applied) } : {}),
        };
      }
    } catch { /* no file: this computer's own models */ }
    this.stateCache = state;
    return state;
  }

  private writeState(state: SharedModelsState | null): void {
    this.stateCache = state;
    if (!state) {
      rmSync(this.stateFile, { force: true });
      return;
    }
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(this.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  /** Whether an answer of the other computer is at hand: from this run, or kept on disk by an earlier one. */
  hasCopy(): boolean {
    return this.syncedAt !== null || this.loadCredentials() !== null;
  }

  status(): SharedModelsStatus {
    return { syncedAt: this.syncedAt, error: this.error };
  }

  private loadCredentials(): Record<string, Credential> | null {
    if (this.credentials) return this.credentials;
    try {
      const value: unknown = JSON.parse(readFileSync(this.credentialsFile, "utf8"));
      if (!isRecord(value)) return null;
      const out: Record<string, Credential> = {};
      for (const [provider, entry] of Object.entries(value)) {
        const credential = parseCredential(entry);
        if (credential) out[provider] = credential;
      }
      this.credentials = out;
      return out;
    } catch {
      return null;
    }
  }

  /**
   * Ask the other computer again unless its last answer is younger than
   * `maxAgeMs`. Resolves to whether what this computer holds is that fresh.
   * One request at a time; after a failure the next unforced try waits, so a
   * computer that is away does not cost every model request a timeout.
   */
  async sync(maxAgeMs: number): Promise<boolean> {
    const state = this.state();
    if (!state) return false;
    const now = this.now();
    if (this.syncedAt !== null && now - this.syncedAt <= maxAgeMs) return true;
    if (this.inflight) return this.inflight;
    const gap = maxAgeMs <= 0 ? MIN_FORCED_GAP_MS : this.failed ? RETRY_AFTER_FAILURE_MS : 0;
    if (this.attemptedAt && now - this.attemptedAt < gap) return false;
    this.attemptedAt = now;
    this.inflight = this.pull(state).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  private async pull(state: SharedModelsState): Promise<boolean> {
    try {
      const bundle = parseSharedModelsBundle(await this.deps.fetchBundle(state.source));
      if (!bundle) throw new SharedModelsError(`${state.sourceName || "The other computer"} did not answer with its models. It may be offline, or need an update.`);
      // The person may have stopped following while the request was out.
      if (this.state()?.source !== state.source) return false;
      mkdirSync(this.mirrorDir, { recursive: true, mode: 0o700 });
      let changed = false;

      const credentialsText = JSON.stringify(bundle.credentials);
      if (!this.credentials || JSON.stringify(this.credentials) !== credentialsText) {
        writePrivateFileAtomicSync(this.credentialsFile, credentialsText);
        this.credentials = bundle.credentials;
        changed = true;
      }

      const currentModels = existsSync(this.modelsPath) ? readFileSync(this.modelsPath, "utf8") : null;
      if (bundle.modelsJson !== currentModels) {
        if (bundle.modelsJson === null) rmSync(this.modelsPath, { force: true });
        else writePrivateFileAtomicSync(this.modelsPath, bundle.modelsJson);
        changed = true;
      }

      const currentStoreHash = existsSync(this.storeHashFile) ? readFileSync(this.storeHashFile, "utf8").trim() : null;
      if (bundle.modelsStoreHash !== currentStoreHash) {
        if (bundle.modelsStoreHash === null) {
          rmSync(this.modelsStorePath, { force: true });
          rmSync(this.storeHashFile, { force: true });
          changed = true;
        } else {
          const store = await this.deps.fetchStore(state.source);
          // Only the file that hash names: a half-read or newer one waits for the next round.
          if (store !== null && store.length <= MAX_STORE && sha256(store) === bundle.modelsStoreHash) {
            writePrivateFileAtomicSync(this.modelsStorePath, store);
            writePrivateFileAtomicSync(this.storeHashFile, bundle.modelsStoreHash);
            changed = true;
          }
        }
      }

      if (!sameSettings(state.applied, bundle.settings)) {
        await this.deps.writeSettings(bundle.settings);
        if (this.state()?.source === state.source) this.writeState({ ...state, sourceName: bundle.computer || state.sourceName, applied: bundle.settings });
        changed = true;
      }

      this.syncedAt = this.now();
      this.failed = false;
      this.error = null;
      if (changed) this.deps.changed?.("data");
      return true;
    } catch (error) {
      this.failed = true;
      this.error = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  /**
   * Start taking the models from `source`. The first answer must arrive, so a
   * computer that cannot give its models is refused before anything changes here.
   */
  async follow(source: { id: string; name: string }): Promise<void> {
    if (!COMPUTER_ID.test(source.id)) throw new SharedModelsError("Unknown computer.");
    const before = this.state();
    const previous = before ? before.previous : parseModelSettings(await this.deps.readSettings());
    this.credentials = null;
    this.syncedAt = null;
    this.attemptedAt = 0;
    this.failed = false;
    rmSync(this.mirrorDir, { recursive: true, force: true });
    const state: SharedModelsState = { source: source.id, sourceName: source.name, previous };
    this.writeState(state);
    const ok = await this.sync(0);
    if (!ok) {
      const reason = this.error ?? "The other computer did not answer.";
      // Back to how it was: its own models, or the computer it followed before.
      rmSync(this.mirrorDir, { recursive: true, force: true });
      this.credentials = null;
      this.syncedAt = null;
      this.writeState(before ? { ...before, applied: undefined } : null);
      if (before) void this.sync(0);
      throw new SharedModelsError(reason);
    }
    this.deps.changed?.("mode");
  }

  /** Back to this computer's own models; what it had enabled and as default comes back. */
  async unfollow(): Promise<void> {
    const state = this.state();
    if (!state) return;
    this.writeState(null);
    this.credentials = null;
    this.syncedAt = null;
    this.error = null;
    rmSync(this.mirrorDir, { recursive: true, force: true });
    await this.deps.writeSettings(state.previous);
    this.deps.changed?.("mode");
  }

  /**
   * The model runtime's credential store while following. Reads answer from what
   * this computer holds and ask again in the background; a write is how the
   * runtime refreshes a sign-in that is about to run out, so it asks the other
   * computer first and lets the runtime see the fresh token. Nothing is ever
   * written: signing in and out happens on the other computer.
   */
  credentialStore(): CredentialStore {
    const held = async (): Promise<Record<string, Credential>> => {
      const local = this.loadCredentials();
      if (local) {
        void this.sync(FRESH_MS);
        return this.credentials ?? local;
      }
      await this.sync(FRESH_MS);
      return this.credentials ?? {};
    };
    const refuse = (): never => {
      throw new SharedModelsError(`This computer takes its models from ${this.state()?.sourceName || "another computer"}. Sign in and out there.`);
    };
    return {
      read: async (providerId) => (await held())[providerId],
      list: async () => Object.entries(await held()).map(([providerId, credential]) => ({ providerId, type: credential.type })),
      modify: async (providerId, fn) => {
        await this.sync(0);
        const current = (this.credentials ?? this.loadCredentials() ?? {})[providerId];
        // The runtime is here because the token is about to run out. If the other
        // computer could not give a fresh one, say so: letting the runtime try a
        // refresh would only send the provider a request without a refresh token.
        if (current?.type === "oauth" && this.now() + OAUTH_MINIMUM_VALIDITY_MS >= current.expires) {
          throw new SharedModelsError(
            `The sign-in for ${providerId} comes from ${this.state()?.sourceName || "another computer"}, which did not give a current one. It may be offline or signed out.`,
          );
        }
        const next = await fn(current);
        if (next === undefined || JSON.stringify(next) === JSON.stringify(current)) return current as Credential;
        return refuse();
      },
      delete: async () => refuse(),
    };
  }
}
